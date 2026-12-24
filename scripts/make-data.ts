/**
 * Synthetic warehouse generator: npm run data
 *
 * Simulates six weeks of ad delivery for a fictional language-learning app and writes data/demo.db.
 * Nothing here comes from a real company. The generator is seeded, so every run gives the same data
 * and the tests can rely on it.
 *
 * Two properties are built in on purpose, because real ad data has them and naive answers trip on them:
 *  1. Late outcomes. Trials last 3 days and are booked on the install day, so recent days look bad.
 *  2. Mix. TikTok spends most of its budget in the cheapest country, so its blended CAC flatters it.
 */
import { mkdirSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const START = '2026-09-01';
const LAST_DAY = '2026-10-14';
const OUT = resolve(dirname(fileURLToPath(import.meta.url)), '..', process.argv[2] ?? 'data/demo.db');

// ---------- seeded randomness ----------
let state = 20261015;
function rand(): number {
  state = (state + 0x6d2b79f5) >>> 0;
  let t = state;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const normal = () => Math.sqrt(-2 * Math.log(Math.max(rand(), 1e-12))) * Math.cos(2 * Math.PI * rand());
const jitter = (sd: number) => Math.exp(sd * normal() - (sd * sd) / 2);
function binomial(n: number, p: number): number {
  if (n > 400) return Math.min(n, Math.max(0, Math.round(n * p + Math.sqrt(n * p * (1 - p)) * normal())));
  let k = 0;
  for (let i = 0; i < n; i++) if (rand() < p) k++;
  return k;
}

const addDays = (s: string, n: number) => new Date(Date.parse(`${s}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);

// ---------- the fictional account ----------
interface Market { cpi: number; ctr: number; clickToInstall: number; installToTrial: number; trialToSub: number; direct: number; revenue: number }
const MARKETS: Record<string, Market> = {
  'meta|US': { cpi: 3.3, ctr: 0.013, clickToInstall: 0.27, installToTrial: 0.14, trialToSub: 0.43, direct: 0.012, revenue: 38 },
  'meta|CA': { cpi: 2.7, ctr: 0.0125, clickToInstall: 0.27, installToTrial: 0.135, trialToSub: 0.42, direct: 0.012, revenue: 34 },
  'meta|FR': { cpi: 2.4, ctr: 0.012, clickToInstall: 0.25, installToTrial: 0.125, trialToSub: 0.41, direct: 0.011, revenue: 31 },
  'meta|MX': { cpi: 0.92, ctr: 0.015, clickToInstall: 0.26, installToTrial: 0.12, trialToSub: 0.4, direct: 0.01, revenue: 13.5 },
  'tiktok|US': { cpi: 3.5, ctr: 0.0105, clickToInstall: 0.24, installToTrial: 0.13, trialToSub: 0.41, direct: 0.01, revenue: 35 },
  'tiktok|FR': { cpi: 2.6, ctr: 0.01, clickToInstall: 0.23, installToTrial: 0.115, trialToSub: 0.4, direct: 0.01, revenue: 29 },
  'tiktok|MX': { cpi: 0.98, ctr: 0.0095, clickToInstall: 0.24, installToTrial: 0.115, trialToSub: 0.39, direct: 0.009, revenue: 11.5 },
};

/** quality = subscriptions per dollar relative to the market average; share = relative delivery inside the ad set. */
interface Ad { name: string; type?: 'video' | 'image'; from?: string; pausedOn?: string; quality?: number; share?: number }
interface AdSet { channel: string; country: string; name: string; audience: string; budget: number; ads: Ad[] }
const ACCOUNT: AdSet[] = [
  { channel: 'meta', country: 'US', name: 'US_Prospect_A', audience: 'us_broad_18_44', budget: 900, ads: [
    { name: 'App_Demo_v1' }, { name: 'Menu_Order_v1', type: 'image', pausedOn: '2026-09-22' }, { name: 'Street_Interview_v1', from: '2026-09-28' }] },
  { channel: 'meta', country: 'US', name: 'US_Prospect_B', audience: 'us_broad_25_54', budget: 1150, ads: [
    { name: 'Grandma_Call_v3', quality: 1.0 }, { name: 'Airport_Fail_v1', quality: 1.55 }, { name: 'Flashcard_Race_v2', type: 'image', from: '2026-10-04', quality: 0.95, share: 0.6 }] },
  { channel: 'meta', country: 'US', name: 'US_Lookalike', audience: 'us_lal_subscribers', budget: 850, ads: [
    { name: 'App_Demo_v2' }, { name: 'Accent_Swap_v1', quality: 1.05 }, { name: 'Streak_Story_v2', type: 'image', quality: 0.9 }] },
  { channel: 'meta', country: 'CA', name: 'CA_Prospect_A', audience: 'ca_broad', budget: 520, ads: [
    { name: 'App_Demo_v1' }, { name: 'Airport_Fail_v2', quality: 1.15 }, { name: 'Teacher_POV_v1', pausedOn: '2026-10-02' }] },
  { channel: 'meta', country: 'FR', name: 'FR_Prospect_A', audience: 'fr_broad', budget: 580, ads: [
    { name: 'Menu_Order_v3' }, { name: 'Grandma_Call_v1', quality: 1.05 }, { name: 'Teacher_POV_v2', from: '2026-09-25' }] },
  { channel: 'meta', country: 'FR', name: 'FR_Travelers', audience: 'fr_interest_travel', budget: 310, ads: [
    { name: 'Airport_Fail_v2', quality: 1.1 }, { name: 'Accent_Swap_v2' }] },
  { channel: 'meta', country: 'MX', name: 'MX_Prospect_A', audience: 'mx_broad', budget: 480, ads: [
    { name: 'App_Demo_v3' }, { name: 'Quiz_Hook_v1' }, { name: 'Streak_Story_v1', from: '2026-09-24', quality: 1.02 }] },
  { channel: 'tiktok', country: 'MX', name: 'MX_TT_Prospect_A', audience: 'tt_mx_broad', budget: 1250, ads: [
    { name: 'Duet_Challenge_v1', quality: 1.05 }, { name: 'Quiz_Hook_v4', quality: 0.55, share: 0.8 }, { name: 'Street_Interview_v2', quality: 1.1 }] },
  { channel: 'tiktok', country: 'MX', name: 'MX_TT_Prospect_B', audience: 'tt_mx_broad_18_24', budget: 980, ads: [
    { name: 'Grandma_Call_v2' }, { name: 'Accent_Swap_v3', quality: 0.95 }, { name: 'Airport_Fail_v3', from: '2026-10-04', quality: 1.45 }] },
  { channel: 'tiktok', country: 'MX', name: 'MX_TT_Students', audience: 'tt_mx_students', budget: 560, ads: [
    { name: 'Teacher_POV_v3' }, { name: 'Flashcard_Race_v1', from: '2026-09-27', quality: 0.68 }] },
  { channel: 'tiktok', country: 'US', name: 'US_TT_Prospect_A', audience: 'tt_us_broad', budget: 640, ads: [
    { name: 'Duet_Challenge_v2', quality: 0.9 }, { name: 'Menu_Order_v2', type: 'image', quality: 1.5 }, { name: 'Podcast_Clip_v2', from: '2026-10-09', share: 0.03 }] },
  { channel: 'tiktok', country: 'FR', name: 'FR_TT_Prospect_A', audience: 'tt_fr_broad', budget: 390, ads: [
    { name: 'Street_Interview_v3' }, { name: 'Quiz_Hook_v2', quality: 0.95 }] },
];

// ---------- write ----------
mkdirSync(dirname(OUT), { recursive: true });
rmSync(OUT, { force: true });
const db = new DatabaseSync(OUT);
db.exec(`
  CREATE TABLE campaigns (campaign_id TEXT PRIMARY KEY, channel TEXT, name TEXT, country TEXT, objective TEXT, status TEXT, created_at TEXT);
  CREATE TABLE ad_sets (adset_id TEXT PRIMARY KEY, campaign_id TEXT, name TEXT, audience_id TEXT, status TEXT, daily_budget_usd REAL, created_at TEXT);
  CREATE TABLE ads (ad_id TEXT PRIMARY KEY, adset_id TEXT, name TEXT, creative_type TEXT, status TEXT, created_at TEXT);
  CREATE TABLE ads_daily (date TEXT, ad_id TEXT, impressions INTEGER, clicks INTEGER, installs INTEGER, trials INTEGER,
    trial_conversions INTEGER, subscriptions INTEGER, spend_usd REAL, d7_revenue_usd REAL);
  BEGIN`);
const insCampaign = db.prepare('INSERT INTO campaigns VALUES (?,?,?,?,?,?,?)');
const insAdSet = db.prepare('INSERT INTO ad_sets VALUES (?,?,?,?,?,?,?)');
const insAd = db.prepare('INSERT INTO ads VALUES (?,?,?,?,?,?)');
const insDay = db.prepare('INSERT INTO ads_daily VALUES (?,?,?,?,?,?,?,?,?,?)');

const campaigns = new Map<string, string>();
let adNo = 0;
ACCOUNT.forEach((set, i) => {
  const key = `${set.channel}|${set.country}`;
  if (!campaigns.has(key)) {
    const id = `cmp_${campaigns.size + 1}`;
    campaigns.set(key, id);
    insCampaign.run(id, set.channel, `DEMO_${set.channel === 'meta' ? 'META' : 'TT'}_${set.country}`, set.country, 'app_subscriptions', 'active', '2026-08-01T09:00:00Z');
  }
  const setId = `set_${i + 1}`;
  insAdSet.run(setId, campaigns.get(key)!, set.name, set.audience, 'active', set.budget, '2026-08-10T09:00:00Z');
  const m = MARKETS[key]!;
  const ads = set.ads.map((ad) => {
    const id = `ad_${++adNo}`;
    insAd.run(id, setId, ad.name, ad.type ?? 'video', ad.pausedOn ? 'paused' : 'active', `${ad.from ?? '2026-08-15'}T08:00:00Z`);
    return { ...ad, id };
  });

  for (let date = START; date <= LAST_DAY; date = addDays(date, 1)) {
    const live = ads.filter((a) => (!a.from || date >= a.from) && (!a.pausedOn || date < a.pausedOn));
    const weights = live.map((a) => (a.share ?? 1) * jitter(0.12));
    const total = weights.reduce((x, y) => x + y, 0);
    const daySpend = set.budget * jitter(0.05);
    const age = daysBetween(date, LAST_DAY); // days of outcomes we have seen so far

    live.forEach((ad, k) => {
      const spend = Math.round(((daySpend * weights[k]!) / total) * 100) / 100;
      const installs = Math.round(spend / ((m.cpi / (ad.quality ?? 1)) * jitter(0.06)));
      const clicks = Math.round(installs / (m.clickToInstall * jitter(0.05)));
      const impressions = Math.round(clicks / (m.ctr * Math.sqrt(ad.quality ?? 1) * jitter(0.05)));
      const trials = binomial(installs, m.installToTrial);

      // 85% of trials start on the install day, the rest a day later; each ends 3 days after it starts.
      let conversions = 0;
      for (let t = 0; t < trials; t++) {
        const endsAfter = (rand() < 0.85 ? 0 : 1) + 3;
        if (rand() < m.trialToSub && endsAfter <= age) conversions++;
      }
      const subs = conversions + binomial(installs, m.direct);
      const revenue = Math.round(subs * m.revenue * jitter(0.08) * Math.min(1, 0.85 + 0.15 * Math.min(age, 7) / 7) * 100) / 100;
      insDay.run(date, ad.id, impressions, clicks, installs, trials, conversions, subs, spend, revenue);
    });
  }
});
db.exec('COMMIT');
db.close();
console.log(`Wrote ${OUT}: ${campaigns.size} campaigns, ${ACCOUNT.length} ad sets, ${adNo} ads, ${START} to ${LAST_DAY}.`);
