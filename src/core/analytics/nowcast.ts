/**
 * Nowcast: project the final trial conversions (and therefore subscriptions) for install days whose
 * trials have not ended yet.
 *
 * For each (ad set, day): projected conversions = max(reported, trials × p), where p is the ad set's
 * trial→sub rate over its last 14 mature days, shrunk toward its channel × country rate.
 * Direct (no-trial) subscriptions arrive on day 0, so they are taken as reported.
 */
import { queryAll } from '../db.ts';
import { addDays, type DateRange } from '../domain/dates.ts';
import { completeThrough } from '../domain/maturity.ts';

/** Pseudo-count of trials pulling an ad set's rate toward its market rate. */
const SHRINK_TRIALS = 200;
/** Trailing window (days) used to estimate the trial→sub rate. */
const RATE_WINDOW_DAYS = 14;
/** z for an 80% band. */
export const Z80 = 1.2816;

export interface Rate {
  p: number;
  variance: number;
  trials: number;
}

/** First install day that still needs projecting (trial conversions are complete before it). */
export function nowcastStart(): string {
  return addDays(completeThrough(4), 1);
}

/**
 * Trial→sub rates per ad set, estimated from days strictly before `asOf` minus the 4-day lag, so a
 * backtest can ask "what would we have predicted on day d" without peeking at later data.
 */
export function adsetRates(asOfComplete: string = completeThrough(4)): Map<string, Rate> {
  const from = addDays(asOfComplete, -(RATE_WINDOW_DAYS - 1));
  const rows = queryAll<{ adset_id: string; market: string; trials: number; conv: number }>(
    `SELECT s.adset_id, c.channel || '|' || c.country AS market,
            SUM(d.trials) AS trials, SUM(d.trial_conversions) AS conv
     FROM ads_daily d JOIN ads a ON a.ad_id = d.ad_id JOIN ad_sets s ON s.adset_id = a.adset_id
     JOIN campaigns c ON c.campaign_id = s.campaign_id
     WHERE d.date BETWEEN ? AND ?
     GROUP BY s.adset_id`,
    [from, asOfComplete],
  );
  const market = new Map<string, { trials: number; conv: number }>();
  for (const r of rows) {
    const m = market.get(r.market) ?? { trials: 0, conv: 0 };
    m.trials += r.trials;
    m.conv += r.conv;
    market.set(r.market, m);
  }
  const out = new Map<string, Rate>();
  for (const r of rows) {
    const m = market.get(r.market)!;
    const prior = m.trials > 0 ? m.conv / m.trials : 0.4;
    // Beta posterior: Beta(conv + k·prior, trials − conv + k·(1 − prior))
    const a = r.conv + SHRINK_TRIALS * prior;
    const b = r.trials - r.conv + SHRINK_TRIALS * (1 - prior);
    const p = a / (a + b);
    const variance = (a * b) / ((a + b) ** 2 * (a + b + 1));
    out.set(r.adset_id, { p, variance, trials: r.trials });
  }
  return out;
}

export interface NowcastCell {
  adset_id: string;
  trials: number;
  trial_conversions: number;
}

export interface NowcastAdjustment {
  /** Projected minus reported trial conversions (≥ 0). Add to both conversions and subscriptions. */
  delta: number;
  /** Variance of the projected conversions. */
  variance: number;
}

/**
 * Project a set of (ad set, day) cells belonging to one output group.
 * Binomial noise is independent per cell; rate uncertainty is shared within an ad set.
 */
export function projectCells(cells: NowcastCell[], rates: Map<string, Rate>): NowcastAdjustment {
  let delta = 0;
  let binomVar = 0;
  const trialsByAdset = new Map<string, number>();
  for (const c of cells) {
    const r = rates.get(c.adset_id);
    if (!r || c.trials === 0) continue;
    const expected = c.trials * r.p;
    if (expected > c.trial_conversions) {
      delta += expected - c.trial_conversions;
      // Only the not-yet-arrived part is uncertain; scale variance by the missing share.
      const missing = 1 - c.trial_conversions / expected;
      binomVar += c.trials * r.p * (1 - r.p) * missing;
      trialsByAdset.set(c.adset_id, (trialsByAdset.get(c.adset_id) ?? 0) + c.trials * missing);
    }
  }
  let rateVar = 0;
  for (const [adset, t] of trialsByAdset) rateVar += t * t * rates.get(adset)!.variance;
  return { delta, variance: binomVar + rateVar };
}

/** Whether a window overlaps the days that need projecting. */
export function needsNowcast(r: DateRange): boolean {
  return r.to >= nowcastStart();
}
