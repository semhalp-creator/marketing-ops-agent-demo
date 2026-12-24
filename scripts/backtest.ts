/**
 * Nowcast backtest: npm run backtest
 *
 * For every install day d whose data is now complete, pretend it is the morning after d: only day-0
 * information is known (trials, direct subscriptions) and rates can only use days ≤ d−4.
 * Predict final subscriptions and compare with what actually arrived.
 */
import { queryAll } from '../src/core/db.ts';
import { addDays, eachDay } from '../src/core/domain/dates.ts';
import { completeThrough } from '../src/core/domain/maturity.ts';
import { adsetRates } from '../src/core/analytics/nowcast.ts';

type Cell = { adset_id: string; market: string; trials: number; conv: number; subs: number };

const from = '2026-09-17'; // need 14 days of history for the trailing rate
const to = completeThrough(4);
const levels = { total: new Map<string, number[]>(), market: new Map<string, number[]>(), adset: new Map<string, number[]>() };
const naive: number[] = [];

for (const d of eachDay({ from, to })) {
  const rates = adsetRates(addDays(d, -4));
  const cells = queryAll<Cell>(
    `SELECT s.adset_id, c.channel || ' ' || c.country AS market, SUM(d.trials) AS trials,
            SUM(d.trial_conversions) AS conv, SUM(d.subscriptions) AS subs
     FROM ads_daily d JOIN ads a ON a.ad_id = d.ad_id JOIN ad_sets s ON s.adset_id = a.adset_id
     JOIN campaigns c ON c.campaign_id = s.campaign_id WHERE d.date = ? GROUP BY s.adset_id`,
    [d],
  );
  const agg = (key: (c: Cell) => string, bucket: Map<string, number[]>) => {
    const pred = new Map<string, number>();
    const act = new Map<string, number>();
    for (const c of cells) {
      const k = key(c);
      const direct = c.subs - c.conv; // day-0 subscriptions
      const p = rates.get(c.adset_id)?.p ?? 0.4;
      pred.set(k, (pred.get(k) ?? 0) + direct + c.trials * p);
      act.set(k, (act.get(k) ?? 0) + c.subs);
    }
    for (const [k, a] of act) if (a >= 20) bucket.set(k, [...(bucket.get(k) ?? []), Math.abs(pred.get(k)! - a) / a]);
  };
  agg(() => 'total', levels.total);
  agg((c) => c.market, levels.market);
  agg((c) => c.adset_id, levels.adset);
  // Naive baseline: what the dashboard shows the morning after (direct subs only).
  const act = cells.reduce((s, c) => s + c.subs, 0);
  naive.push(Math.abs(cells.reduce((s, c) => s + c.subs - c.conv, 0) - act) / act);
}

const stats = (xs: number[]) => ({ mape: xs.reduce((a, b) => a + b, 0) / xs.length, max: Math.max(...xs), n: xs.length });
const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
console.log(`Nowcast backtest, install days ${from} → ${to} (predict final subscriptions from day-0 data)\n`);
console.log('level            MAPE    max     n');
for (const [name, m] of Object.entries(levels)) {
  const all = [...m.values()].flat();
  const s = stats(all);
  console.log(`${name.padEnd(16)} ${pct(s.mape).padStart(6)}  ${pct(s.max).padStart(6)}  ${String(s.n).padStart(4)}`);
}
const s = stats(naive);
console.log(`\nNaive (reported subs the next morning): MAPE ${pct(s.mape)}: what a dashboard shows without the nowcast.`);
console.log('Cells with fewer than 20 actual subscriptions are skipped (relative error is meaningless there).');
