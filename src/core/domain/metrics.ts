/**
 * Metric registry: the single source of truth for what each metric means, how it is computed
 * from ads_daily columns, how it is formatted and how long its data takes to mature.
 */

export const COLUMNS = [
  'impressions',
  'clicks',
  'installs',
  'trials',
  'trial_conversions',
  'subscriptions',
  'spend_usd',
  'd7_revenue_usd',
] as const;
export type Column = (typeof COLUMNS)[number];

export type Format = 'usd' | 'pct' | 'int';

/**
 * Days trimmed from the end of the data before a metric counts as complete.
 * Trials last 3 days and outcomes are booked on the install day, so:
 *  - subscriptions / CAC: 3 days
 *  - trial conversions / trial→sub: 4 days (a trial can start the day after install)
 *  - D7 revenue / ROAS: 7 days
 */
export type MaturityLag = 0 | 3 | 4 | 7;

export interface MetricDef {
  id: string;
  label: string;
  kind: 'sum' | 'ratio';
  num: Column;
  den?: Column;
  /** Multiplier applied to num/den (CPM = 1000 × spend / impressions). */
  scale?: number;
  format: Format;
  betterWhen: 'lower' | 'higher' | 'neutral';
  maturityLagDays: MaturityLag;
  description: string;
}

const defs = [
  { id: 'spend', label: 'Spend', kind: 'sum', num: 'spend_usd', format: 'usd', betterWhen: 'neutral', maturityLagDays: 0, description: 'Ad spend in USD' },
  { id: 'impressions', label: 'Impressions', kind: 'sum', num: 'impressions', format: 'int', betterWhen: 'higher', maturityLagDays: 0, description: 'Ad impressions' },
  { id: 'clicks', label: 'Clicks', kind: 'sum', num: 'clicks', format: 'int', betterWhen: 'higher', maturityLagDays: 0, description: 'Ad clicks' },
  { id: 'installs', label: 'Installs', kind: 'sum', num: 'installs', format: 'int', betterWhen: 'higher', maturityLagDays: 0, description: 'First app opens attributed to an ad' },
  { id: 'trials', label: 'Trials', kind: 'sum', num: 'trials', format: 'int', betterWhen: 'higher', maturityLagDays: 0, description: 'Free trials started' },
  { id: 'trial_conversions', label: 'Trial conversions', kind: 'sum', num: 'trial_conversions', format: 'int', betterWhen: 'higher', maturityLagDays: 4, description: 'Trials that became paid' },
  { id: 'subscriptions', label: 'Subscriptions', kind: 'sum', num: 'subscriptions', format: 'int', betterWhen: 'higher', maturityLagDays: 3, description: 'New paying users (trial conversions + direct subscriptions)' },
  { id: 'd7_revenue', label: 'D7 revenue', kind: 'sum', num: 'd7_revenue_usd', format: 'usd', betterWhen: 'higher', maturityLagDays: 7, description: "Revenue from a day's installs in their first 7 days" },
  { id: 'cpi', label: 'CPI', kind: 'ratio', num: 'spend_usd', den: 'installs', format: 'usd', betterWhen: 'lower', maturityLagDays: 0, description: 'Spend ÷ installs' },
  { id: 'cac', label: 'CAC', kind: 'ratio', num: 'spend_usd', den: 'subscriptions', format: 'usd', betterWhen: 'lower', maturityLagDays: 3, description: 'Spend ÷ subscriptions' },
  { id: 'cost_per_trial', label: 'Cost per trial', kind: 'ratio', num: 'spend_usd', den: 'trials', format: 'usd', betterWhen: 'lower', maturityLagDays: 0, description: 'Spend ÷ trials (available immediately; the fair proxy for CAC on recent days)' },
  { id: 'trial_to_sub', label: 'Trial → sub', kind: 'ratio', num: 'trial_conversions', den: 'trials', format: 'pct', betterWhen: 'higher', maturityLagDays: 4, description: 'Trial conversions ÷ trials' },
  { id: 'install_to_trial', label: 'Install → trial', kind: 'ratio', num: 'trials', den: 'installs', format: 'pct', betterWhen: 'higher', maturityLagDays: 0, description: 'Trials ÷ installs' },
  { id: 'd7_roas', label: 'D7 ROAS', kind: 'ratio', num: 'd7_revenue_usd', den: 'spend_usd', format: 'pct', betterWhen: 'higher', maturityLagDays: 7, description: 'D7 revenue ÷ spend' },
  { id: 'ctr', label: 'CTR', kind: 'ratio', num: 'clicks', den: 'impressions', format: 'pct', betterWhen: 'higher', maturityLagDays: 0, description: 'Clicks ÷ impressions' },
  { id: 'cpm', label: 'CPM', kind: 'ratio', num: 'spend_usd', den: 'impressions', scale: 1000, format: 'usd', betterWhen: 'lower', maturityLagDays: 0, description: 'Spend per 1,000 impressions' },
] as const satisfies readonly MetricDef[];

export type MetricId = (typeof defs)[number]['id'];
export const METRIC_IDS = defs.map((d) => d.id) as [MetricId, ...MetricId[]];
export const METRICS: Record<MetricId, MetricDef> = Object.fromEntries(defs.map((d) => [d.id, d])) as Record<
  MetricId,
  MetricDef
>;

export function metric(id: MetricId): MetricDef {
  return METRICS[id];
}

export type Sums = Partial<Record<Column, number>>;

/**
 * Compute a metric from column sums. Ratios with a zero denominator return null
 * (never Infinity/NaN), so callers can say "no installs" instead of printing garbage.
 * Percentages are returned as percent values (38.9, not 0.389) because that is how
 * every answer shows them.
 */
export function computeMetric(id: MetricId, sums: Sums): number | null {
  const def = METRICS[id];
  const num = sums[def.num] ?? 0;
  if (def.kind === 'sum') return num;
  const den = sums[def.den!] ?? 0;
  if (den === 0) return null;
  const v = (num / den) * (def.scale ?? 1);
  return def.format === 'pct' ? v * 100 : v;
}

/** Round for output: USD to cents, percentages to 0.1, counts to integers. */
export function roundMetric(id: MetricId, v: number | null): number | null {
  if (v === null || !Number.isFinite(v)) return null;
  const f = METRICS[id].format;
  if (f === 'usd') return Math.round(v * 100) / 100;
  if (f === 'pct') return Math.round(v * 10) / 10;
  return Math.round(v);
}

export function formatMetric(id: MetricId, v: number | null): string {
  if (v === null) return '—';
  const f = METRICS[id].format;
  if (f === 'usd') return `$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (f === 'pct') return `${v.toFixed(1)}%`;
  return Math.round(v).toLocaleString('en-US');
}

/** The columns needed to compute a set of metrics. */
export function columnsFor(ids: readonly MetricId[]): Column[] {
  const set = new Set<Column>();
  for (const id of ids) {
    const d = METRICS[id];
    set.add(d.num);
    if (d.den) set.add(d.den);
  }
  return [...set];
}
