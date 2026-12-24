/**
 * Account structure (campaign → ad set → ad), creative concepts and name resolution.
 * Users type "France", "us_prospect_b" or "Airport Fail"; this module maps that to warehouse values
 * and fails loudly (with suggestions) instead of silently returning empty results.
 */
import { queryAll } from '../db.ts';

export interface AdRow {
  ad_id: string;
  ad: string;
  concept: string;
  creative_type: string;
  ad_status: string;
  ad_created: string;
  adset_id: string;
  adset: string;
  adset_status: string;
  daily_budget_usd: number;
  campaign_id: string;
  campaign: string;
  channel: string;
  country: string;
  first_day: string | null;
  last_day: string | null;
}

/** "Airport_Fail_v2" → "Airport_Fail". Names without a version suffix are their own concept. */
export function conceptOf(adName: string): string {
  return adName.replace(/_v\d+$/i, '');
}

/** SQL expression with the same logic as conceptOf (SQLite has no regex). */
export const CONCEPT_SQL = `CASE
  WHEN a.name GLOB '*_v[0-9]' THEN substr(a.name, 1, length(a.name) - 3)
  WHEN a.name GLOB '*_v[0-9][0-9]' THEN substr(a.name, 1, length(a.name) - 4)
  ELSE a.name END`;

let cache: AdRow[] | undefined;

export function allAds(): AdRow[] {
  cache ??= queryAll<Omit<AdRow, 'concept'>>(`
    SELECT a.ad_id, a.name AS ad, a.creative_type, a.status AS ad_status, substr(a.created_at, 1, 10) AS ad_created,
           s.adset_id, s.name AS adset, s.status AS adset_status, s.daily_budget_usd,
           c.campaign_id, c.name AS campaign, c.channel, c.country,
           (SELECT MIN(date) FROM ads_daily d WHERE d.ad_id = a.ad_id AND d.spend_usd > 0) AS first_day,
           (SELECT MAX(date) FROM ads_daily d WHERE d.ad_id = a.ad_id AND d.spend_usd > 0) AS last_day
    FROM ads a JOIN ad_sets s ON s.adset_id = a.adset_id JOIN campaigns c ON c.campaign_id = s.campaign_id
    ORDER BY c.channel, c.country, s.name, a.name`).map((r) => ({ ...r, concept: conceptOf(r.ad) }));
  return cache;
}

export const CHANNEL_LABEL: Record<string, string> = { meta: 'Meta', tiktok: 'TikTok' };

const CHANNEL_ALIASES: Record<string, string> = {
  meta: 'meta',
  facebook: 'meta',
  fb: 'meta',
  instagram: 'meta',
  ig: 'meta',
  tiktok: 'tiktok',
  tt: 'tiktok',
  'tik tok': 'tiktok',
};

const COUNTRY_ALIASES: Record<string, string> = {
  us: 'US',
  usa: 'US',
  'united states': 'US',
  america: 'US',
  ca: 'CA',
  canada: 'CA',
  fr: 'FR',
  france: 'FR',
  mx: 'MX',
  mexico: 'MX',
  'méxico': 'MX',
};

export type EntityKind = 'channel' | 'country' | 'campaign' | 'adset' | 'ad' | 'concept';

export class EntityError extends Error {}

const norm = (s: string) => s.trim().toLowerCase().replace(/[\s-]+/g, '_');

function levenshtein(a: string, b: string): number {
  const dp = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0]!;
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j]!;
      dp[j] = Math.min(dp[j]! + 1, dp[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[b.length]!;
}

function suggestions(input: string, candidates: string[], n = 5): string[] {
  const q = norm(input);
  return [...new Set(candidates)]
    .map((c) => ({ c, d: norm(c).includes(q) || q.includes(norm(c)) ? 0 : levenshtein(q, norm(c)) }))
    .sort((x, y) => x.d - y.d)
    .slice(0, n)
    .map((x) => x.c);
}

/**
 * Resolve a user-supplied value to the canonical warehouse value(s) for that dimension.
 * Ads can share a name across ad sets, so an ad name may resolve to several ad_ids.
 */
export function resolveEntity(kind: EntityKind, input: string): string[] {
  const ads = allAds();
  const q = norm(input);
  switch (kind) {
    case 'channel': {
      const v = CHANNEL_ALIASES[input.trim().toLowerCase()];
      if (!v) throw new EntityError(`Unknown channel "${input}". Channels: meta, tiktok.`);
      return [v];
    }
    case 'country': {
      const v = COUNTRY_ALIASES[input.trim().toLowerCase()];
      if (!v) throw new EntityError(`Unknown country "${input}". Countries: US, CA, FR, MX.`);
      return [v];
    }
    case 'campaign': {
      const hit = ads.filter((a) => norm(a.campaign) === q || a.campaign_id === input.trim());
      if (hit.length) return [...new Set(hit.map((a) => a.campaign_id))];
      throw new EntityError(`Unknown campaign "${input}". Did you mean: ${suggestions(input, ads.map((a) => a.campaign)).join(', ')}?`);
    }
    case 'adset': {
      const hit = ads.filter((a) => norm(a.adset) === q || a.adset_id === input.trim());
      if (hit.length) return [...new Set(hit.map((a) => a.adset_id))];
      throw new EntityError(`Unknown ad set "${input}". Did you mean: ${suggestions(input, ads.map((a) => a.adset)).join(', ')}?`);
    }
    case 'ad': {
      const hit = ads.filter((a) => norm(a.ad) === q || a.ad_id === input.trim());
      if (hit.length) return hit.map((a) => a.ad_id);
      throw new EntityError(`Unknown ad "${input}". Did you mean: ${suggestions(input, ads.map((a) => a.ad)).join(', ')}?`);
    }
    case 'concept': {
      const hit = ads.filter((a) => norm(a.concept) === q || norm(a.concept) === norm(conceptOf(input)));
      if (hit.length) return [...new Set(hit.map((a) => a.concept))];
      throw new EntityError(`Unknown creative concept "${input}". Did you mean: ${suggestions(input, ads.map((a) => a.concept)).join(', ')}?`);
    }
  }
}

/** Which channel × country combinations actually run. Used to answer "TikTok in CA" honestly. */
export function activeMarkets(): { channel: string; country: string }[] {
  const seen = new Map<string, { channel: string; country: string }>();
  for (const a of allAds()) seen.set(`${a.channel}|${a.country}`, { channel: a.channel, country: a.country });
  return [...seen.values()];
}

export function marketExists(channel: string, country: string): boolean {
  return activeMarkets().some((m) => m.channel === channel && m.country === country);
}
