/**
 * The agent loop.
 *
 * 1. The model works through the question with tools (up to MAX_STEPS model calls).
 * 2. When it stops calling tools, the answer goes through the grounding check (verify.ts).
 * 3. If the check fails, one repair turn: the model is told exactly which numbers/caveats are wrong.
 * 4. If it still fails, the answer is shown with a visible caveat and handed to the analyst.
 *
 * Same function for the CLI, multi-turn chat and evals.
 */
import { generateText, stepCountIs, type LanguageModel, type ModelMessage } from 'ai';
import { getStore } from '../store/index.ts';
import { DailyQuotaError, fallbackModelId, getModel, modelLabel, providerOptions } from './model.ts';
import { config } from '../config.ts';
import { buildSystemPrompt, pickExamples } from './prompt.ts';
import { buildTools, newRunContext, type RunContext, type ToolCallRecord } from './tools.ts';
import { verifyAnswer, type VerifyResult } from './verify.ts';

const MAX_STEPS = 10;
const REPAIR_STEPS = 6;

export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface AgentResult {
  text: string;
  toolCalls: ToolCallRecord[];
  verification: VerifyResult;
  repaired: boolean;
  /** What the first draft failed on, when a repair turn was needed (for debugging and evals). */
  firstDraftIssues?: { unmatched: string[]; missingWarnings: string[]; draft: string };
  escalationId?: number;
  steps: number;
  latencyMs: number;
  logId?: number;
  /** Model that produced the answer (differs from LLM_MODEL after a quota fallback). */
  model: string;
}

export interface RunOptions {
  requester?: string;
  /** Called on each tool call, for progress output ("Querying CAC by ad set…"). */
  onToolCall?: (name: string, input: unknown) => void;
  /** Skip logging (evals). */
  log?: boolean;
  /** Override the configured model (tests). */
  model?: LanguageModel;
  /** Called when the primary model's daily quota is exhausted and the fallback model takes over. */
  onFallback?: (from: string, to: string, reason: string) => void;
  /** false = no tools (the digest passes all its data in the prompt; tool calls would only add model turns). */
  tools?: boolean;
}

function repairMessage(v: VerifyResult): string {
  const parts = ['Your answer did not pass the grounding check. Fix it and reply with the full corrected answer only.'];
  if (v.unmatched.length)
    parts.push(
      `These numbers are not in any tool result: ${v.unmatched.join(', ')}. Re-query with a tool (use compareTo / explain_change for changes) or remove them. Do not compute numbers yourself.`,
    );
  if (v.missingWarnings.length)
    parts.push(`These tool warnings are not reflected in the answer; mention them briefly:\n${v.missingWarnings.map((w) => `- ${w.message}`).join('\n')}`);
  return parts.join('\n\n');
}

/** Models whose daily quota ran out, with the time to try them again (avoids a wasted call per question). */
const exhausted = new Map<string, number>();
const RETRY_EXHAUSTED_MS = 60 * 60 * 1000;

export async function runAgent(history: ChatTurn[], opts: RunOptions = {}): Promise<AgentResult> {
  if (opts.model) return runWith(history, opts, opts.model, 'custom');
  const fallback = fallbackModelId();
  const primaryOut = (exhausted.get(config.LLM_MODEL) ?? 0) > Date.now();
  if (!primaryOut || !fallback) {
    try {
      return await runWith(history, opts, getModel(), config.LLM_MODEL);
    } catch (e) {
      if (!(e instanceof DailyQuotaError) || !fallback) throw e;
      // Free-tier daily caps are per model: start over on the fallback model rather than fail.
      exhausted.set(config.LLM_MODEL, Date.now() + RETRY_EXHAUSTED_MS);
      opts.onFallback?.(config.LLM_MODEL, fallback, e.message);
    }
  }
  return runWith(history, opts, getModel(fallback), fallback);
}

async function runWith(history: ChatTurn[], opts: RunOptions, model: LanguageModel, modelId: string): Promise<AgentResult> {
  const started = Date.now();
  const ctx: RunContext = newRunContext(opts.requester ?? 'cli');
  const store = getStore();
  const question = [...history].reverse().find((t) => t.role === 'user')?.content ?? '';

  const examples = pickExamples(question, store.examples());
  const instructions = buildSystemPrompt({ terms: store.terms(), examples });
  const tools = opts.tools === false ? {} : buildTools(ctx);
  const onStepFinish = opts.onToolCall
    ? (step: { toolCalls: { toolName: string; input: unknown }[] }) => step.toolCalls.forEach((c) => opts.onToolCall!(c.toolName, c.input))
    : undefined;

  let messages: ModelMessage[] = history.map((t) => ({ role: t.role, content: t.content }));
  let steps = 0;

  const call = async (stepLimit: number) => {
    const r = await generateText({
      model,
      instructions,
      messages,
      tools,
      stopWhen: stepCountIs(stepLimit),
      maxRetries: 6,
      onStepFinish,
      providerOptions: opts.model ? undefined : providerOptions(),
    });
    steps += r.steps.length;
    messages = [...messages, ...r.response.messages];
    // Follow-up history carries a "[context for follow-ups …]" trace; never let the model echo it back.
    return r.text.replace(/\[context for follow-ups[^\]]*\]/g, '').trim();
  };

  let text = await call(MAX_STEPS);
  if (!text) {
    messages.push({ role: 'user', content: 'Write the final answer now, using the tool results above.' });
    text = await call(2);
  }

  const verify = () =>
    verifyAnswer(
      text,
      ctx.calls.map((c) => c.output),
      ctx.warnings,
      history.map((h) => h.content).join('\n'),
      examples.map((e) => e.answer),
    );
  let verification = verify();
  let repaired = false;
  let firstDraftIssues: AgentResult['firstDraftIssues'];

  if (!verification.ok) {
    repaired = true;
    firstDraftIssues = { unmatched: verification.unmatched, missingWarnings: verification.missingWarnings.map((w) => w.code), draft: text };
    messages.push({ role: 'user', content: repairMessage(verification) });
    const fixed = await call(REPAIR_STEPS);
    if (fixed) text = fixed;
    verification = verify();
  }

  if (!verification.ok) {
    const issues = [
      verification.unmatched.length ? `some figures (${verification.unmatched.join(', ')}) could not be traced to a query` : '',
      verification.missingWarnings.length ? 'a data-quality caveat may be missing' : '',
    ].filter(Boolean);
    text += `\n\n> ⚠️ Not fully verified: ${issues.join('; ')}.`;
    // Untraceable numbers mean the answer may be wrong: get a human to look.
    if (verification.unmatched.length && !ctx.escalationId) {
      const e = store.addEscalation({
        question,
        reason: `Grounding check failed after repair: ${issues.join('; ')}`,
        agentDraft: text,
        requester: ctx.requester,
      });
      ctx.escalationId = e.id;
      text += ` Sent to the analyst for review (ticket #${e.id}).`;
    }
  }

  const result: AgentResult = {
    text,
    toolCalls: ctx.calls,
    verification,
    repaired,
    firstDraftIssues,
    escalationId: ctx.escalationId,
    steps,
    latencyMs: Date.now() - started,
    model: modelId,
  };

  if (opts.log !== false) {
    result.logId = store.log({
      question,
      model: modelLabel(modelId),
      tools: ctx.calls.map((c) => c.tool),
      steps,
      latencyMs: result.latencyMs,
      verified: verification.ok,
      repaired,
      escalationId: ctx.escalationId,
    }).id;
  }
  return result;
}
