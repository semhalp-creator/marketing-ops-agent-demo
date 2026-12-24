/**
 * New Creative Scorecard: "is this new ad a winner, a loser, or too early to tell?"
 *
 * For each recently launched ad, compare it with its siblings (other ads in the same ad set over the
 * same days) on subscriptions per dollar, using nowcasted subscriptions so recent days count, and a
 * Bayesian check so a handful of subscriptions is not mistaken for signal.
 */
import { z } from 'zod';
import { addDays, daysBetween, fmtDay, fmtRange, lastDataDay, maxDate } from '../domain/dates.ts';
import { allAds, CHANNEL_LABEL, resolveEntity, type AdRow } from '../domain/entities.ts';
import { computeMetric, roundMetric, type Sums } from '../domain/metrics.ts';
import { sumsBy } from './query.ts';

export const ScorecardInputSchema = z.object({
  ad: z.string().optional().describe('Score one specific ad by name (any launch date)'),
  adset: z.string().optional(),
  channel: z.string().optional(),
  country: z.string().optional(),
  concept: z.string().optional(),
  launchedWithinDays: z.number().int().min(1).max(42).optional().describe('Ads whose first delivery day is within this many days (default 21)'),
  includeIncumbents: z.boolean().optional().describe('Also flag older ads that are clearly worse than their siblings over the last 14 days'),
});
export type ScorecardInput = z.infer<typeof ScorecardInputSchema>;

// ---------- tunables (documented in README) ----------
const DELIVERY_GATE = 0.15; // ad's daily spend vs average sibling ad
const MIN_SUBS = 30; // projected subs before any verdict
const PRIOR_SUBS = 20; // prior strength, centered on sibling rate
const DRAWS = 5000;
const WIN_P = 0.9;
const LOSE_P = 0.1;

// ---------- seeded sampling ----------

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function normal(rand: () => number): number {
  const u = Math.max(rand(), 1e-12);
  const v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/** Marsaglia–Tsang Gamma(shape, rate) sampler. */
function gamma(shape: number, rate: number, rand: () => number): number {
  if (shape < 1) return gamma(shape + 1, rate, rand) * Math.pow(rand(), 1 / shape);
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    let x: number;
    let v: number;
    do {
      x = normal(rand);
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const u = rand();
    if (u < 1 - 0.0331 * x ** 4 || Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return (d * v) / rate;
  }
}

/** P(new ad's subs-per-$ > siblings'), with the new ad shrunk toward the sibling rate. */
export function probBeats(newSubs: number, newSpend: number, sibSubs: number, sibSpend: number, seed = 42): number {
  if (sibSpend <= 0 || newSpend <= 0) return 0.5;
  const lamSib = Math.max(sibSubs, 0.5) / sibSpend;
  const rand = mulberry32(seed);
  let wins = 0;
  for (let i = 0; i < DRAWS; i++) {
    const a = gamma(PRIOR_SUBS + newSubs, PRIOR_SUBS / lamSib + newSpend, rand);
    const b = gamma(sibSubs + 1, sibSpend, rand);
    if (a > b) wins++;
  }
  return wins / DRAWS;
}

/** Inverse standard normal CDF (Acklam's approximation, good to ~1e-9). */
function probit(p: number): number {
  const q = Math.min(Math.max(p, 1e-9), 1 - 1e-9);
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const lo = 0.02425;
  if (q < lo) {
    const t = Math.sqrt(-2 * Math.log(q));
    return (((((c[0]! * t + c[1]!) * t + c[2]!) * t + c[3]!) * t + c[4]!) * t + c[5]!) / ((((d[0]! * t + d[1]!) * t + d[2]!) * t + d[3]!) * t + 1);
  }
  if (q > 1 - lo) return -probit(1 - q);
  const t = q - 0.5;
  const r = t * t;
  return ((((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r + a[5]!) * t) / (((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1);
}

/** Probabilities are never exactly 0 or 100%: show ">99%" / "<1%". */
const fmtP = (p: number) => (p >= 0.995 ? '>99%' : p <= 0.005 ? '<1%' : `${Math.round(p * 100)}%`);

const pctDiff = (a: number | null, b: number | null) => (a === null || b === null || b === 0 ? null : Math.round(((a - b) / b) * 1000) / 10);

function addSums(list: Sums[]): Sums {
  const out: Sums = {};
  for (const s of list) for (const [k, v] of Object.entries(s)) out[k as keyof Sums] = (out[k as keyof Sums] ?? 0) + (v ?? 0);
  return out;
}

export type Verdict = 'winner' | 'underperformer' | 'keep_testing' | 'too_early' | 'not_delivering';

const ACTION: Record<Verdict, string> = {
  winner: 'Scale gradually (about +20% budget per step) and watch CAC.',
  underperformer: 'Cut it or replace it with a new variant.',
  keep_testing: 'Keep it running; no clear difference yet.',
  too_early: 'Wait for more data before judging.',
  not_delivering: 'Check setup / bid: this is a distribution problem, not a performance one.',
};

/** How the same concept did against its ad set elsewhere (mature data, whole history). */
function conceptHistory(ad: AdRow): string | null {
  const others = allAds().filter((a) => a.concept === ad.concept && a.ad_id !== ad.ad_id && a.first_day);
  if (!others.length) return null;
  const end = addDays(lastDataDay(), -3);
  let beats = 0;
  let n = 0;
  for (const o of others) {
    const win = { from: o.first_day!, to: end };
    if (win.from > win.to) continue;
    const rows = sumsBy(['ad'], { adset: o.adset_id }, win);
    const mine = rows.find((r) => r.dims.ad_id === o.ad_id)?.sums;
    const rest = addSums(rows.filter((r) => r.dims.ad_id !== o.ad_id).map((r) => r.sums));
    const a = mine ? computeMetric('cac', mine) : null;
    const b = computeMetric('cac', rest);
    if (a === null || b === null) continue;
    n++;
    if (a < b) beats++;
  }
  return n ? `${ad.concept} beat its ad set's CAC in ${beats} of ${n} other placements.` : null;
}

function scoreAd(ad: AdRow, end: string, from?: string) {
  const start = maxDate(from ?? ad.first_day!, ad.first_day!);
  const win = { from: start, to: end };
  const days = daysBetween(start, end) + 1;
  const rows = sumsBy(['ad'], { adset: ad.adset_id }, win, true);
  const mine = rows.find((r) => r.dims.ad_id === ad.ad_id);
  const sibRows = rows.filter((r) => r.dims.ad_id !== ad.ad_id && (r.sums.spend_usd ?? 0) > 0);
  const s = mine?.sums ?? {};
  const sib = addSums(sibRows.map((r) => r.sums));
  const spend = s.spend_usd ?? 0;
  const subs = s.subscriptions ?? 0;
  const sibSpend = sib.spend_usd ?? 0;
  const sibSubs = sib.subscriptions ?? 0;
  const dailySpend = spend / days;
  const sibDaily = sibRows.length ? sibSpend / sibRows.length / days : 0;

  const cac = computeMetric('cac', s);
  const sibCac = computeMetric('cac', sib);
  const base = {
    ad: ad.ad,
    adset: ad.adset,
    channel: CHANNEL_LABEL[ad.channel] ?? ad.channel,
    country: ad.country,
    first_day: ad.first_day,
    window: fmtRange({ from: start, to: end }),
    days,
    spend: roundMetric('spend', spend),
    avg_daily_spend: roundMetric('spend', dailySpend),
    sibling_avg_daily_spend: roundMetric('spend', sibDaily),
    daily_spend_vs_siblings_pct: pctDiff(dailySpend, sibDaily),
    subscriptions_projected: Math.round(subs),
    subscriptions_reported: Math.round(subs - (mine?.nowcastDelta ?? 0)),
    cac_projected: roundMetric('cac', cac),
    sibling_cac_projected: roundMetric('cac', sibCac),
    cac_vs_siblings_pct: pctDiff(cac, sibCac),
    siblings: sibRows.length,
    installs: s.installs ?? 0,
    trials: s.trials ?? 0,
    // Available on day 0, so they say something even before subscriptions arrive.
    leading_indicators: Object.fromEntries(
      (['ctr', 'cpi', 'cost_per_trial', 'install_to_trial'] as const).map((m) => {
        const a = computeMetric(m, s);
        const b = computeMetric(m, sib);
        // CTR is ~1%, so one decimal would show "1.0% vs 1.0%" for a real difference: use two.
        const r = (v: number | null) => (m === 'ctr' && v !== null ? Math.round(v * 100) / 100 : roundMetric(m, v));
        return [m, { ad: r(a), siblings: r(b), diff_pct: pctDiff(a, b) }];
      }),
    ),
  };

  let verdict: Verdict;
  let reason: string;
  let p: number | null = null;
  if (!sibRows.length) {
    verdict = 'keep_testing';
    reason = 'No sibling ads in this ad set to compare against.';
  } else if (dailySpend < DELIVERY_GATE * sibDaily) {
    verdict = 'not_delivering';
    reason = `Spends $${dailySpend.toFixed(0)}/day vs $${sibDaily.toFixed(0)}/day for an average sibling: the platform is barely serving it.`;
  } else if (subs < MIN_SUBS) {
    verdict = 'too_early';
    const perDay = subs / days;
    const more = perDay > 0 ? Math.ceil((MIN_SUBS - subs) / perDay) : null;
    reason = `Only ~${Math.round(subs)} subscriptions so far (projected); need ${MIN_SUBS}${more ? `, about ${more} more days at the current pace` : ''}.`;
  } else {
    p = probBeats(subs, spend, sibSubs, sibSpend);
    if (p >= WIN_P) {
      verdict = 'winner';
      reason = `CAC $${cac?.toFixed(2)} vs $${sibCac?.toFixed(2)} for siblings; ${fmtP(p)} probability it is genuinely cheaper.`;
    } else if (p <= LOSE_P) {
      verdict = 'underperformer';
      reason = `CAC $${cac?.toFixed(2)} vs $${sibCac?.toFixed(2)} for siblings; ${fmtP(1 - p)} probability it is genuinely more expensive.`;
    } else {
      verdict = 'keep_testing';
      const z = Math.abs(probit(p));
      const needed = z < 0.15 ? null : Math.ceil(days * (probit(WIN_P) / z) ** 2 - days);
      reason =
        `CAC $${cac?.toFixed(2)} vs $${sibCac?.toFixed(2)} for siblings, but the gap is within noise (${fmtP(p)} chance it is cheaper). ` +
        (needed === null || needed > 45 ? 'The gap is too small to confirm any time soon: treat it as roughly at par.' : `If the gap holds, about ${needed} more days to be sure.`);
    }
  }
  return { ...base, p_beats_siblings: p === null ? null : Math.round(p * 1000) / 1000, verdict, action: ACTION[verdict], reason, concept_history: conceptHistory(ad) };
}

export function creativeScorecard(raw: ScorecardInput = {}) {
  const input = ScorecardInputSchema.parse(raw);
  const end = lastDataDay();
  const within = input.launchedWithinDays ?? 21;
  const cutoff = addDays(end, -(within - 1));

  const match = (a: AdRow) =>
    (!input.adset || resolveEntity('adset', input.adset).includes(a.adset_id)) &&
    (!input.channel || resolveEntity('channel', input.channel).includes(a.channel)) &&
    (!input.country || resolveEntity('country', input.country).includes(a.country)) &&
    (!input.concept || resolveEntity('concept', input.concept).includes(a.concept)) &&
    (!input.ad || resolveEntity('ad', input.ad).includes(a.ad_id));

  const live = allAds().filter((a) => a.first_day && a.last_day === end && match(a));
  const candidates = input.ad ? allAds().filter((a) => a.first_day && match(a)) : live.filter((a) => a.first_day! >= cutoff);
  const scored = candidates.map((a) => scoreAd(a, a.last_day!));

  let incumbents: ReturnType<typeof scoreAd>[] = [];
  if (input.includeIncumbents) {
    const from = addDays(end, -13);
    incumbents = live
      .filter((a) => a.first_day! < cutoff)
      .map((a) => scoreAd(a, end, from))
      .filter((r) => r.verdict === 'underperformer')
      .sort((x, y) => (y.spend ?? 0) - (x.spend ?? 0));
  }

  const order: Verdict[] = ['winner', 'underperformer', 'not_delivering', 'keep_testing', 'too_early'];
  scored.sort((x, y) => order.indexOf(x.verdict) - order.indexOf(y.verdict));

  return {
    as_of: end,
    new_ads_definition: input.ad ? 'specific ad' : `first delivery on or after ${fmtDay(cutoff)} and still live`,
    method:
      'Each ad vs the other ads in its ad set over the same days. Subscriptions include a nowcast for days whose trials have not ended. ' +
      `Verdict needs ≥${MIN_SUBS} projected subscriptions and ≥${WIN_P * 100}% probability (Bayesian, prior = sibling rate worth ${PRIOR_SUBS} subs).`,
    new_ads: scored,
    incumbents: input.includeIncumbents
      ? { window: `last 14 days (${fmtRange({ from: addDays(end, -13), to: end })})`, description: 'Older live ads that are clearly more expensive than their siblings, by spend.', flagged: incumbents }
      : undefined,
    notes: scored.length ? [] : ['No ads match these filters and launch window.'],
  };
}
