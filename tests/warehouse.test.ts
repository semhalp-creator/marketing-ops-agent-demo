/**
 * The analytics tools, checked against plain SQL on the same synthetic warehouse (no model).
 * If one of these fails, the agent cannot answer correctly no matter how good the prompt is.
 */
import { describe, expect, it } from 'vitest';
import { explainChange } from '../src/core/analytics/explain.ts';
import { getMetrics } from '../src/core/analytics/query.ts';
import { queryOne } from '../src/core/db.ts';

const JOIN = 'ads_daily d JOIN ads a USING (ad_id) JOIN ad_sets s USING (adset_id) JOIN campaigns c USING (campaign_id)';
/** Independent calculation: one SQL expression over a filter. */
const sql = (expr: string, where: string) => queryOne<{ v: number }>(`SELECT ${expr} AS v FROM ${JOIN} WHERE ${where}`)!.v;
const CAC = 'SUM(d.spend_usd) / SUM(d.subscriptions)';

describe('totals and rankings match SQL', () => {
  it('spend by channel, last complete week', () => {
    const r = getMetrics({ metrics: ['spend'], groupBy: ['channel'], period: { preset: 'last_week' } });
    for (const [label, channel] of [['Meta', 'meta'], ['TikTok', 'tiktok']] as const)
      expect(r.rows.find((x) => x.channel === label)!.spend).toBeCloseTo(sql('SUM(d.spend_usd)', `c.channel='${channel}' AND d.date BETWEEN '2026-10-05' AND '2026-10-11'`), 2);
    expect(r.meta.period).toContain('Oct 5–11');
  });

  it('CAC per ad set uses complete days only and says which were left out', () => {
    const r = getMetrics({ metrics: ['cac'], groupBy: ['adset'], filters: { country: 'US' }, period: { preset: 'last_n_days', n: 14 }, sort: { metric: 'cac', dir: 'asc' } });
    expect(r.rows).toHaveLength(4);
    expect(r.rows[0]!.adset).toBe('US_Prospect_B');
    for (const row of r.rows) expect(row.cac).toBeCloseTo(sql(CAC, `s.name='${row.adset}' AND d.date BETWEEN '2026-10-01' AND '2026-10-11'`), 1);
    expect(r.meta.windows.cac).toBe('Oct 1–11');
    expect(r.meta.notes.join(' ')).toMatch(/excluded Oct 12–14/);
  });

  it('including unfinished days makes CAC look worse and raises a warning', () => {
    const q = { metrics: ['cac' as const], period: { preset: 'last_n_days' as const, n: 14 } };
    const raw = getMetrics({ ...q, maturity: 'include' });
    expect(raw.totals.cac as number).toBeGreaterThan(getMetrics(q).totals.cac as number);
    expect(raw.meta.warnings[0]!.code).toBe('immature');
  });

  it('trial → sub stops one day earlier than CAC', () => {
    const r = getMetrics({ metrics: ['trial_to_sub'], period: { preset: 'month', month: '2026-10' } });
    expect(r.meta.windows.trial_to_sub).toBe('Oct 1–10');
    expect(r.totals.trial_to_sub).toBeCloseTo(sql('100.0 * SUM(d.trial_conversions) / SUM(d.trials)', "d.date BETWEEN '2026-10-01' AND '2026-10-10'"), 1);
  });
});

describe('trap 1: a CAC spike that is only late data', () => {
  const r = explainChange({ metric: 'cac', mode: 'over_time', current: { preset: 'yesterday' } }) as any;
  it('is called out as not real', () => {
    expect(r.real_change).toBe(false);
    expect(r.timing.reported_value).toBeGreaterThan(3 * r.baseline.value);
  });
  it('is projected back to about the baseline', () => {
    expect(Math.abs(r.timing.projected_value / r.baseline.value - 1)).toBeLessThan(0.1);
    expect(r.timing.proxy_metric).toBe('cost_per_trial');
  });
});

describe('trap 2: a blended comparison that hides mix', () => {
  const r = explainChange({ metric: 'cac', mode: 'between_groups', current: { preset: 'right_now' }, groups: { dimension: 'channel', a: 'tiktok', b: 'meta' } }) as any;
  const seg = (c: string) => r.segments.find((s: any) => s.segment === c);
  it('TikTok is cheaper blended but more expensive in every shared country', () => {
    expect(r.blended.TikTok).toBeLessThan(r.blended.Meta);
    expect([r.a_better_in_segments, r.shared_segments]).toEqual([0, 3]);
    for (const c of ['US', 'FR', 'MX']) {
      expect(seg(c).TikTok_cac).toBeGreaterThan(seg(c).Meta_cac);
      expect(seg(c).Meta_cac).toBeCloseTo(sql(CAC, `c.channel='meta' AND c.country='${c}' AND d.date BETWEEN '2026-09-28' AND '2026-10-11'`), 1);
    }
  });
  it('answers on the like-for-like comparison and warns about mix', () => {
    expect(r.direct_answer).toMatch(/No: like for like, Meta is cheaper \(3 of 3/);
    expect(r.warnings.some((w: any) => w.code === 'mix')).toBe(true);
    expect(r.mix_adjusted.TikTok).toBeGreaterThan(r.mix_adjusted.Meta);
  });
  it('names the country where only one channel runs, and uses mature days for D7 ROAS', () => {
    expect(r.not_shared.join(' ')).toMatch(/CA/);
    expect(seg('CA').TikTok_cac).toBeNull();
    expect(r.d7_roas_window).toBe('Sep 28 – Oct 7');
  });
});

describe('honest empty answers', () => {
  it('TikTok in CA → explicit warning', () => {
    const r = getMetrics({ metrics: ['spend'], filters: { channel: 'tiktok', country: 'Canada' }, period: { preset: 'last_week' } });
    expect(r.rows).toHaveLength(0);
    expect(r.meta.warnings[0]!.message).toMatch(/TikTok does not run in CA/);
  });
  it('unknown names fail with suggestions', () => {
    expect(() => getMetrics({ metrics: ['spend'], filters: { adset: 'US_Prospct_B' }, period: { preset: 'last_week' } })).toThrow(/US_Prospect_B/);
  });
});

describe('comparisons done in code, not by the model', () => {
  it('compareTo adds the previous value and the change', () => {
    const t = getMetrics({ metrics: ['cost_per_trial'], period: { preset: 'yesterday' }, compareTo: { preset: 'last_week' } }).totals as Record<string, number>;
    expect(t.cost_per_trial_change).toBeCloseTo(t.cost_per_trial! - t.cost_per_trial_prev!, 1);
  });
  it('periods of different length are compared per day', () => {
    const t = getMetrics({ metrics: ['installs'], period: { preset: 'yesterday' }, compareTo: { preset: 'last_week' } }).totals as Record<string, number>;
    expect(t.installs_prev_per_day).toBeCloseTo(t.installs_prev! / 7, 1);
    expect(t.installs_per_day).toBe(t.installs);
  });
  it('ranking by spend keeps the full window even when CAC is requested too', () => {
    const r = getMetrics({ metrics: ['spend', 'cac'], groupBy: ['ad'], period: { preset: 'month', month: '2026-10' }, sort: { metric: 'spend', dir: 'desc' }, limit: 1 });
    expect(r.meta.windows).toMatchObject({ spend: 'Oct 1–14', cac: 'Oct 1–11' });
  });
  it('vsAdset compares each ad with its own ad set', () => {
    const r = getMetrics({ metrics: ['cac'], groupBy: ['ad'], filters: { country: 'US' }, period: { preset: 'last_n_days', n: 14 }, vsAdset: true, limit: 200 });
    const cheap = r.rows.filter((x) => typeof x.cac_vs_adset_pct === 'number' && x.cac_vs_adset_pct <= -20).map((x) => x.ad);
    expect(cheap).toEqual(['Menu_Order_v2']);
  });
});
