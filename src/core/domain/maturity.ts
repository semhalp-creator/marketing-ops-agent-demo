/**
 * Data maturity: trials, conversions, subscriptions and D7 revenue are booked on the install day,
 * so the most recent days are incomplete. This module decides, per metric, which days are safe to use.
 */
import { addDays, fmtDay, fmtRange, lastDataDay, type DateRange } from './dates.ts';
import { METRICS, type MaturityLag, type MetricId } from './metrics.ts';

export type MaturityMode = 'trim' | 'include' | 'nowcast';

/** Last day whose data is complete for a given lag. */
export function completeThrough(lag: MaturityLag): string {
  return addDays(lastDataDay(), -lag);
}

const REASON: Record<Exclude<MaturityLag, 0>, string> = {
  3: 'subscriptions from those installs are still arriving (3-day trial)',
  4: 'trials from those installs have not all reached the end of the 3-day trial yet',
  7: 'D7 revenue needs 7 full days after install',
};

/**
 * The lag a metric is evaluated at inside a query. Sum metrics that are inputs of a requested ratio
 * are aligned to that ratio's window, so a row stays internally consistent
 * (spend ÷ subscriptions shown in the same row equals the CAC shown next to them).
 */
export function effectiveLags(ids: readonly MetricId[], keepOwnWindow?: MetricId): Record<string, MaturityLag> {
  const out: Record<string, MaturityLag> = {};
  for (const id of ids) out[id] = METRICS[id].maturityLagDays;
  for (const id of ids) {
    const d = METRICS[id];
    // The metric the question ranks by keeps its own window ("top ads by spend this month" = all of Oct).
    if (d.kind !== 'sum' || id === keepOwnWindow) continue;
    for (const other of ids) {
      const o = METRICS[other];
      if (o.kind === 'ratio' && (o.num === d.num || o.den === d.num)) {
        out[id] = Math.max(out[id]!, o.maturityLagDays) as MaturityLag;
      }
    }
  }
  return out;
}

export interface MetricWindow extends DateRange {
  lag: MaturityLag;
  /** True when the whole requested range is immature and raw (incomplete) values are returned. */
  immature: boolean;
  /** True when the window still contains immature days (include / nowcast modes). */
  containsImmatureDays: boolean;
}

export interface MaturityResult {
  windows: Record<string, MetricWindow>;
  /** Informational: what was trimmed and why. The answer should mention these. */
  notes: string[];
  /** Must be reflected in the answer: values that are not final. */
  warnings: Warning[];
}

export interface Warning {
  code: 'immature' | 'partial_period' | 'mix' | 'no_data';
  message: string;
  /** The answer must contain at least one of these (case-insensitive) to count as mentioning it. */
  keywords: string[];
}

export const IMMATURE_KEYWORDS = [
  'immature',
  'still arriving',
  'still coming',
  'not arrived',
  "haven't arrived",
  'have not arrived',
  'not yet',
  'yet to',
  'incomplete',
  'fill in',
  'filling in',
  'timing',
  'too recent',
  '3-day',
  'coming in',
  'trials last',
  'projected',
  'nowcast',
  'not final',
];

export function applyMaturity(
  range: DateRange,
  ids: readonly MetricId[],
  mode: MaturityMode = 'trim',
  keepOwnWindow?: MetricId,
): MaturityResult {
  const lags = effectiveLags(ids, keepOwnWindow);
  const windows: Record<string, MetricWindow> = {};
  const notes: string[] = [];
  const warnings: Warning[] = [];

  // Group metrics by lag so notes read "CAC and subscriptions exclude …" once.
  const byLag = new Map<MaturityLag, MetricId[]>();
  for (const id of ids) {
    const lag = lags[id]!;
    byLag.set(lag, [...(byLag.get(lag) ?? []), id]);
  }

  for (const [lag, group] of byLag) {
    const complete = completeThrough(lag);
    const hasImmature = lag > 0 && range.to > complete;
    const labels = group.map((id) => METRICS[id].label).join(', ');

    if (!hasImmature) {
      for (const id of group) windows[id] = { ...range, lag, immature: false, containsImmatureDays: false };
      continue;
    }
    const reason = REASON[lag as Exclude<MaturityLag, 0>];
    const immatureSpan = fmtRange({ from: addDays(complete, 1) > range.from ? addDays(complete, 1) : range.from, to: range.to });

    if (mode === 'trim' && complete >= range.from) {
      for (const id of group) windows[id] = { from: range.from, to: complete, lag, immature: false, containsImmatureDays: false };
      notes.push(`${labels}: used ${fmtRange({ from: range.from, to: complete })}, excluded ${immatureSpan} because ${reason}.`);
      continue;
    }

    // Either the caller asked for raw/nowcast values, or the whole range is immature.
    const whole = complete < range.from;
    for (const id of group) windows[id] = { ...range, lag, immature: whole, containsImmatureDays: true };
    if (mode === 'nowcast') {
      notes.push(`${labels} for ${immatureSpan} include projected values because ${reason}.`);
    } else {
      warnings.push({
        code: 'immature',
        message:
          `${labels} for ${immatureSpan}: ${whole ? 'values are' : 'the window includes days that are'} NOT FINAL because ${reason}. ` +
          `Values read worse than they will end up. Complete data runs through ${fmtDay(complete)}. ` +
          'For a fair read on recent days use an immature-safe proxy (cost_per_trial, cpi, install_to_trial) or maturity="nowcast".',
        keywords: IMMATURE_KEYWORDS,
      });
    }
  }

  return { windows, notes, warnings };
}

/** Metrics whose values are available on day 0, usable as proxies for immature ones. */
export const IMMATURE_SAFE_PROXY: Partial<Record<MetricId, MetricId>> = {
  cac: 'cost_per_trial',
  subscriptions: 'trials',
  trial_to_sub: 'install_to_trial',
  trial_conversions: 'trials',
};
