import { describe, expect, it } from 'vitest';
import { fmtRange, mondayOf, resolvePeriod } from '../src/core/domain/dates.ts';
import { applyMaturity, completeThrough } from '../src/core/domain/maturity.ts';

describe('period presets (today = 2026-10-15)', () => {
  const r = (p: Parameters<typeof resolvePeriod>[0]) => {
    const x = resolvePeriod(p);
    return `${x.from}..${x.to}`;
  };
  it('yesterday is the last data day', () => expect(r({ preset: 'yesterday' })).toBe('2026-10-14..2026-10-14'));
  it('last 14 days = Oct 1–14', () => expect(r({ preset: 'last_n_days', n: 14 })).toBe('2026-10-01..2026-10-14'));
  it('last week = last complete Mon–Sun', () => expect(r({ preset: 'last_week' })).toBe('2026-10-05..2026-10-11'));
  it('this week is partial', () => {
    const p = resolvePeriod({ preset: 'this_week' });
    expect(`${p.from}..${p.to}`).toBe('2026-10-12..2026-10-14');
    expect(p.notes.join(' ')).toMatch(/partial/);
  });
  it('right now = last two complete weeks', () => expect(r({ preset: 'right_now' })).toBe('2026-09-28..2026-10-11'));
  it('a period reaching before the data is clamped to its start', () => {
    const p = resolvePeriod({ preset: 'custom', from: '2026-08-20', to: '2026-09-10' });
    expect(`${p.from}..${p.to}`).toBe('2026-09-01..2026-09-10');
    expect(p.notes.join(' ')).toMatch(/Sep 1/);
  });
  it('October is partial', () => {
    const p = resolvePeriod({ preset: 'month', month: '2026-10' });
    expect(p.to).toBe('2026-10-14');
    expect(p.notes.join(' ')).toMatch(/partial/);
  });
  it('rejects periods outside the data', () => expect(() => resolvePeriod({ preset: 'month', month: '2026-07' })).toThrow(/No data/));
  it('rejects incomplete custom periods', () => expect(() => resolvePeriod({ preset: 'custom', from: '2026-10-01' })).toThrow(/needs from and to/));
  it('formats ranges', () => {
    expect(fmtRange({ from: '2026-10-05', to: '2026-10-11' })).toBe('Oct 5–11');
    expect(fmtRange({ from: '2026-09-28', to: '2026-10-11' })).toBe('Sep 28 – Oct 11');
    expect(mondayOf('2026-10-15')).toBe('2026-10-12');
  });
});

describe('maturity', () => {
  it('complete-through dates per lag', () => {
    expect(completeThrough(0)).toBe('2026-10-14');
    expect(completeThrough(3)).toBe('2026-10-11');
    expect(completeThrough(4)).toBe('2026-10-10');
    expect(completeThrough(7)).toBe('2026-10-07');
  });
  it('trims each metric to its own window and explains why', () => {
    const m = applyMaturity({ from: '2026-10-01', to: '2026-10-14' }, ['spend', 'cpi', 'cac', 'd7_roas']);
    expect(m.windows.cpi!.to).toBe('2026-10-14');
    expect(m.windows.cac!.to).toBe('2026-10-11');
    expect(m.windows.d7_roas!.to).toBe('2026-10-07');
    // spend is an input of CAC and D7 ROAS, so it follows the strictest of them
    expect(m.windows.spend!.to).toBe('2026-10-07');
    expect(m.notes.join(' ')).toMatch(/still arriving/);
  });
  it('a fully immature range returns raw values with a warning instead of nothing', () => {
    const m = applyMaturity({ from: '2026-10-14', to: '2026-10-14' }, ['cac']);
    expect(m.windows.cac).toMatchObject({ from: '2026-10-14', to: '2026-10-14', immature: true });
    expect(m.warnings[0]!.code).toBe('immature');
  });
});
