/**
 * Morning digest: what changed yesterday, what needs a look, what to do.
 * Code decides what is noteworthy (thresholds below); the model only writes it up.
 */
import { addDays, fmtDay, fmtRange, lastDataDay } from '../domain/dates.ts';
import { explainChange } from './explain.ts';
import { getMetrics } from './query.ts';
import { creativeScorecard } from './scorecard.ts';

/** Day-0 metric moves (vs the trailing 7 days) worth flagging. */
const DAY0_MOVE_PCT = 15;
/** Projected CAC move (vs last week) worth an explain_change. */
const CAC_MOVE_PCT = 20;

export function digestData() {
  const y = lastDataDay();
  const trailing = { preset: 'custom' as const, from: addDays(y, -7), to: addDays(y, -1) };

  const day0 = getMetrics({
    metrics: ['spend', 'cpi', 'cost_per_trial'],
    groupBy: ['channel', 'country'],
    period: { preset: 'yesterday' },
    compareTo: trailing,
  });
  const cac = getMetrics({
    metrics: ['cac'],
    groupBy: ['channel', 'country'],
    period: { preset: 'yesterday' },
    maturity: 'nowcast',
    compareTo: { preset: 'last_week' },
  });

  const flags: string[] = [];
  const day0Rows = day0.rows.map((r) => {
    // Spend is a sum: compare yesterday with the trailing daily average, not the 7-day total.
    const avg = typeof r.spend_prev === 'number' ? Math.round((r.spend_prev / 7) * 100) / 100 : null;
    const spendPct = avg && typeof r.spend === 'number' ? Math.round(((r.spend - avg) / avg) * 1000) / 10 : null;
    return { market: `${r.channel} ${r.country}`, spend: r.spend, avg_daily_spend_trailing: avg, spend_vs_avg_pct: spendPct, cpi: r.cpi, cpi_prev: r.cpi_prev, cpi_pct_change: r.cpi_pct_change, cost_per_trial: r.cost_per_trial, cost_per_trial_prev: r.cost_per_trial_prev, cost_per_trial_pct_change: r.cost_per_trial_pct_change };
  });
  for (const r of day0Rows) {
    for (const [k, pct, prev, cur] of [
      ['cost per trial', r.cost_per_trial_pct_change, r.cost_per_trial_prev, r.cost_per_trial],
      ['CPI', r.cpi_pct_change, r.cpi_prev, r.cpi],
      ['spend vs daily average', r.spend_vs_avg_pct, r.avg_daily_spend_trailing, r.spend],
    ] as const) {
      if (typeof pct === 'number' && Math.abs(pct) >= DAY0_MOVE_PCT) flags.push(`${r.market}: ${k} ${pct > 0 ? '+' : ''}${pct}% vs trailing 7 days (${prev} → ${cur})`);
    }
  }

  const explanations = [];
  for (const r of cac.rows) {
    const pct = r.cac_pct_change;
    if (typeof pct !== 'number' || Math.abs(pct) < CAC_MOVE_PCT) continue;
    // Only when last week's CAC is outside the projection's 80% band (otherwise it is noise).
    const prev = r.cac_prev;
    if (typeof prev === 'number' && typeof r.cac_low === 'number' && typeof r.cac_high === 'number' && prev >= r.cac_low && prev <= r.cac_high) continue;
    const e = explainChange({
      metric: 'cac',
      mode: 'over_time',
      current: { preset: 'yesterday' },
      filters: { channel: String(r.channel).toLowerCase(), country: String(r.country) },
      segmentBy: ['adset'],
    });
    explanations.push({ market: `${r.channel} ${r.country}`, projected_cac_change_pct: pct, ...pick(e) });
  }

  const sc = creativeScorecard({ includeIncumbents: true });
  const creatives = {
    actionable_new_ads: sc.new_ads.filter((a) => a.verdict !== 'keep_testing' && a.verdict !== 'too_early').map((a) => ({ ad: a.ad, adset: a.adset, verdict: a.verdict, reason: a.reason, action: a.action })),
    worst_incumbents: (sc.incumbents?.flagged ?? []).slice(0, 3).map((a) => ({ ad: a.ad, adset: a.adset, spend_last_14d: a.spend, reason: a.reason })),
  };

  return {
    day: y,
    label: `Digest for ${fmtDay(y)}`,
    trailing_window: fmtRange(trailing),
    day0_by_market: day0Rows,
    projected_cac_by_market: cac.rows.map((r) => ({ market: `${r.channel} ${r.country}`, cac_projected: r.cac, cac_low: r.cac_low, cac_high: r.cac_high, cac_last_week: r.cac_prev, change_pct: r.cac_pct_change })),
    day0_flags: flags,
    cac_explanations: explanations,
    creatives,
    notes: [
      `Yesterday's CAC is a nowcast (subscriptions still arriving); last week's is reported. Day-0 metrics (spend, CPI, cost per trial) are final.`,
      ...day0.meta.notes,
    ],
  };
}

function pick(e: ReturnType<typeof explainChange>) {
  if (e.mode !== 'over_time') return {};
  return { verdict: e.verdict, real_change: e.real_change, top_funnel: e.funnel?.slice(0, 2), top_segments: e.segments?.segments.slice(0, 2) };
}

export const DIGEST_INSTRUCTIONS = `Write this morning's performance digest for the marketing team from the data below.
- At most 5 bullets, most important first. Each bullet: what happened, why (if the data says), and a concrete action (scale / cut / wait N days / check setup).
- Start with one bold line summarizing the day.
- Use only numbers that appear in the data. Yesterday's CAC is projected: call it "projected".
- If nothing notable happened, say so in one line. Do not call any tools.`;
