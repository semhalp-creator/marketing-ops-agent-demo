/**
 * CLI entry point (via ./ask).
 *
 *   ./ask "question"                      one-shot answer
 *   ./ask --chat                          multi-turn conversation with follow-ups
 *   ./ask scorecard [country|channel]     New Creative Scorecard table (no model call)
 *   ./ask digest [--raw]                  morning digest (--raw: the data only, no model call)
 *   ./ask inbox                           analyst: open escalations
 *   ./ask ticket <id>                     requester: status/answer of an escalation
 *   ./ask answer <id> "text" [--save-example]   analyst: answer an escalation
 *   ./ask terms | forget <id>             team vocabulary
 *   ./ask feedback <logId> up|down ["comment"]
 *   ./ask insights                        usage stats from the question log
 *
 * Flags: --debug prints tool calls and verification details.
 */
import { createInterface } from 'node:readline/promises';
import { stdin, stdout, stderr } from 'node:process';
import { runAgent, type AgentResult, type ChatTurn } from './core/agent/agent.ts';
import { DailyQuotaError, ModelConfigError } from './core/agent/model.ts';
import { creativeScorecard } from './core/analytics/scorecard.ts';
import { DIGEST_INSTRUCTIONS, digestData } from './core/analytics/digest.ts';
import { getStore } from './core/store/index.ts';
import { describeCall } from './core/agent/progress.ts';
import { usageInsights } from './core/insights.ts';

const args = process.argv.slice(2);
const debug = args.includes('--debug');
const positional = args.filter((a) => !a.startsWith('--'));
const dim = (s: string) => (stderr.isTTY ? `\x1b[2m${s}\x1b[0m` : s);

const progress = (n: string, i: unknown) => stderr.write(dim(`· ${describeCall(n, i)}\n`));
const onFallback = (from: string, to: string) => stderr.write(dim(`· ${from} hit its daily quota; switching to ${to}\n`));

/** A compact trace of the last turn's queries, so follow-ups ("and in France?") keep their context. */
function contextNote(r: AgentResult): string {
  const q = r.toolCalls.filter((c) => !c.error).map((c) => `${c.tool} ${JSON.stringify(c.input)}`);
  return q.length ? `\n\n[context for follow-ups — queries used: ${q.join(' | ')}]` : '';
}

function printResult(r: AgentResult) {
  stdout.write(`\n${r.text}\n`);
  if (debug) {
    stderr.write(dim(`\n— ${r.model} · ${r.steps} steps, ${(r.latencyMs / 1000).toFixed(1)}s, verified=${r.verification.ok}, repaired=${r.repaired}\n`));
    for (const c of r.toolCalls) stderr.write(dim(`  ${c.tool} ${JSON.stringify(c.input)}${c.error ? `  ERROR ${c.error}` : ''}\n`));
    if (r.firstDraftIssues) stderr.write(dim(`  first draft failed: unmatched=[${r.firstDraftIssues.unmatched.join(', ')}] missing warnings=[${r.firstDraftIssues.missingWarnings.join(', ')}]\n`));
    if (!r.verification.ok) stderr.write(dim(`  unmatched: ${r.verification.unmatched.join(', ')}\n`));
  }
  if (r.logId) stderr.write(dim(`\n(answer #${r.logId} · rate it: ./ask feedback ${r.logId} up|down)\n`));
}

async function ask(question: string) {
  const r = await runAgent([{ role: 'user', content: question }], { onToolCall: progress, onFallback });
  printResult(r);
}

async function chat() {
  const rl = createInterface({ input: stdin, output: stdout });
  const history: ChatTurn[] = [];
  stdout.write('Marketing Ops Agent. Ask a question; follow-ups keep context. Ctrl+C or "exit" to quit.\n');
  for (;;) {
    const q = (await rl.question('\n› ')).trim();
    if (!q) continue;
    if (q === 'exit' || q === 'quit') break;
    history.push({ role: 'user', content: q });
    try {
      const r = await runAgent(history.slice(-12), { onToolCall: progress, onFallback });
      printResult(r);
      history.push({ role: 'assistant', content: r.text + contextNote(r) });
    } catch (e) {
      history.pop();
      stderr.write(`Error: ${e instanceof Error ? e.message : String(e)}\n`);
    }
  }
  rl.close();
}

function scorecard(filter?: string) {
  const f = filter?.toLowerCase();
  const input = !f ? {} : ['meta', 'tiktok'].includes(f) ? { channel: f } : { country: filter };
  const r = creativeScorecard({ ...input, includeIncumbents: true });
  stdout.write(`New creatives (as of ${r.as_of}; ${r.new_ads_definition})\n\n`);
  for (const a of r.new_ads) {
    stdout.write(`${a.verdict.toUpperCase().padEnd(15)} ${a.ad} · ${a.adset} (${a.channel} ${a.country}) · ${a.days}d · $${a.spend}\n`);
    stdout.write(`                ${a.reason}\n                → ${a.action}${a.concept_history ? `\n                ${a.concept_history}` : ''}\n\n`);
  }
  if (r.incumbents?.flagged.length) {
    stdout.write(`Older ads clearly worse than their siblings, ${r.incumbents.window}:\n`);
    for (const a of r.incumbents.flagged) stdout.write(`  ${a.ad} · ${a.adset}: ${a.reason}\n`);
  }
}

function inbox() {
  const open = getStore().escalations().filter((e) => e.status === 'open');
  if (!open.length) return stdout.write('Inbox empty.\n');
  for (const e of open) {
    stdout.write(`#${e.id} · ${e.createdAt.slice(0, 16)} · from ${e.requester}\nQ: ${e.question}\nWhy: ${e.reason}\nAgent draft:\n${e.agentDraft}\n\n`);
  }
  stdout.write(`Answer with: ./ask answer <id> "your answer" [--save-example]\n`);
}

function ticket(id: number) {
  const e = getStore().escalation(id);
  if (!e) return stdout.write(`No ticket #${id}.\n`);
  stdout.write(`#${e.id} · ${e.status}\nQ: ${e.question}\n`);
  stdout.write(e.status === 'answered' ? `\nAnalyst answer:\n${e.analystAnswer}\n` : `\nWaiting for the analyst. Agent's draft:\n${e.agentDraft}\n`);
}

function answer(id: number, text: string, saveExample: boolean) {
  const store = getStore();
  const e = store.answerEscalation(id, text);
  stdout.write(`Answered #${id}.\n`);
  if (saveExample) {
    store.addExample({ question: e.question, answer: text, source: 'analyst' });
    stdout.write('Saved as an approved example: the agent will use it for similar questions.\n');
  }
}

function insights() {
  const u = usageInsights();
  if (!u.questions) return stdout.write('No questions logged yet.\n');
  stdout.write(`Questions: ${u.questions}  ·  verified first try: ${u.verifiedFirstTryPct}%  ·  needed repair: ${u.repairedPct}%  ·  unverified: ${u.unverifiedPct}%\n`);
  stdout.write(`Escalated: ${u.escalatedPct}% (${u.openEscalations} open)  ·  median latency: ${u.medianLatencySec}s\n`);
  stdout.write(`Feedback: ${u.thumbsUp} 👍  ${u.thumbsDown} 👎\n\n`);
  stdout.write(`Per day: ${u.perDay.map((d) => `${d.day} ${d.count}`).join(' · ')}\n`);
  stdout.write(`Tool usage: ${u.toolUse.map((t) => `${t.tool} ${t.count}`).join(' · ')}\n`);
  if (u.downvoted.length) {
    stdout.write('\n👎 answers (what to fix next):\n');
    for (const d of u.downvoted) stdout.write(`  #${d.logId} ${d.question}${d.comment ? ` — "${d.comment}"` : ''}\n`);
  }
  if (u.escalationReasons.length) {
    stdout.write('\nEscalation reasons (what the agent cannot do yet):\n');
    for (const e of u.escalationReasons) stdout.write(`  #${e.id} ${e.reason}\n`);
  }
}

async function main() {
  const [cmd, ...rest] = positional;
  if (args.includes('--chat')) return chat();
  if (!cmd || args.includes('--help')) {
    stdout.write('Usage: ./ask "question" | ./ask --chat | ./ask scorecard [country|channel] | digest [--raw] | inbox | ticket <id> | answer <id> "text" [--save-example] | terms | forget <id> | feedback <id> up|down | insights\n');
    return;
  }
  switch (cmd) {
    case 'scorecard':
      return scorecard(rest[0]);
    case 'digest': {
      const data = digestData();
      if (args.includes('--raw')) return void stdout.write(JSON.stringify(data, null, 2) + '\n');
      const r = await runAgent([{ role: 'user', content: `${DIGEST_INSTRUCTIONS}\n\nDATA:\n${JSON.stringify(data)}` }], { requester: 'digest', tools: false, log: false });
      return printResult(r);
    }
    case 'inbox':
      return inbox();
    case 'ticket':
      return ticket(Number(rest[0]));
    case 'answer':
      if (!rest[0] || !rest[1]) throw new Error('Usage: ./ask answer <id> "text" [--save-example]');
      return answer(Number(rest[0]), rest[1], args.includes('--save-example'));
    case 'terms': {
      const terms = getStore().terms();
      stdout.write(terms.length ? terms.map((t) => `#${t.id} ${t.term}: ${t.definition} (by ${t.author})`).join('\n') + '\n' : 'No team terms yet. Teach one: ./ask "teach: a winner is …"\n');
      return;
    }
    case 'forget':
      stdout.write(getStore().removeTerm(Number(rest[0])) ? 'Removed.\n' : 'No such term.\n');
      return;
    case 'feedback': {
      const rating = rest[1] === 'up' ? 1 : rest[1] === 'down' ? -1 : null;
      if (!rest[0] || rating === null) throw new Error('Usage: ./ask feedback <answerId> up|down ["comment"]');
      getStore().addFeedback({ logId: Number(rest[0]), rating, comment: rest[2] });
      stdout.write('Thanks, noted.\n');
      return;
    }
    case 'insights':
      return insights();
    default:
      return ask(positional.join(' '));
  }
}

main().catch((e) => {
  if (e instanceof ModelConfigError) stderr.write(`${e.message}\n`);
  else if (e instanceof DailyQuotaError)
    stderr.write(`Daily model quota reached (${e.modelId}): ${e.message}\nSet LLM_MODEL / LLM_FALLBACK_MODEL to another Gemini model, or try again tomorrow.\n`);
  else stderr.write(`Error: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
