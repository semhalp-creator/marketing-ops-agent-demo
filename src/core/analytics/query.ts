/**
 * getMetrics(): the workhorse behind most answers.
 *
 * Builds parameterized SQL over a fixed join (ads_daily → ads → ad_sets → campaigns), applies the
 * maturity rules per metric, optionally compares against a second period, and returns rounded values
 * plus the notes/warnings the answer has to carry.
 */
import { z } from 'zod';
import type { SQLInputValue } from 'node:sqlite';
import { queryAll } from '../db.ts';
import { fmtRange, maxDate, PeriodSchema, rangeLength, resolvePeriod, type DateRange, type Period } from '../domain/dates.ts';
import { CONCEPT_SQL, CHANNEL_LABEL, marketExists, resolveEntity, type EntityKind } from '../domain/entities.ts';
import { applyMaturity, type MaturityMode, type MetricWindow, type Warning } from '../domain/maturity.ts';
import { COLUMNS, columnsFor, computeMetric, METRIC_IDS, METRICS, roundMetric, type Column, type MetricId, type Sums } from '../domain/metrics.ts';
import { adsetRates, nowcastStart, projectCells, Z80, type NowcastAdjustment } from './nowcast.ts';

// ---------- input schema ----------

export const DIMENSIONS = ['channel', 'country', 'campaign', 'adset', 'ad', 'concept', 'creative_type', 'date', 'week', 'month'] as const;
export type Dimension = (typeof DIMENSIONS)[number];

const strOrList = z.union([z.string(), z.array(z.string())]);

export const FiltersSchema = z
  .object({
    channel: strOrList.optional().describe('meta | tiktok'),
    country: strOrList.optional().describe('US | CA | FR | MX (names like "France" also work)'),
    campaign: strOrList.optional(),
    adset: strOrList.optional().describe('Ad set name, e.g. US_Prospect_B'),
    ad: strOrList.optional().describe('Ad name, e.g. Airport_Fail_v3 (a name can exist in several ad sets)'),
    concept: strOrList.optional().describe('Creative concept = ad name without the _vN suffix, e.g. Airport_Fail'),
    creative_type: strOrList.optional().describe('video | image'),
  })
  .describe('Filters; values are names or ids. Several values = OR.');

export type Filters = z.infer<typeof FiltersSchema>;

export const GetMetricsInputSchema = z.object({
  metrics: z.array(z.enum(METRIC_IDS)).min(1).describe('Metrics to compute'),
  groupBy: z.array(z.enum(DIMENSIONS)).optional().describe('Break down by these dimensions (omit for a single total row)'),
  filters: FiltersSchema.optional(),
  period: PeriodSchema,
  maturity: z
    .enum(['trim', 'include', 'nowcast'])
    .optional()
    .describe(
      'trim (default): drop days whose data is still arriving, per metric. include: raw values incl. immature days. ' +
        'nowcast: project final subscriptions/conversions for recent days (gives value with low/high band).',
    ),
  sort: z.object({ metric: z.enum(METRIC_IDS), dir: z.enum(['asc', 'desc']) }).optional(),
  limit: z.number().int().min(1).max(200).optional().describe('Max rows (default 20)'),
  compareTo: PeriodSchema.optional().describe('Second period; adds <metric>_prev, _change and _pct_change per row'),
  vsAdset: z
    .boolean()
    .optional()
    .describe(
      'With groupBy ad: adds each ad\'s own ad set value (<metric>_adset) and the gap (<metric>_vs_adset_pct). ' +
        'Negative gap = the ad\'s value is BELOW its ad set\'s (for CAC/CPI that means cheaper; e.g. -24 = 24% below). ' +
        'Use for "ads beating their ad set" questions and team definitions.',
    ),
});

export type GetMetricsInput = z.infer<typeof GetMetricsInputSchema>;

// ---------- output ----------

export type Row = Record<string, string | number | null>;

export interface MetricsResult {
  rows: Row[];
  totals: Row;
  meta: {
    period: string;
    from: string;
    to: string;
    /** Date window actually used for each metric after maturity rules. */
    windows: Record<string, string>;
    compareTo?: { period: string; windows: Record<string, string> };
    totalRows: number;
    units: Record<string, string>;
    notes: string[];
    warnings: Warning[];
  };
}

// ---------- SQL building ----------

const FROM_JOIN = `FROM ads_daily d
  JOIN ads a ON a.ad_id = d.ad_id
  JOIN ad_sets s ON s.adset_id = a.adset_id
  JOIN campaigns c ON c.campaign_id = s.campaign_id`;

/** Each dimension → the columns it outputs (alias → SQL expression). Extra columns give context. */
const DIM_COLUMNS: Record<Dimension, [string, string][]> = {
  channel: [['channel', 'c.channel']],
  country: [['country', 'c.country']],
  campaign: [['campaign', 'c.name'], ['channel', 'c.channel'], ['country', 'c.country']],
  adset: [['adset', 's.name'], ['channel', 'c.channel'], ['country', 'c.country']],
  ad: [['ad_id', 'a.ad_id'], ['ad', 'a.name'], ['adset', 's.name'], ['channel', 'c.channel'], ['country', 'c.country']],
  concept: [['concept', CONCEPT_SQL]],
  creative_type: [['creative_type', 'a.creative_type']],
  date: [['date', 'd.date']],
  week: [['week_start', "date(d.date, 'weekday 0', '-6 days')"]],
  month: [['month', 'substr(d.date, 1, 7)']],
};

const FILTER_SQL: Record<keyof Filters, { kind: EntityKind | null; expr: string }> = {
  channel: { kind: 'channel', expr: 'c.channel' },
  country: { kind: 'country', expr: 'c.country' },
  campaign: { kind: 'campaign', expr: 'c.campaign_id' },
  adset: { kind: 'adset', expr: 's.adset_id' },
  ad: { kind: 'ad', expr: 'a.ad_id' },
  concept: { kind: 'concept', expr: `(${CONCEPT_SQL})` },
  creative_type: { kind: null, expr: 'a.creative_type' },
};

const asList = (v: string | string[] | undefined) => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

export function buildWhere(filters: Filters = {}): { sql: string; params: SQLInputValue[] } {
  const parts: string[] = [];
  const params: SQLInputValue[] = [];
  for (const key of Object.keys(FILTER_SQL) as (keyof Filters)[]) {
    const values = asList(filters[key]);
    if (!values.length) continue;
    const { kind, expr } = FILTER_SQL[key];
    const resolved = kind ? values.flatMap((v) => resolveEntity(kind, v)) : values.map((v) => v.toLowerCase());
    parts.push(`${expr} IN (${resolved.map(() => '?').join(', ')})`);
    params.push(...resolved);
  }
  return { sql: parts.length ? ` AND ${parts.join(' AND ')}` : '', params };
}

function dimColumns(groupBy: Dimension[]): [string, string][] {
  const seen = new Map<string, string>();
  for (const g of groupBy) for (const [alias, expr] of DIM_COLUMNS[g]) if (!seen.has(alias)) seen.set(alias, expr);
  return [...seen.entries()];
}

interface Bucket {
  dims: Row;
  /** sums per window key */
  sums: Map<string, Sums>;
  nowcast: Map<string, NowcastAdjustment>;
}

const windowKey = (w: DateRange) => `${w.from}|${w.to}`;

/** Run the aggregate query for one window and merge it into buckets. */
function aggregate(
  buckets: Map<string, Bucket>,
  dims: [string, string][],
  where: { sql: string; params: SQLInputValue[] },
  win: DateRange,
  cols: Column[],
) {
  const select = [...dims.map(([a, e]) => `${e} AS ${a}`), ...cols.map((c) => `SUM(d.${c}) AS ${c}`), 'COUNT(*) AS _n'].join(', ');
  const groupSql = dims.length ? ` GROUP BY ${dims.map(([, e]) => e).join(', ')}` : '';
  const rows = queryAll(`SELECT ${select} ${FROM_JOIN} WHERE d.date BETWEEN ? AND ?${where.sql}${groupSql}`, [
    win.from,
    win.to,
    ...where.params,
  ]);
  for (const r of rows) {
    if (r._n === 0) continue; // an ungrouped aggregate over zero rows still returns one NULL row
    const dimVals: Row = {};
    for (const [a] of dims) dimVals[a] = r[a] as string;
    const key = JSON.stringify(dimVals);
    const b = buckets.get(key) ?? { dims: dimVals, sums: new Map(), nowcast: new Map() };
    const sums: Sums = {};
    for (const c of cols) sums[c] = (r[c] as number | null) ?? 0;
    b.sums.set(windowKey(win), sums);
    buckets.set(key, b);
  }
}

/** Project conversions for the immature tail of a window, per output group. */
function applyNowcast(
  buckets: Map<string, Bucket>,
  dims: [string, string][],
  where: { sql: string; params: SQLInputValue[] },
  win: DateRange,
) {
  const start = maxDate(win.from, nowcastStart());
  if (start > win.to) return;
  const rates = adsetRates();
  const select = [...dims.map(([a, e]) => `${e} AS ${a}`), 's.adset_id AS _adset', 'd.date AS _date'].join(', ');
  const groupCols = [...dims.map(([, e]) => e), 's.adset_id', 'd.date'].join(', ');
  const rows = queryAll(
    `SELECT ${select}, SUM(d.trials) AS trials, SUM(d.trial_conversions) AS trial_conversions
     ${FROM_JOIN} WHERE d.date BETWEEN ? AND ?${where.sql} GROUP BY ${groupCols}`,
    [start, win.to, ...where.params],
  );
  const cells = new Map<string, { adset_id: string; trials: number; trial_conversions: number }[]>();
  for (const r of rows) {
    const dimVals: Row = {};
    for (const [a] of dims) dimVals[a] = r[a] as string;
    const key = JSON.stringify(dimVals);
    cells.set(key, [
      ...(cells.get(key) ?? []),
      { adset_id: r._adset as string, trials: r.trials as number, trial_conversions: r.trial_conversions as number },
    ]);
  }
  for (const [key, list] of cells) {
    const b = buckets.get(key);
    if (b) b.nowcast.set(windowKey(win), projectCells(list, rates));
  }
}

const NOWCAST_METRICS = new Set<MetricId>(['subscriptions', 'trial_conversions', 'cac', 'trial_to_sub']);

/** Compute metric values for one bucket, honoring each metric's window. */
function computeRow(b: Bucket, metrics: MetricId[], windows: Record<string, MetricWindow>, mode: MaturityMode): Row {
  const out: Row = { ...b.dims };
  if (typeof out.channel === 'string') out.channel = CHANNEL_LABEL[out.channel] ?? out.channel;
  for (const m of metrics) {
    const w = windows[m]!;
    const sums = b.sums.get(windowKey(w));
    if (!sums) {
      out[m] = null;
      continue;
    }
    const nc = mode === 'nowcast' && NOWCAST_METRICS.has(m) ? b.nowcast.get(windowKey(w)) : undefined;
    if (nc && nc.delta > 0) {
      const reported = computeMetric(m, sums);
      const sd = Math.sqrt(nc.variance);
      const adj = (d: number): Sums => ({
        ...sums,
        subscriptions: (sums.subscriptions ?? 0) + d,
        trial_conversions: (sums.trial_conversions ?? 0) + d,
      });
      const value = computeMetric(m, adj(nc.delta));
      const a = computeMetric(m, adj(Math.max(0, nc.delta - Z80 * sd)));
      const c = computeMetric(m, adj(nc.delta + Z80 * sd));
      out[m] = roundMetric(m, value);
      out[`${m}_reported`] = roundMetric(m, reported);
      out[`${m}_low`] = roundMetric(m, a === null || c === null ? null : Math.min(a, c));
      out[`${m}_high`] = roundMetric(m, a === null || c === null ? null : Math.max(a, c));
    } else {
      out[m] = roundMetric(m, computeMetric(m, sums));
    }
  }
  return out;
}

interface PeriodRun {
  label: string;
  range: DateRange;
  rows: Row[];
  totals: Row;
  windows: Record<string, MetricWindow>;
  notes: string[];
  warnings: Warning[];
}

function runPeriod(input: GetMetricsInput, period: Period): PeriodRun {
  const resolved = resolvePeriod(period);
  const mode: MaturityMode = input.maturity ?? 'trim';
  const metrics = [...new Set(input.metrics)];
  // The sort metric (or the first metric, which is the default sort) keeps its own window.
  const primary = input.sort?.metric ?? metrics[0];
  const mat = applyMaturity(resolved, metrics, mode, primary);
  const where = buildWhere(input.filters);
  const dims = dimColumns(input.groupBy ?? []);

  // One query per distinct window, each with only the columns its metrics need.
  const byWindow = new Map<string, { win: MetricWindow; metrics: MetricId[] }>();
  for (const m of metrics) {
    const w = mat.windows[m]!;
    const k = windowKey(w);
    byWindow.set(k, { win: w, metrics: [...(byWindow.get(k)?.metrics ?? []), m] });
  }

  const buckets = new Map<string, Bucket>();
  const totalBuckets = new Map<string, Bucket>();
  for (const { win, metrics: ms } of byWindow.values()) {
    const cols = columnsFor(ms);
    if (mode === 'nowcast') for (const c of ['subscriptions', 'trial_conversions', 'trials'] as Column[]) if (!cols.includes(c)) cols.push(c);
    aggregate(buckets, dims, where, win, cols);
    aggregate(totalBuckets, [], where, win, cols);
    if (mode === 'nowcast' && win.containsImmatureDays) {
      applyNowcast(buckets, dims, where, win);
      applyNowcast(totalBuckets, [], where, win);
    }
  }

  const rows = [...buckets.values()].map((b) => computeRow(b, metrics, mat.windows, mode));
  const totalBucket = totalBuckets.values().next().value;
  const totals = totalBucket ? computeRow(totalBucket, metrics, mat.windows, mode) : {};

  // Share of spend: needed for every mix discussion ("most TikTok spend is in Mexico").
  if (metrics.includes('spend') && dims.length && typeof totals.spend === 'number' && totals.spend > 0) {
    for (const r of rows) r.share_of_spend = typeof r.spend === 'number' ? Math.round((r.spend / totals.spend) * 1000) / 10 : null;
  }

  return { label: resolved.label, range: resolved, rows, totals, windows: mat.windows, notes: [...resolved.notes, ...mat.notes], warnings: mat.warnings };
}

const fmtWindows = (w: Record<string, MetricWindow>) =>
  Object.fromEntries(Object.entries(w).map(([m, v]) => [m, fmtRange(v) + (v.immature ? ' (immature)' : '')]));

export function getMetrics(rawInput: GetMetricsInput): MetricsResult {
  const input = GetMetricsInputSchema.parse(rawInput);
  const metrics = [...new Set(input.metrics)];
  const warnings: Warning[] = [];
  const notes: string[] = [];

  // Honest empty answers: a channel that doesn't run in a country.
  const ch = asList(input.filters?.channel).flatMap((v) => resolveEntity('channel', v));
  const co = asList(input.filters?.country).flatMap((v) => resolveEntity('country', v));
  for (const c of ch)
    for (const k of co)
      if (!marketExists(c, k))
        warnings.push({
          code: 'no_data',
          message: `${CHANNEL_LABEL[c]} does not run in ${k}: there are no ${CHANNEL_LABEL[c]} campaigns in ${k}, so there is nothing to report there.`,
          keywords: ["doesn't run", 'does not run', 'not running', 'no campaigns', "isn't running", 'is not running', "don't run", 'do not run', 'not active', 'no tiktok', 'no meta'],
        });

  const cur = runPeriod(input, input.period);
  notes.push(...cur.notes);
  warnings.push(...cur.warnings);

  let rows = cur.rows;
  let totals = cur.totals;

  // Each ad against its own ad set (same period, same maturity windows), computed here, not by the model.
  if (input.vsAdset && input.groupBy?.includes('ad')) {
    const { ad: _ad, concept: _c, creative_type: _t, ...parentFilters } = input.filters ?? {};
    const parent = runPeriod({ ...input, groupBy: ['adset'], filters: parentFilters, compareTo: undefined, vsAdset: false }, input.period);
    const byAdset = new Map(parent.rows.map((r) => [r.adset, r]));
    rows = rows.map((r) => {
      const p = byAdset.get(r.adset);
      const out: Row = { ...r };
      for (const m of metrics) {
        const a = r[m];
        const b = p?.[m] ?? null;
        out[`${m}_adset`] = b;
        out[`${m}_vs_adset_pct`] = typeof a === 'number' && typeof b === 'number' && b !== 0 ? Math.round(((a - b) / Math.abs(b)) * 1000) / 10 : null;
      }
      return out;
    });
  }
  let compareMeta: MetricsResult['meta']['compareTo'];

  if (input.compareTo) {
    const prev = runPeriod({ ...input }, input.compareTo);
    notes.push(...prev.notes.map((n) => `[comparison period] ${n}`));
    warnings.push(...prev.warnings.map((w) => ({ ...w, message: `[comparison period] ${w.message}` })));
    const dimKey = (r: Row) => JSON.stringify(Object.fromEntries((input.groupBy ?? []).flatMap((g) => DIM_COLUMNS[g].map(([a]) => [a, r[a]]))));
    const prevByKey = new Map(prev.rows.map((r) => [dimKey(r), r]));
    // Totals (spend, installs, …) over periods of different length aren't comparable: compare per day.
    const days = (w: Record<string, MetricWindow>, m: MetricId) => rangeLength(w[m]!);
    const perDay = (m: MetricId) => METRICS[m].kind === 'sum' && days(cur.windows, m) !== days(prev.windows, m);
    if (metrics.some(perDay)) notes.push('The two periods have different lengths, so totals are also compared per day (<metric>_per_day, _prev_per_day, _per_day_pct_change).');
    const addChange = (r: Row, p: Row | undefined): Row => {
      const out: Row = { ...r };
      for (const m of metrics) {
        const a = r[m];
        const b = p?.[m] ?? null;
        out[`${m}_prev`] = b;
        out[`${m}_change`] = typeof a === 'number' && typeof b === 'number' ? roundMetric(m, a - b) : null;
        out[`${m}_pct_change`] = typeof a === 'number' && typeof b === 'number' && b !== 0 ? Math.round(((a - b) / Math.abs(b)) * 1000) / 10 : null;
        if (perDay(m) && typeof a === 'number' && typeof b === 'number') {
          const ad = a / days(cur.windows, m);
          const bd = b / days(prev.windows, m);
          const r2 = (v: number) => Math.round(v * 100) / 100;
          out[`${m}_per_day`] = r2(ad);
          out[`${m}_prev_per_day`] = r2(bd);
          out[`${m}_per_day_pct_change`] = bd !== 0 ? Math.round(((ad - bd) / Math.abs(bd)) * 1000) / 10 : null;
        }
      }
      return out;
    };
    rows = rows.map((r) => addChange(r, prevByKey.get(dimKey(r))));
    totals = addChange(totals, prev.totals);
    compareMeta = { period: prev.label, windows: fmtWindows(prev.windows) };
  }

  if (!rows.length && !warnings.some((w) => w.code === 'no_data')) {
    warnings.push({
      code: 'no_data',
      message: 'No rows match these filters in this period.',
      keywords: ['no data', 'no rows', 'no spend', 'nothing', 'no activity', 'did not run', "didn't run", 'not running'],
    });
  }

  // Sort (nulls last) and limit.
  const sortMetric = input.sort?.metric ?? (input.groupBy?.some((g) => g === 'date' || g === 'week' || g === 'month') ? undefined : metrics[0]);
  const dir = input.sort?.dir ?? 'desc';
  if (input.groupBy?.some((g) => g === 'date' || g === 'week' || g === 'month') && !input.sort) {
    rows.sort((a, b) => String(a.date ?? a.week_start ?? a.month).localeCompare(String(b.date ?? b.week_start ?? b.month)));
  } else if (sortMetric) {
    rows.sort((a, b) => {
      const x = a[sortMetric];
      const y = b[sortMetric];
      if (typeof x !== 'number') return 1;
      if (typeof y !== 'number') return -1;
      return dir === 'asc' ? x - y : y - x;
    });
  }
  const totalRows = rows.length;
  const limit = input.limit ?? 20;
  if (rows.length > limit) {
    notes.push(`Showing ${limit} of ${totalRows} rows.`);
    rows = rows.slice(0, limit);
  }

  const units: Record<string, string> = {};
  for (const m of metrics) units[m] = METRICS[m].format === 'usd' ? 'USD' : METRICS[m].format === 'pct' ? '%' : 'count';
  if (rows.some((r) => 'share_of_spend' in r)) units.share_of_spend = '%';

  return {
    rows,
    totals,
    meta: {
      period: cur.label,
      from: cur.range.from,
      to: cur.range.to,
      windows: fmtWindows(cur.windows),
      compareTo: compareMeta,
      totalRows,
      units,
      notes,
      warnings,
    },
  };
}

/**
 * Raw column sums per group for one date window (used by explainChange and the scorecard, which need
 * sums rather than rounded metric values). With nowcast=true, projected conversions are added to
 * subscriptions and trial_conversions for the immature tail of the window.
 */
export function sumsBy(
  groupBy: Dimension[],
  filters: Filters | undefined,
  win: DateRange,
  nowcast = false,
): { dims: Row; sums: Sums; nowcastDelta: number; nowcastVariance: number }[] {
  const dims = dimColumns(groupBy);
  const where = buildWhere(filters);
  const buckets = new Map<string, Bucket>();
  const cols: Column[] = [...COLUMNS];
  aggregate(buckets, dims, where, win, cols);
  if (nowcast) applyNowcast(buckets, dims, where, win);
  return [...buckets.values()].map((b) => {
    const sums = { ...b.sums.get(windowKey(win))! };
    const nc = b.nowcast.get(windowKey(win));
    if (nc) {
      sums.subscriptions = (sums.subscriptions ?? 0) + nc.delta;
      sums.trial_conversions = (sums.trial_conversions ?? 0) + nc.delta;
    }
    return { dims: b.dims, sums, nowcastDelta: nc?.delta ?? 0, nowcastVariance: nc?.variance ?? 0 };
  });
}

