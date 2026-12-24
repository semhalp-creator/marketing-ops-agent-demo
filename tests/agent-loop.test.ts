/**
 * Agent loop wiring with a scripted mock model: tool call → answer → grounding check → repair.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV4 } from 'ai/test';
import { beforeEach, describe, expect, it } from 'vitest';
import { runAgent } from '../src/core/agent/agent.ts';
import { FileStore } from '../src/core/store/file.ts';
import { getStore, setStore } from '../src/core/store/index.ts';

const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 10, text: 10, reasoning: 0 } };
const toolCall = (toolName: string, input: unknown) => ({
  content: [{ type: 'tool-call', toolCallId: `c${Math.random()}`, toolName, input: JSON.stringify(input) }],
  finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
  usage,
  warnings: [],
});
const text = (t: string) => ({ content: [{ type: 'text', text: t }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] });

function scripted(responses: unknown[]) {
  let i = 0;
  const prompts: unknown[] = [];
  const model = new MockLanguageModelV4({
    doGenerate: async (opts: { prompt: unknown }) => {
      prompts.push(opts.prompt);
      return responses[Math.min(i++, responses.length - 1)] as never;
    },
  } as never);
  return { model, prompts, calls: () => i };
}

beforeEach(() => setStore(new FileStore(mkdtempSync(join(tmpdir(), 'ops-agent-test-')))));

describe('agent loop', () => {
  it('passes a grounded answer without repair', async () => {
    const m = scripted([
      toolCall('get_metrics', { metrics: ['spend'], groupBy: ['channel'], period: { preset: 'last_week' } }),
      text('**Meta spent $33,696.08 and TikTok $26,770.82 last week (Oct 5–11), $60,466.90 in total.**'),
    ]);
    const r = await runAgent([{ role: 'user', content: 'What was our spend on each channel last week?' }], { model: m.model, log: false });
    expect(r.verification.ok).toBe(true);
    expect(r.repaired).toBe(false);
    expect(r.toolCalls.map((c) => c.tool)).toEqual(['get_metrics']);
  });

  it('repairs an answer with an invented number', async () => {
    const m = scripted([
      toolCall('get_metrics', { metrics: ['spend'], groupBy: ['channel'], period: { preset: 'last_week' } }),
      text('**Meta spent $33,696.08, up 12% on the week before.**'),
      text('**Meta spent $33,696.08 last week (Oct 5–11).**'),
    ]);
    const r = await runAgent([{ role: 'user', content: 'Meta spend last week?' }], { model: m.model, log: false });
    expect(r.repaired).toBe(true);
    expect(r.verification.ok).toBe(true);
    expect(r.text).not.toContain('12%');
    // the repair message names the bad number
    expect(JSON.stringify(m.prompts.at(-1))).toContain('12%');
  });

  it('caveats and escalates when repair fails', async () => {
    const m = scripted([text('CAC is $99.99.'), text('CAC is $99.99.')]);
    const r = await runAgent([{ role: 'user', content: 'CAC?' }], { model: m.model, log: false });
    expect(r.verification.ok).toBe(false);
    expect(r.text).toMatch(/Not fully verified/);
    expect(r.escalationId).toBeDefined();
    expect(getStore().escalation(r.escalationId!)?.status).toBe('open');
  });

  it('requires immature-data warnings to be mentioned', async () => {
    const m = scripted([
      toolCall('get_metrics', { metrics: ['cac'], period: { preset: 'yesterday' } }),
      text('CAC yesterday was $134.23.'),
      text('CAC yesterday reads $134.23, but subscriptions are still arriving, so it is not final.'),
    ]);
    const r = await runAgent([{ role: 'user', content: 'CAC yesterday?' }], { model: m.model, log: false });
    expect(r.repaired).toBe(true);
    expect(r.verification.ok).toBe(true);
  });

  it('teach_term refuses glossary metrics and stores new terms', async () => {
    const m = scripted([
      toolCall('teach_term', { term: 'CAC', definition: 'spend / installs' }),
      toolCall('teach_term', { term: 'winner', definition: 'CAC at least 20% below its ad set' }),
      text('Saved: a winner is an ad whose CAC is at least 20% below its ad set. CAC keeps its glossary definition.'),
    ]);
    const r = await runAgent([{ role: 'user', content: 'teach: …' }], { model: m.model, log: false });
    expect(r.toolCalls[0]!.output).toMatchObject({ saved: false });
    expect(getStore().terms().map((t) => t.term)).toEqual(['winner']);
  });
});
