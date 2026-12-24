/**
 * explainChange(): "why did X move?" and "is A really cheaper than B?".
 *
 * over_time      1. Timing check: is the move just immature data? (nowcast + day-0 proxy vs baseline)
 *                2. Funnel decomposition: which funnel step drove the change (log shares).
 *                3. Mix vs rate: did segments get worse, or did budget shift between segments?
 * between_groups Per-segment comparison + mix-adjusted blended value (Simpson's paradox check).
 *
 * All arithmetic happens here; the model only narrates the result.
 */
import { z } from 'zod';
import { addDays, fmtRange, lastDataDay, PeriodSchema, rangeLength, resolvePeriod, type DateRange, type Period, type ResolvedPeriod } from '../domain/dates.ts';
import { CHANNEL_LABEL, resolveEntity } from '../domain/entities.ts';
import { applyMaturity, completeThrough, IMMATURE_KEYWORDS, type Warning } from '../domain/maturity.ts';
import { computeMetric, METRICS, roundMetric, type MetricId, type Sums } from '../domain/metrics.ts';
import { Z80 } from './nowcast.ts';
import { DIMENSIONS, FiltersSchema, sumsBy, type Dimension, type Filters, type Row } from './query.ts';

export const EXPLAIN_METRICS = ['cac', 'cpi', 'cost_per_trial', 'cpm', 'ctr', 'trial_to_sub', 'install_to_trial', 'd7_roas'] as const;
type ExplainMetric = (typeof EXPLAIN_METRICS)[number];

export const ExplainInputSchema = z.object({
  metric: z.enum(EXPLAIN_METRICS),
  mode: z.enum(['over_time', 'between_groups']),
  current: PeriodSchema.describe('over_time: the period that changed. between_groups: the period to compare in.'),
  baseline: PeriodSchema.optional().describe(
    'over_time only. Default: last complete week for recent short periods (yesterday, this week), otherwise the preceding period of equal length.',
  ),
  groups: z
    .object({
      dimension: z.enum(['channel', 'country', 'campaign', 'adset', 'creative_type']),
      a: z.string().describe('e.g. tiktok'),
      b: z.string().describe('e.g. meta'),
    })
    .optional()
    .describe('between_groups only: the two groups to compare'),
  filters: FiltersSchema.optional(),
  segmentBy: z
    .array(z.enum(DIMENSIONS))
    .optional()
    .describe('Segments for the mix analysis. Default: channel × country (over_time), country (between_groups).'),
});
export type ExplainInput = z.infer<typeof ExplainInputSchema>;

// ---------- funnel definitions ----------

interface Driver {
  id: string;
  label: string;
  value: (s: Sums) => number | null;
  /** +1 if the metric moves with the driver, −1 if inversely. */
  sign: 1 | -1;
  format: 'usd' | 'pct' | 'num';
}

const ratio = (a: number | undefined, b: number | undefined, k = 1) => (b ? ((a ?? 0) / b) * k : null);

const D = {
  cpm: { id: 'cpm', label: 'CPM (cost per 1,000 impressions)', value: (s: Sums) => ratio(s.spend_usd, s.impressions, 1000), sign: 1, format: 'usd' },
  ctr: { id: 'ctr', label: 'CTR (clicks ÷ impressions)', value: (s: Sums) => ratio(s.clicks, s.impressions, 100), sign: -1, format: 'pct' },
  click_to_install: { id: 'click_to_install', label: 'Click → install', value: (s: Sums) => ratio(s.installs, s.clicks, 100), sign: -1, format: 'pct' },
  cpi: { id: 'cpi', label: 'CPI (cost per install)', value: (s: Sums) => ratio(s.spend_usd, s.installs), sign: 1, format: 'usd' },
  install_to_trial: { id: 'install_to_trial', label: 'Install → trial', value: (s: Sums) => ratio(s.trials, s.installs, 100), sign: -1, format: 'pct' },
  trial_to_paid: { id: 'subs_per_trial', label: 'Subscriptions per trial', value: (s: Sums) => ratio(s.subscriptions, s.trials, 100), sign: -1, format: 'pct' },
  subs_per_dollar: { id: 'subs_per_1k_usd', label: 'Subscriptions per $1,000', value: (s: Sums) => ratio(s.subscriptions, s.spend_usd, 1000), sign: 1, format: 'num' },
  rev_per_sub: { id: 'd7_revenue_per_sub', label: 'D7 revenue per subscription', value: (s: Sums) => ratio(s.d7_revenue_usd, s.subscriptions), sign: 1, format: 'usd' },
} satisfies Record<string, Driver>;

/** metric = Π driver^sign. Metrics without a useful product form get no decomposition. */
const FUNNEL: Partial<Record<ExplainMetric, Driver[]>> = {
  cac: [D.cpi, D.install_to_trial, D.trial_to_paid],
  cost_per_trial: [D.cpi, D.install_to_trial],
  cpi: [D.cpm, D.ctr, D.click_to_install],
  d7_roas: [D.subs_per_dollar, D.rev_per_sub],
};

/** Day-0 metric that tracks each immature metric. */
const PROXY: Partial<Record<ExplainMetric, MetricId>> = { cac: 'cost_per_trial', trial_to_sub: 'install_to_trial', d7_roas: 'cost_per_trial' };

const NOWCASTABLE = new Set<ExplainMetric>(['cac', 'trial_to_sub']);

/** A change smaller than this is called "flat". */
const FLAT_PCT = 5;

const pct = (a: number | null, b: number | null) => (a === null || b === null || b === 0 ? null : Math.round(((a - b) / Math.abs(b)) * 1000) / 10);
const r2 = (v: number | null) => (v === null ? null : Math.round(v * 100) / 100);
const r1 = (v: number | null) => (v === null ? null : Math.round(v * 10) / 10);

function totalSums(rows: { sums: Sums }[]): Sums {
  const out: Sums = {};
  for (const r of rows) for (const [k, v] of Object.entries(r.sums)) out[k as keyof Sums] = (out[k as keyof Sums] ?? 0) + (v ?? 0);
  return out;
}

function defaultBaseline(cur: ResolvedPeriod, currentPreset: Period['preset']): Period {
  const len = rangeLength(cur);
  const lastWeek = resolvePeriod({ preset: 'last_week' });
  if ((currentPreset === 'yesterday' || currentPreset === 'this_week' || len <= 7) && cur.from > lastWeek.to) return { preset: 'last_week' };
  return { preset: 'custom', from: addDays(cur.from, -len), to: addDays(cur.from, -1) };
}

// ---------- mix vs rate ----------

/**
 * Work in "rate space": for spend-based cost metrics (CAC, CPI, …) use the inverse (results per $)
 * weighted by spend share, so "mix" means "where the budget went". For other ratios use the
 * metric itself weighted by its denominator.
 */
function rateSpace(metric: ExplainMetric): { weight: keyof Sums; rate: (s: Sums) => number | null; inverse: boolean } {
  const def = METRICS[metric];
  if (def.num === 'spend_usd') return { weight: 'spend_usd', rate: (s) => ratio(s[def.den!], s.spend_usd), inverse: true };
  return { weight: def.den!, rate: (s) => ratio(s[def.num], s[def.den!]), inverse: false };
}

function segLabel(dims: Row): string {
  return Object.entries(dims)
    .map(([k, v]) => (k === 'channel' ? CHANNEL_LABEL[String(v)] ?? v : v))
    .join(' ');
}

function mixVsRate(metric: ExplainMetric, cur: { dims: Row; sums: Sums }[], base: { dims: Row; sums: Sums }[]) {
  const rs = rateSpace(metric);
  const keys = new Map<string, Row>();
  for (const r of [...cur, ...base]) keys.set(JSON.stringify(r.dims), r.dims);
  const find = (list: typeof cur, k: string) => list.find((r) => JSON.stringify(r.dims) === k)?.sums;
  const wTotC = cur.reduce((a, r) => a + (r.sums[rs.weight] ?? 0), 0);
  const wTotB = base.reduce((a, r) => a + (r.sums[rs.weight] ?? 0), 0);

  const segs = [...keys.entries()].map(([k, dims]) => {
    const sc = find(cur, k);
    const sb = find(base, k);
    const wc = sc && wTotC ? (sc[rs.weight] ?? 0) / wTotC : 0;
    const wb = sb && wTotB ? (sb[rs.weight] ?? 0) / wTotB : 0;
    let rc = sc ? rs.rate(sc) : null;
    let rb = sb ? rs.rate(sb) : null;
    rc ??= rb ?? 0;
    rb ??= rc;
    const rateEffect = ((wc + wb) / 2) * (rc - rb);
    const mixEffect = (wc - wb) * ((rc + rb) / 2);
    return { dims, sc, sb, wc, wb, rateEffect, mixEffect };
  });
  const totalDelta = segs.reduce((a, s) => a + s.rateEffect + s.mixEffect, 0);
  const share = (v: number) => (totalDelta === 0 ? null : Math.round((v / totalDelta) * 1000) / 10);
  const rateTotal = segs.reduce((a, s) => a + s.rateEffect, 0);
  const mixTotal = segs.reduce((a, s) => a + s.mixEffect, 0);

  const rows = segs
    .map((s) => ({
      segment: segLabel(s.dims),
      [`${metric}_current`]: roundMetric(metric, s.sc ? computeMetric(metric, s.sc) : null),
      [`${metric}_baseline`]: roundMetric(metric, s.sb ? computeMetric(metric, s.sb) : null),
      [`${rs.weight === 'spend_usd' ? 'spend' : rs.weight}_share_current_pct`]: r1(s.wc * 100),
      [`${rs.weight === 'spend_usd' ? 'spend' : rs.weight}_share_baseline_pct`]: r1(s.wb * 100),
      rate_effect_share_pct: share(s.rateEffect),
      mix_effect_share_pct: share(s.mixEffect),
      _abs: Math.abs(s.rateEffect + s.mixEffect),
    }))
    .sort((a, b) => b._abs - a._abs)
    .map(({ _abs, ...rest }) => rest);

  return {
    explanation:
      'Share of the blended change explained by each segment. rate = the segment itself got better/worse; ' +
      `mix = budget moved toward/away from it (weights: ${rs.weight === 'spend_usd' ? 'spend share' : rs.weight + ' share'}).`,
    rate_effect_share_pct: share(rateTotal),
    mix_effect_share_pct: share(mixTotal),
    segments: rows.slice(0, 8),
  };
}

// ---------- over_time ----------

function overTime(input: ExplainInput) {
  const metric = input.metric;
  const def = METRICS[metric];
  const cur = resolvePeriod(input.current);
  const basePeriod = input.baseline ?? defaultBaseline(cur, input.current.preset);
  const base = resolvePeriod(basePeriod);
  const notes = [...cur.notes, ...base.notes];
  const warnings: Warning[] = [];
  const segmentBy = (input.segmentBy ?? ['channel', 'country']) as Dimension[];

  // Baseline is evaluated on mature days only.
  const baseWin = applyMaturity(base, [metric], 'trim').windows[metric]!;
  if (baseWin.to !== base.to) notes.push(`Baseline ${METRICS[metric].label} uses ${fmtRange(baseWin)} (mature days only).`);
  const baseRows = sumsBy(segmentBy, input.filters, baseWin);
  const baseTot = totalSums(baseRows);
  const baseValue = computeMetric(metric, baseTot);

  // Current: does it contain days whose data is still arriving?
  const complete = completeThrough(def.maturityLagDays);
  const immature = cur.to > complete;
  const reportedRows = sumsBy(segmentBy, input.filters, cur);
  const reportedValue = computeMetric(metric, totalSums(reportedRows));

  let timing: Record<string, unknown> | undefined;
  let curRows = reportedRows;
  let verdict: string;
  let realChange: boolean;

  if (immature) {
    const proxy = PROXY[metric];
    const proxyCur = proxy ? computeMetric(proxy, totalSums(reportedRows)) : null;
    const proxyBase = proxy ? computeMetric(proxy, totalSums(sumsBy([], input.filters, base))) : null;
    const proxyChange = pct(proxyCur, proxyBase);

    let projected: number | null = null;
    let low: number | null = null;
    let high: number | null = null;
    if (NOWCASTABLE.has(metric)) {
      curRows = sumsBy(segmentBy, input.filters, cur, true);
      const tot = totalSums(curRows);
      projected = computeMetric(metric, tot);
      const variance = curRows.reduce((a, r) => a + r.nowcastVariance, 0);
      const sd = Math.sqrt(variance);
      const at = (d: number) => computeMetric(metric, { ...tot, subscriptions: (tot.subscriptions ?? 0) + d, trial_conversions: (tot.trial_conversions ?? 0) + d });
      const a = at(-Z80 * sd);
      const b = at(Z80 * sd);
      low = a === null || b === null ? null : Math.min(a, b);
      high = a === null || b === null ? null : Math.max(a, b);
    }
    // No nowcast (e.g. D7 ROAS): use the mature part of the window, if any.
    const matureWin = !NOWCASTABLE.has(metric) && complete >= cur.from ? { from: cur.from, to: complete } : null;
    if (matureWin) curRows = sumsBy(segmentBy, input.filters, matureWin);
    const matureValue = matureWin ? computeMetric(metric, totalSums(curRows)) : null;

    const projChange = pct(projected, baseValue);
    const matureChange = pct(matureValue, baseValue);
    const bestEstimateChange = projChange ?? matureChange;
    const proxyFlat = proxyChange !== null && Math.abs(proxyChange) < FLAT_PCT;
    // With a nowcast, a move is real only if the baseline falls outside the 80% band of the projection.
    const outsideBand = low !== null && high !== null && baseValue !== null ? baseValue < low || baseValue > high : true;
    realChange = bestEstimateChange !== null ? Math.abs(bestEstimateChange) >= FLAT_PCT * 2 && outsideBand : !proxyFlat;
    const evidence =
      (projected !== null
        ? `Projected final value ${fmtV(metric, projected)} (80% range ${fmtV(metric, low)}–${fmtV(metric, high)}) vs baseline ${fmtV(metric, baseValue)} (${projChange}%). `
        : '') +
      (matureWin ? `On mature days only (${fmtRange(matureWin)}): ${fmtV(metric, matureValue)} vs ${fmtV(metric, baseValue)} (${matureChange}%). ` : '') +
      (proxy ? `${METRICS[proxy].label} (available on day 0) moved ${proxyChange}%.` : '');
    verdict = realChange
      ? `${def.label} for ${cur.label} is partly immature, but the evidence still points to a real move. ${evidence}`
      : `Not a real change: ${def.label} for ${cur.label} reads ${fmtV(metric, reportedValue)} only because data is still arriving. ${evidence}`;

    timing = {
      reported_value: roundMetric(metric, reportedValue),
      reported_vs_baseline_pct: pct(reportedValue, baseValue),
      immature_days: fmtRange({ from: cur.from > complete ? cur.from : addDays(complete, 1), to: cur.to }),
      complete_through: complete,
      projected_value: roundMetric(metric, projected),
      projected_low_80: roundMetric(metric, low),
      projected_high_80: roundMetric(metric, high),
      projected_vs_baseline_pct: projChange,
      mature_days_value: roundMetric(metric, matureValue),
      mature_days_window: matureWin ? fmtRange(matureWin) : null,
      proxy_metric: proxy ?? null,
      proxy_current: proxy ? roundMetric(proxy, proxyCur) : null,
      proxy_baseline: proxy ? roundMetric(proxy, proxyBase) : null,
      proxy_change_pct: proxyChange,
    };
    warnings.push({
      code: 'immature',
      message: `${def.label} for ${timing.immature_days} is not final (data still arriving). Say so and lead with the projection / proxy, not the reported value.`,
      keywords: IMMATURE_KEYWORDS,
    });
  } else {
    const change = pct(reportedValue, baseValue);
    realChange = change !== null && Math.abs(change) >= FLAT_PCT;
    verdict = realChange
      ? `${def.label} moved ${change! > 0 ? 'up' : 'down'} ${Math.abs(change!)}% (${fmtV(metric, baseValue)} → ${fmtV(metric, reportedValue)}).`
      : `${def.label} is roughly flat (${change}%).`;
  }

  const curTot = totalSums(curRows);
  const curValue = computeMetric(metric, curTot);

  // Funnel decomposition (log shares): Δln(metric) = Σ sign·Δln(driver)
  let funnel: Record<string, unknown>[] | undefined;
  const drivers = FUNNEL[metric];
  if (realChange && drivers && curValue && baseValue) {
    const total = Math.log(curValue / baseValue);
    funnel = drivers.map((d) => {
      const c = d.value(curTot);
      const b = d.value(baseTot);
      const contrib = c && b ? d.sign * Math.log(c / b) : 0;
      return {
        driver: d.label,
        current: d.format === 'pct' ? r1(c) : r2(c),
        baseline: d.format === 'pct' ? r1(b) : r2(b),
        change_pct: pct(c, b),
        share_of_metric_change_pct: total === 0 ? null : Math.round((contrib / total) * 1000) / 10,
        direction: contrib > 0 ? (def.betterWhen === 'lower' ? 'pushes metric up (worse)' : 'pushes metric up (better)') : contrib < 0 ? (def.betterWhen === 'lower' ? 'pushes metric down (better)' : 'pushes metric down (worse)') : 'no effect',
      };
    });
  }

  return {
    mode: 'over_time' as const,
    metric,
    verdict,
    real_change: realChange,
    current: {
      period: cur.label,
      value: roundMetric(metric, curValue),
      value_basis: !immature ? 'reported (mature)' : NOWCASTABLE.has(metric) ? 'projected (nowcast)' : complete >= cur.from ? `mature days only (through ${complete})` : 'reported (immature)',
    },
    baseline: { period: `${base.label}${baseWin.to !== base.to ? `, mature days ${fmtRange(baseWin)}` : ''}`, value: roundMetric(metric, baseValue) },
    change_pct: pct(curValue, baseValue),
    timing,
    // Decomposing a change that is within noise only produces noisy shares; skip it.
    funnel: realChange ? funnel : undefined,
    segments: realChange ? mixVsRate(metric, curRows, baseRows) : undefined,
    decomposition_skipped: realChange ? undefined : 'Change is within noise, so no driver / segment breakdown.',
    notes,
    warnings,
  };
}

// ---------- between_groups ----------

function betweenGroups(input: ExplainInput) {
  if (!input.groups) throw new Error('between_groups needs groups: { dimension, a, b }');
  const metric = input.metric;
  const { dimension, a, b } = input.groups;
  const segmentBy = (input.segmentBy ?? ['country']) as Dimension[];
  const cur = resolvePeriod(input.current);
  const notes = [...cur.notes];
  const mat = applyMaturity(cur, [metric, 'd7_roas', 'cpi'], 'trim');
  notes.push(...mat.notes);
  const win = mat.windows[metric]!;
  const rs = rateSpace(metric);

  const groupFilter = (v: string): Filters => ({ ...input.filters, [dimension]: v });
  const label = (v: string) => (dimension === 'channel' ? CHANNEL_LABEL[resolveEntity('channel', v)[0]!] ?? v : v);
  const A = { name: label(a), rows: sumsBy(segmentBy, groupFilter(a), win) };
  const B = { name: label(b), rows: sumsBy(segmentBy, groupFilter(b), win) };
  // Secondary metrics on their own mature windows
  const roasWin = mat.windows.d7_roas!;
  const roasA = sumsBy(segmentBy, groupFilter(a), roasWin);
  const roasB = sumsBy(segmentBy, groupFilter(b), roasWin);

  const keyOf = (r: { dims: Row }) => JSON.stringify(r.dims);
  const keys = new Map<string, Row>();
  for (const r of [...A.rows, ...B.rows]) keys.set(keyOf(r), r.dims);
  const totA = totalSums(A.rows);
  const totB = totalSums(B.rows);
  const spendA = totA.spend_usd ?? 0;
  const spendB = totB.spend_usd ?? 0;

  const better = METRICS[metric].betterWhen;
  let aWins = 0;
  let shared = 0;
  const onlyOne: string[] = [];
  const segments = [...keys.entries()].map(([k, dims]) => {
    const sa = A.rows.find((r) => keyOf(r) === k)?.sums;
    const sb = B.rows.find((r) => keyOf(r) === k)?.sums;
    const ra = roasA.find((r) => keyOf(r) === k)?.sums;
    const rb = roasB.find((r) => keyOf(r) === k)?.sums;
    const va = sa ? computeMetric(metric, sa) : null;
    const vb = sb ? computeMetric(metric, sb) : null;
    if (va !== null && vb !== null) {
      shared++;
      if (better === 'lower' ? va < vb : va > vb) aWins++;
    } else onlyOne.push(`${segLabel(dims)} (${va === null ? A.name : B.name} does not run there)`);
    return {
      segment: segLabel(dims),
      [`${A.name}_${metric}`]: roundMetric(metric, va),
      [`${B.name}_${metric}`]: roundMetric(metric, vb),
      [`${A.name}_spend_share_pct`]: sa && spendA ? r1(((sa.spend_usd ?? 0) / spendA) * 100) : null,
      [`${B.name}_spend_share_pct`]: sb && spendB ? r1(((sb.spend_usd ?? 0) / spendB) * 100) : null,
      ...(metric !== 'd7_roas'
        ? {
            [`${A.name}_d7_roas`]: ra ? roundMetric('d7_roas', computeMetric('d7_roas', ra)) : null,
            [`${B.name}_d7_roas`]: rb ? roundMetric('d7_roas', computeMetric('d7_roas', rb)) : null,
          }
        : {}),
    };
  });

  // Mix-adjusted: A's segment rates re-weighted to B's mix, over segments both run in.
  const common = [...keys.keys()].filter((k) => A.rows.some((r) => keyOf(r) === k) && B.rows.some((r) => keyOf(r) === k));
  const wB = (k: string) => B.rows.find((r) => keyOf(r) === k)!.sums[rs.weight] ?? 0;
  const wBTot = common.reduce((s, k) => s + wB(k), 0);
  const mixAdj = (rows: typeof A.rows) => {
    const r = common.reduce((s, k) => s + (wB(k) / wBTot) * (rs.rate(rows.find((x) => keyOf(x) === k)!.sums) ?? 0), 0);
    return rs.inverse ? (r ? (1 / r) * (METRICS[metric].scale ?? 1) : null) : METRICS[metric].format === 'pct' ? r * 100 : r;
  };
  const blendedA = computeMetric(metric, totA);
  const blendedB = computeMetric(metric, totB);
  const aAdj = common.length && wBTot ? mixAdj(A.rows) : null;
  const bAdj = common.length && wBTot ? mixAdj(B.rows) : null;

  // Funnel comparison of the two groups: which step explains the gap (log shares of ln(A / B)).
  const drivers = FUNNEL[metric];
  let funnel: Record<string, unknown>[] | undefined;
  if (drivers && blendedA && blendedB) {
    const total = Math.log(blendedA / blendedB);
    funnel = drivers.map((d) => {
      const va = d.value(totA);
      const vb = d.value(totB);
      const contrib = va && vb ? d.sign * Math.log(va / vb) : 0;
      const r = (v: number | null) => (d.format === 'pct' ? r1(v) : r2(v));
      return {
        driver: d.label,
        [A.name]: r(va),
        [B.name]: r(vb),
        [`${A.name}_vs_${B.name}_pct`]: pct(va, vb),
        share_of_gap_pct: total === 0 ? null : Math.round((contrib / total) * 1000) / 10,
      };
    });
  }
  const groupTotals = (t: Sums) => ({
    spend: roundMetric('spend', computeMetric('spend', t)),
    subscriptions: roundMetric('subscriptions', computeMetric('subscriptions', t)),
    [metric]: roundMetric(metric, computeMetric(metric, t)),
    cpi: roundMetric('cpi', computeMetric('cpi', t)),
    cost_per_trial: roundMetric('cost_per_trial', computeMetric('cost_per_trial', t)),
    install_to_trial: roundMetric('install_to_trial', computeMetric('install_to_trial', t)),
    trial_to_sub_note: 'trial_to_sub is not shown here: it needs a 4-day window; use get_metrics if needed',
  });

  const topDriver = funnel?.reduce<Record<string, unknown> | undefined>(
    (best, d) => (Math.abs(Number(d.share_of_gap_pct ?? 0)) > Math.abs(Number(best?.share_of_gap_pct ?? 0)) ? d : best),
    undefined,
  );

  const topA = segments.reduce((m, s) => Math.max(m, Number(s[`${A.name}_spend_share_pct`] ?? 0)), 0);
  const topASeg = segments.find((s) => Number(s[`${A.name}_spend_share_pct`] ?? 0) === topA)?.segment;
  const blendedAWins = blendedA !== null && blendedB !== null && (better === 'lower' ? blendedA < blendedB : blendedA > blendedB);
  const paradox = shared > 0 && ((blendedAWins && aWins === 0) || (!blendedAWins && aWins === shared));

  // Like-for-like answer to "is A better than B?": per segment, then mix-adjusted as a tie-breaker.
  const word = better === 'lower' ? 'cheaper' : 'better';
  const adjAWins = aAdj !== null && bAdj !== null ? (better === 'lower' ? aAdj < bAdj : aAdj > bAdj) : null;
  const likeForLike: 'yes' | 'no' | 'mixed' =
    shared === 0 ? (blendedAWins ? 'yes' : 'no') : aWins === shared ? 'yes' : aWins === 0 ? 'no' : adjAWins === null ? 'mixed' : adjAWins ? 'yes' : 'no';
  const directAnswer =
    likeForLike === 'mixed'
      ? `Mixed: ${A.name} is ${word} in ${aWins} of ${shared} shared segments.`
      : `${likeForLike === 'yes' ? 'Yes' : 'No'}: like for like, ${likeForLike === 'yes' ? A.name : B.name} is ${word}` +
        (shared ? ` (${likeForLike === 'yes' ? aWins : shared - aWins} of ${shared} shared segments` + (aAdj !== null && bAdj !== null ? `; mix-adjusted ${fmtV(metric, aAdj)} vs ${fmtV(metric, bAdj)})` : ')') : '') +
        (paradox ? `, even though the blended number favors ${blendedAWins ? A.name : B.name}.` : '.');

  const warnings: Warning[] = [];
  if (paradox)
    warnings.push({
      code: 'mix',
      message: `Blended ${METRICS[metric].label} favors ${blendedAWins ? A.name : B.name}, but segment by segment ${blendedAWins ? B.name : A.name} is better in ${blendedAWins ? shared - aWins : aWins} of ${shared} shared segments. The blended gap is a budget-mix effect; the answer must say so.`,
      keywords: ['mix', 'because most', 'budget is in', 'spend is in', 'country by country', 'every country', 'each country', 'per country', 'segment', 'weighted', 'skewed', 'concentrated'],
    });

  return {
    mode: 'between_groups' as const,
    metric,
    period: cur.label,
    window: fmtRange(win),
    direct_answer: `Is ${A.name} ${word} than ${B.name}? ${directAnswer}`,
    verdict:
      `Blended ${METRICS[metric].label}: ${A.name} ${fmtV(metric, blendedA)} vs ${B.name} ${fmtV(metric, blendedB)}. ` +
      `${A.name} is better in ${aWins} of ${shared} segments both run in. ` +
      (paradox ? `The blended gap is a mix effect: ${topA}% of ${A.name} spend is in ${topASeg}. ` : '') +
      (topDriver ? `Funnel: ${topDriver.driver} explains ${topDriver.share_of_gap_pct}% of the gap.` : ''),
    blended: { [A.name]: roundMetric(metric, blendedA), [B.name]: roundMetric(metric, blendedB) },
    group_totals: { [A.name]: groupTotals(totA), [B.name]: groupTotals(totB) },
    funnel_gap: funnel,
    mix_adjusted: {
      explanation: `Both groups re-weighted to ${B.name}'s ${segmentBy.join('×')} mix over segments both run in.`,
      [A.name]: roundMetric(metric, aAdj),
      [B.name]: roundMetric(metric, bAdj),
    },
    a_better_in_segments: aWins,
    shared_segments: shared,
    not_shared: onlyOne,
    segments,
    d7_roas_window: metric !== 'd7_roas' ? fmtRange(roasWin) : undefined,
    totals_d7_roas:
      metric !== 'd7_roas'
        ? { [A.name]: roundMetric('d7_roas', computeMetric('d7_roas', totalSums(roasA))), [B.name]: roundMetric('d7_roas', computeMetric('d7_roas', totalSums(roasB))) }
        : undefined,
    notes,
    warnings,
  };
}

function fmtV(metric: MetricId, v: number | null): string {
  const r = roundMetric(metric, v);
  if (r === null) return 'n/a';
  return METRICS[metric].format === 'usd' ? `$${r.toFixed(2)}` : METRICS[metric].format === 'pct' ? `${r}%` : String(r);
}

export function explainChange(raw: ExplainInput) {
  const input = ExplainInputSchema.parse(raw);
  return input.mode === 'over_time' ? overTime(input) : betweenGroups(input);
}

// Exported for tests.
export const _internal = { defaultBaseline, lastDataDay };
export type { DateRange };
