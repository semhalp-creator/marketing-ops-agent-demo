/**
 * Grounding check: is the finished answer backed by tool results?
 *
 * 1. Every number in the answer must appear in some tool result (after rounding to the precision
 *    shown, or within 0.5%). The model is not allowed to do its own arithmetic.
 * 2. Every warning a tool raised (immature data, channel not running in a country, …) must be
 *    reflected in the answer (keyword check).
 *
 * This is deliberately simple and deterministic: it runs on every answer, costs nothing and catches
 * the two failure modes that matter most here (invented numbers, dropped caveats).
 */
import type { Warning } from '../domain/maturity.ts';

export interface VerifyResult {
  ok: boolean;
  checkedNumbers: number;
  unmatched: string[];
  missingWarnings: Warning[];
}

const MONTH = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?';

/** Numbers that are conventions rather than data (day counts, thresholds). */
const ALWAYS_ALLOWED = new Set([7, 14, 21, 28, 30, 100]);

interface FoundNumber {
  raw: string;
  value: number;
  decimals: number;
  /** Introduced by "about", "nearly", "over", "~"…: an honest rounding in prose, checked loosely. */
  approx?: boolean;
}

const APPROX_BEFORE = /(?:about|around|roughly|approximately|approx\.?|nearly|almost|close to|over|under|more than|less than|just over|just under|~)\s*$/i;

/** Extract data-like numbers from prose, skipping dates, names and small counts. */
export function extractNumbers(text: string): FoundNumber[] {
  let t = text
    .replace(/\d{4}-\d{2}-\d{2}/g, ' ') // ISO dates
    .replace(/\b20\d{2}\b/g, ' ') // years first, so "October 2026" isn't read as "October 20" + "26"
    .replace(new RegExp(`\\b${MONTH}\\s+\\d{1,2}(?!\\d)(?:\\s*[–-]\\s*(?:${MONTH}\\s+)?\\d{1,2}(?!\\d))?`, 'gi'), ' ') // Oct 5–11, Sep 28 – Oct 11
    .replace(/\b\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*/gi, ' ')
    .replace(/[A-Za-z]+_[A-Za-z0-9_]+/g, ' ') // entity names like US_Prospect_B, Quiz_Hook_v4
    .replace(/\b[A-Za-z]+\d+\b/g, ' ') // D7, v2, Q4
    .replace(/#\d+/g, ' '); // ticket numbers

  const out: FoundNumber[] = [];
  const re = /(\$)?(-?\d{1,3}(?:,\d{3})+|-?\d+)(\.\d+)?\s*([kKmM]\b)?(\s*%)?/g;
  for (const m of t.matchAll(re)) {
    const intPart = m[2]!.replace(/,/g, '');
    const dec = m[3] ?? '';
    let value = Number(intPart + dec);
    const suffix = m[4]?.toLowerCase();
    if (suffix === 'k') value *= 1_000;
    if (suffix === 'm') value *= 1_000_000;
    const isMoneyOrPct = Boolean(m[1] || m[5]);
    // Small bare numbers are usually counts of days, ranks, steps: not worth checking.
    if (!isMoneyOrPct && Math.abs(value) < 10) continue;
    if (!isMoneyOrPct && !dec && ALWAYS_ALLOWED.has(Math.abs(value))) continue;
    if (m[5] && value === 100) continue; // "100%" share in a total row
    const approx = APPROX_BEFORE.test(t.slice(Math.max(0, (m.index ?? 0) - 20), m.index ?? 0));
    out.push({ raw: m[0].trim(), value, decimals: suffix ? 99 : dec.length ? dec.length - 1 : 0, approx });
  }
  return out;
}

/** Collect every number in a JSON-like tool result, including numbers inside strings. */
export function collectNumbers(x: unknown, acc: number[] = []): number[] {
  if (typeof x === 'number' && Number.isFinite(x)) acc.push(x);
  else if (typeof x === 'string') {
    for (const m of x.matchAll(/-?\d[\d,]*(?:\.\d+)?/g)) {
      const v = Number(m[0].replace(/,/g, ''));
      if (Number.isFinite(v)) acc.push(v);
    }
  } else if (Array.isArray(x)) for (const v of x) collectNumbers(v, acc);
  else if (x && typeof x === 'object') for (const v of Object.values(x)) collectNumbers(v, acc);
  return acc;
}

function matches(n: FoundNumber, candidates: number[]): boolean {
  const target = Math.abs(n.value);
  for (const c0 of candidates) {
    const c = Math.abs(c0);
    if (n.decimals !== 99) {
      const f = 10 ** n.decimals;
      if (Math.round(c * f) / f === target) return true;
    }
    if (c !== 0 && Math.abs(c - target) / c <= 0.005) return true;
    // "$37.1k" style abbreviations
    if (n.decimals === 99 && c !== 0 && Math.abs(c - target) / c <= 0.05) return true;
    // "over $190", "about $7 a day"
    if (n.approx && c !== 0 && Math.abs(c - target) / c <= 0.06) return true;
  }
  return false;
}

const normText = (s: string) => s.toLowerCase().replace(/[’‘]/g, "'");

/**
 * @param analystNotes approved analyst answers that were in the prompt. Their numbers may be quoted,
 *   but only with attribution ("per the analyst"), because they can be stale and don't come from a query.
 */
export function verifyAnswer(answer: string, toolOutputs: unknown[], warnings: Warning[], question = '', analystNotes: string[] = []): VerifyResult {
  const candidates = collectNumbers(toolOutputs);
  for (const q of extractNumbers(question)) candidates.push(q.value);
  const analystNumbers = analystNotes.flatMap((n) => extractNumbers(n).map((x) => x.value));
  const attributed = /\banalyst/i.test(answer);
  const nums = extractNumbers(answer);
  const unmatched = nums.filter((n) => !matches(n, candidates) && !(attributed && matches(n, analystNumbers))).map((n) => n.raw);

  const text = normText(answer);
  const seen = new Set<string>();
  const missingWarnings: Warning[] = [];
  for (const w of warnings) {
    const key = `${w.code}|${w.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!w.keywords.some((k) => text.includes(normText(k)))) missingWarnings.push(w);
  }
  return { ok: unmatched.length === 0 && missingWarnings.length === 0, checkedNumbers: nums.length, unmatched: [...new Set(unmatched)], missingWarnings };
}
