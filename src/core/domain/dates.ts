/**
 * Period presets → concrete date ranges.
 *
 * The model never computes dates itself: it picks a preset ("last_week", "right_now", …) and this
 * module turns it into from/to dates using fixed team conventions.
 */
import { z } from 'zod';
import { config } from '../config.ts';
import { dataRange } from '../db.ts';

export interface DateRange {
  from: string; // inclusive, YYYY-MM-DD
  to: string; // inclusive
}

export interface ResolvedPeriod extends DateRange {
  label: string;
  notes: string[];
}

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const PERIOD_PRESETS = [
  'yesterday',
  'last_n_days',
  'last_week',
  'this_week',
  'last_n_complete_weeks',
  'right_now',
  'month',
  'all',
  'custom',
] as const;

/**
 * Flat object rather than a discriminated union: function-calling schemas with anyOf are handled
 * unevenly across providers, a flat object works everywhere. resolvePeriod() validates the combination.
 */
export const PeriodSchema = z
  .object({
    preset: z.enum(PERIOD_PRESETS),
    n: z.number().int().min(1).max(60).optional().describe('Required for last_n_days and last_n_complete_weeks'),
    month: z.string().regex(/^\d{4}-\d{2}$/).optional().describe('YYYY-MM, required for preset=month'),
    from: ymd.optional().describe('YYYY-MM-DD inclusive, required for preset=custom'),
    to: ymd.optional().describe('YYYY-MM-DD inclusive, required for preset=custom'),
  })
  .describe(
    [
      `Time period (today is ${config.TODAY}; never compute dates yourself, pick a preset).`,
      'yesterday = the last data day.',
      'last_n_days = the n days before today ("last 14 days").',
      'last_week = last complete Mon–Sun week.',
      'this_week = Monday of this week through yesterday (partial).',
      'last_n_complete_weeks = the n most recent complete Mon–Sun weeks.',
      'right_now = "right now / currently / these days / lately" = last 2 complete weeks.',
      'month = a calendar month (YYYY-MM); use two calls or compareTo for month over month.',
      'all = the whole data range.',
      'custom = explicit from/to (inclusive), e.g. a single date.',
    ].join(' '),
  );

export type Period = z.infer<typeof PeriodSchema>;

// ---------- date arithmetic on YYYY-MM-DD strings (UTC, no time zones involved) ----------

const toDate = (s: string) => new Date(`${s}T00:00:00Z`);
const toYmd = (d: Date) => d.toISOString().slice(0, 10);

export function addDays(s: string, n: number): string {
  const d = toDate(s);
  d.setUTCDate(d.getUTCDate() + n);
  return toYmd(d);
}

export function daysBetween(from: string, to: string): number {
  return Math.round((toDate(to).getTime() - toDate(from).getTime()) / 86_400_000);
}

/** Inclusive number of days in a range. */
export function rangeLength(r: DateRange): number {
  return daysBetween(r.from, r.to) + 1;
}

/** Monday of the week containing s (ISO weeks, Monday first). */
export function mondayOf(s: string): string {
  const dow = toDate(s).getUTCDay(); // 0 = Sunday
  return addDays(s, -((dow + 6) % 7));
}

export function minDate(a: string, b: string): string {
  return a < b ? a : b;
}
export function maxDate(a: string, b: string): string {
  return a > b ? a : b;
}

export function eachDay(r: DateRange): string[] {
  const out: string[] = [];
  for (let d = r.from; d <= r.to; d = addDays(d, 1)) out.push(d);
  return out;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function fmtDay(s: string): string {
  const d = toDate(s);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

/** "Oct 5–11", "Sep 28 – Oct 11", "Oct 14". */
export function fmtRange(r: DateRange): string {
  if (r.from === r.to) return fmtDay(r.from);
  const a = toDate(r.from);
  const b = toDate(r.to);
  if (a.getUTCMonth() === b.getUTCMonth()) return `${fmtDay(r.from)}–${b.getUTCDate()}`;
  return `${fmtDay(r.from)} – ${fmtDay(r.to)}`;
}

// ---------- resolution ----------

export function today(): string {
  return config.TODAY;
}

/** The last day with data that is not in the future relative to TODAY. */
export function lastDataDay(): string {
  return minDate(addDays(today(), -1), dataRange().max);
}

export function resolvePeriod(p: Period): ResolvedPeriod {
  const t = today();
  const notes: string[] = [];
  let from: string;
  let to: string;
  let label: string;

  switch (p.preset) {
    case 'yesterday':
      from = to = addDays(t, -1);
      label = 'yesterday';
      break;
    case 'last_n_days':
      if (!p.n) throw new PeriodError('preset last_n_days needs n.');
      from = addDays(t, -p.n);
      to = addDays(t, -1);
      label = `last ${p.n} days`;
      break;
    case 'last_week': {
      const thisMonday = mondayOf(t);
      from = addDays(thisMonday, -7);
      to = addDays(thisMonday, -1);
      label = 'last week';
      break;
    }
    case 'this_week':
      from = mondayOf(t);
      to = addDays(t, -1);
      label = 'this week';
      if (from > to) throw new PeriodError('This week has no complete days yet (today is Monday).');
      notes.push(`This week is partial: ${fmtRange({ from, to })} only.`);
      break;
    case 'last_n_complete_weeks':
    case 'right_now': {
      const n = p.preset === 'right_now' ? 2 : p.n;
      if (!n) throw new PeriodError('preset last_n_complete_weeks needs n.');
      const thisMonday = mondayOf(t);
      from = addDays(thisMonday, -7 * n);
      to = addDays(thisMonday, -1);
      label = `last ${n} complete weeks`;
      break;
    }
    case 'month': {
      if (!p.month) throw new PeriodError('preset month needs month (YYYY-MM).');
      from = `${p.month}-01`;
      const [y, m] = p.month.split('-').map(Number) as [number, number];
      to = toYmd(new Date(Date.UTC(y, m, 0)));
      label = `${MONTHS[m - 1]} ${y}`;
      break;
    }
    case 'all':
      from = dataRange().min;
      to = lastDataDay();
      label = 'all data';
      break;
    case 'custom':
      if (!p.from || !p.to) throw new PeriodError('preset custom needs from and to (YYYY-MM-DD).');
      if (p.from > p.to) throw new PeriodError(`Invalid range: ${p.from} is after ${p.to}.`);
      from = p.from;
      to = p.to;
      label = fmtRange({ from, to });
      break;
  }

  // Clamp to the data we have.
  const { min } = dataRange();
  const max = lastDataDay();
  if (to < min || from > max) {
    throw new PeriodError(
      `No data for ${fmtRange({ from, to })}: the warehouse covers ${fmtRange({ from: min, to: max })}.`,
    );
  }
  if (from < min) {
    notes.push(`Data starts on ${fmtDay(min)}, so ${label} is counted from ${fmtDay(min)}.`);
    from = min;
  }
  if (to > max) {
    notes.push(`${label} is partial: data runs through ${fmtDay(max)}.`);
    to = max;
  }

  const span = fmtRange({ from, to });
  return { from, to, label: label === span ? span : `${label} (${span})`, notes };
}

export class PeriodError extends Error {}
