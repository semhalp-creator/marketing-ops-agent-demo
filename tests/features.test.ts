import { describe, expect, it } from 'vitest';
import { creativeScorecard, probBeats } from '../src/core/analytics/scorecard.ts';
import { explainChange } from '../src/core/analytics/explain.ts';
import { guardSql, isProtectedTerm } from '../src/core/agent/tools.ts';
import { extractNumbers, verifyAnswer } from '../src/core/agent/verify.ts';
import { pickExamples } from '../src/core/agent/prompt.ts';

describe('creative scorecard', () => {
  const r = creativeScorecard({ includeIncumbents: true });
  const v = (ad: string) => r.new_ads.find((a) => a.ad === ad)!;
  it('finds the ad that was generated to be clearly cheaper than its siblings', () => {
    expect(v('Airport_Fail_v3').verdict).toBe('winner');
    expect(v('Airport_Fail_v3').adset).toBe('MX_TT_Prospect_B');
  });
  it('finds the ad that was generated to be clearly more expensive', () => expect(v('Flashcard_Race_v1').verdict).toBe('underperformer'));
  it('Podcast_Clip_v2 is not delivering (distribution, not performance)', () => expect(v('Podcast_Clip_v2').verdict).toBe('not_delivering'));
  it('near-par ads are keep_testing, not false winners', () => {
    expect(v('Street_Interview_v1').verdict).toBe('keep_testing');
    expect(v('Teacher_POV_v2').verdict).toBe('keep_testing');
  });
  it('flags the expensive incumbent Quiz_Hook_v4 in MX_TT_Prospect_A', () => {
    expect(r.incumbents!.flagged.some((a) => a.ad === 'Quiz_Hook_v4' && a.adset === 'MX_TT_Prospect_A')).toBe(true);
  });
  it('probability is deterministic and sensible', () => {
    expect(probBeats(100, 1000, 100, 1000)).toBeGreaterThan(0.35);
    expect(probBeats(100, 1000, 100, 1000)).toBeLessThan(0.65);
    expect(probBeats(200, 1000, 100, 1000)).toBeGreaterThan(0.95);
    expect(probBeats(100, 1000, 100, 1000)).toBe(probBeats(100, 1000, 100, 1000));
  });
});

describe('explain_change over_time', () => {
  it('flags D7 ROAS week over week as immature and uses mature days', () => {
    const r = explainChange({ metric: 'd7_roas', mode: 'over_time', current: { preset: 'last_week' } }) as any;
    expect(r.timing.immature_days).toBe('Oct 8–11');
    expect(r.timing.mature_days_window).toBe('Oct 5–7');
    expect(r.warnings[0].code).toBe('immature');
  });
  it('decomposes a mature change into funnel drivers whose shares sum to ~100%', () => {
    const r = explainChange({ metric: 'cac', mode: 'over_time', current: { preset: 'custom', from: '2026-09-28', to: '2026-10-04' }, baseline: { preset: 'custom', from: '2026-09-07', to: '2026-09-13' }, filters: { channel: 'tiktok', country: 'FR' } }) as any;
    if (r.real_change) {
      const sum = r.funnel.reduce((a: number, d: any) => a + d.share_of_metric_change_pct, 0);
      expect(Math.abs(sum - 100)).toBeLessThan(1);
      const seg = r.segments.rate_effect_share_pct + r.segments.mix_effect_share_pct;
      expect(Math.abs(seg - 100)).toBeLessThan(1);
    }
  });
});

describe('grounding check', () => {
  const tool = [{ totals: { cac: 36.52, spend: 12417.31, subscriptions: 340, trial_to_sub: 41.7 } }];
  it('accepts numbers that come from tools, at the shown precision', () => {
    const v = verifyAnswer('**US_Prospect_B** has the lowest CAC: $36.52 on 340 subs ($12,417 spend), 41.7% trial→sub, Oct 1–11.', tool, []);
    expect(v.ok).toBe(true);
  });
  it('accepts one-decimal rounding ($36.5 for 36.52)', () => {
    expect(verifyAnswer('CAC $36.5', tool, []).ok).toBe(true);
  });
  it('rejects invented numbers', () => {
    const v = verifyAnswer('CAC rose 15% to $47.10.', tool, []);
    expect(v.ok).toBe(false);
    expect(v.unmatched).toEqual(['15%', '$47.10']);
  });
  it('ignores dates, names and small counts', () => {
    expect(extractNumbers('Oct 5–11 and Sep 28 – Oct 11, US_Prospect_B, D7, 3 days, 2026-10-14')).toEqual([]);
  });
  it('requires warnings to be reflected', () => {
    const w = [{ code: 'immature' as const, message: 'x', keywords: ['still arriving'] }];
    expect(verifyAnswer('CAC is $36.52.', tool, w).ok).toBe(false);
    expect(verifyAnswer('CAC is $36.52; subscriptions are still arriving.', tool, w).ok).toBe(true);
  });
});

describe('guards', () => {
  it('run_sql allows a single SELECT and caps rows', () => {
    expect(guardSql('select * from ads;')).toBe('SELECT * FROM (select * from ads) LIMIT 200');
    expect(() => guardSql('delete from ads')).toThrow();
    expect(() => guardSql('select 1; drop table ads')).toThrow();
    expect(() => guardSql('pragma table_info(ads)')).toThrow();
  });
  it('glossary metrics cannot be redefined', () => {
    expect(isProtectedTerm('CAC')).toBe(true);
    expect(isProtectedTerm('CAC (custom)')).toBe(true);
    expect(isProtectedTerm('winner')).toBe(false);
    expect(isProtectedTerm('scaling candidate')).toBe(false);
  });
  it('few-shot examples are picked by overlap', () => {
    const ex = [
      { id: 1, question: 'What is our 30-day LTV in the US?', answer: 'a', source: 'analyst' as const, createdAt: '' },
      { id: 2, question: 'Which ad set is cheapest in France?', answer: 'b', source: 'analyst' as const, createdAt: '' },
    ];
    expect(pickExamples('What is the LTV for US users?', ex).map((e) => e.id)).toEqual([1]);
  });
});

describe('regressions found by the eval', () => {
  it('"October 2026" is a date, not the numbers 20 and 26', () => {
    expect(extractNumbers('October 2026 (partial) vs September 2026')).toEqual([]);
  });
  it('a 100% share in a total row is not flagged', () => {
    expect(verifyAnswer('| Total | 100.0% |', [{}], []).ok).toBe(true);
  });
});

describe('approximate prose numbers', () => {
  const tool = [{ sibling_avg_daily_spend: 191.58, avg_daily_spend: 6.63 }];
  it('accepts honest roundings introduced by about/over/nearly', () => {
    expect(verifyAnswer('It spends about $7 a day vs over $190 for its siblings (nearly $200).', tool, []).ok).toBe(true);
  });
  it('still rejects bare numbers that are off', () => {
    expect(verifyAnswer('Siblings spend $190 a day.', tool, []).ok).toBe(false);
    expect(verifyAnswer('Siblings spend about $250 a day.', tool, []).ok).toBe(false);
  });
});

describe('analyst-provided numbers', () => {
  const notes = ['We do not track LTV in the warehouse. Finance estimates 90-day LTV at $41.80 per subscriber.'];
  it('can be quoted with attribution', () => {
    expect(verifyAnswer('Per the analyst (Oct 12), 90-day LTV is about $41.80.', [{}], [], '', notes).ok).toBe(true);
  });
  it('cannot be passed off as our own number', () => {
    expect(verifyAnswer('90-day LTV is $41.80.', [{}], [], '', notes).ok).toBe(false);
  });
});
