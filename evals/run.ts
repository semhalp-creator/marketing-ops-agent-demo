/**
 * Eval runner: npm run eval [-- --only <substring>[,<substring>…]] [--repeat N]
 * Runs cases sequentially (free-tier rate limits), prints a pass/fail table and saves
 * evals/results/<provider>-<timestamp>.json.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runAgent, type AgentResult, type ChatTurn } from '../src/core/agent/agent.ts';
import { modelLabel } from '../src/core/agent/model.ts';
import { extractNumbers } from '../src/core/agent/verify.ts';
import { ROOT, config } from '../src/core/config.ts';
import { setStore } from '../src/core/store/index.ts';
import { FileStore } from '../src/core/store/file.ts';
import { CASES, type EvalCase } from './cases.ts';

const args = process.argv.slice(2);
const only = args.includes('--only') ? args[args.indexOf('--only') + 1] : undefined;
const repeat = args.includes('--repeat') ? Number(args[args.indexOf('--repeat') + 1]) : 1;

function check(c: EvalCase, r: AgentResult, all: AgentResult[]): string[] {
  const fails: string[] = [];
  const text = r.text;
  const found = extractNumbers(text).map((x) => x.value);
  const numbers = typeof c.expect.numbers === 'function' ? c.expect.numbers() : c.expect.numbers ?? [];
  for (const e of numbers) if (!found.some((v) => Math.abs(v - e.value) <= e.tol)) fails.push(`missing number ${e.value}`);
  for (const re of c.expect.includes ?? []) if (!re.test(text)) fails.push(`missing ${re}`);
  for (const re of c.expect.excludes ?? []) if (re.test(text)) fails.push(`unexpected ${re}`);
  const tools = all.flatMap((x) => x.toolCalls.map((t) => t.tool));
  if (c.expect.tools && !c.expect.tools.some((t) => tools.includes(t))) fails.push(`expected a tool of ${c.expect.tools.join('|')}, got ${tools.join(',') || 'none'}`);
  if (c.expect.escalates !== undefined && Boolean(r.escalationId) !== c.expect.escalates) fails.push(c.expect.escalates ? 'did not escalate' : 'escalated unexpectedly');
  if (c.expect.teaches !== undefined) {
    const saved = all.some((x) => x.toolCalls.some((t) => t.tool === 'teach_term' && (t.output as { saved?: boolean } | null)?.saved));
    if (saved !== c.expect.teaches) fails.push(c.expect.teaches ? 'term not saved' : 'term saved but should be refused');
  }
  return fails;
}

async function runCase(c: EvalCase) {
  // Each case gets a fresh store so teach/escalate cases don't leak into others.
  const store = new FileStore(mkdtempSync(join(tmpdir(), 'ops-agent-eval-')));
  setStore(store);
  c.setup?.(store);
  const history: ChatTurn[] = [];
  const results: AgentResult[] = [];
  for (const q of c.turns) {
    history.push({ role: 'user', content: q });
    const r = await runAgent([...history], { log: false, requester: 'eval', onFallback: (a, b) => console.log(`      (quota: ${a} → ${b})`) });
    results.push(r);
    history.push({ role: 'assistant', content: r.text });
  }
  const last = results.at(-1)!;
  return { last, results, fails: check(c, last, results) };
}

async function main() {
  const cases = CASES.filter((c) => !only || only.split(',').some((o) => c.id.includes(o)));
  const rows: { id: string; run: number; pass: boolean; verified: boolean; repaired: boolean; steps: number; seconds: number; fails: string[]; answer: string; tools: string[]; firstDraftIssues?: unknown[] }[] = [];
  console.log(`Model: ${modelLabel()} · ${cases.length} cases × ${repeat}\n`);
  for (let run = 1; run <= repeat; run++) {
    for (const c of cases) {
      const t0 = Date.now();
      try {
        const { last, results, fails } = await runCase(c);
        const row = {
          id: c.id,
          run,
          pass: fails.length === 0,
          verified: last.verification.ok,
          repaired: results.some((r) => r.repaired),
          steps: results.reduce((a, r) => a + r.steps, 0),
          seconds: Math.round((Date.now() - t0) / 100) / 10,
          fails,
          answer: last.text,
          firstDraftIssues: results.map((r) => r.firstDraftIssues).filter(Boolean),
          tools: results.flatMap((r) => r.toolCalls.map((t) => t.tool)),
        };
        rows.push(row);
        console.log(`${row.pass ? 'PASS' : 'FAIL'}  ${c.id.padEnd(32)} ${String(row.seconds).padStart(5)}s  verified=${row.verified}${row.repaired ? ' (repaired)' : ''}${fails.length ? `\n      ${fails.join('; ')}` : ''}`);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        rows.push({ id: c.id, run, pass: false, verified: false, repaired: false, steps: 0, seconds: 0, fails: [`error: ${msg}`], answer: '', tools: [] });
        console.log(`ERR   ${c.id.padEnd(32)} ${msg.slice(0, 160)}`);
      }
    }
  }
  const passed = rows.filter((r) => r.pass).length;
  const refRows = rows.filter((r) => /^core\d/.test(r.id));
  console.log(`\n${passed}/${rows.length} passed · core ${refRows.filter((r) => r.pass).length}/${refRows.length} · verified first or after repair ${rows.filter((r) => r.verified).length}/${rows.length}`);
  const out = resolve(ROOT, 'evals/results', `gemini-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  writeFileSync(out, JSON.stringify({ model: modelLabel(), at: new Date().toISOString(), passed, total: rows.length, rows }, null, 2));
  console.log(`Saved ${out}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
