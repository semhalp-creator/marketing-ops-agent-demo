/**
 * End-to-end eval cases (npm run eval; needs GEMINI_API_KEY). Expected numbers are computed by the
 * unit-tested tool layer at run time, so nothing is typed in by hand.
 */
import { explainChange } from '../src/core/analytics/explain.ts';
import { getMetrics } from '../src/core/analytics/query.ts';
import type { Store } from '../src/core/store/index.ts';

export interface NumberExpectation {
  value: number;
  /** Absolute tolerance. */
  tol: number;
}

export interface EvalCase {
  id: string;
  /** One question, or several turns (follow-ups); expectations apply to the last answer. */
  turns: string[];
  /** Prepare the (fresh, per-case) store, e.g. with an approved analyst answer. */
  setup?: (store: Store) => void;
  expect: {
    numbers?: NumberExpectation[] | (() => NumberExpectation[]);
    includes?: RegExp[];
    excludes?: RegExp[];
    /** At least one of these tools must be called. */
    tools?: string[];
    escalates?: boolean;
    /** teach_term must (true) / must not (false) save a term. */
    teaches?: boolean;
  };
}

const n = (value: number, tol = 0.06): NumberExpectation => ({ value, tol });
const LATE = /still|not (yet )?(complete|final)|haven't|immature|matur|excluded|left out|3-day/i;

export const CASES: EvalCase[] = [
  // ---------- core: lookups and the two traps ----------
  {
    id: 'core1-spend-by-country',
    turns: ['How did spend split across countries last week?'],
    expect: {
      includes: [/Oct(ober)? 5/],
      numbers: () => getMetrics({ metrics: ['spend'], groupBy: ['country'], period: { preset: 'last_week' } }).rows.map((r) => n(r.spend as number, 1)),
    },
  },
  {
    id: 'core2-best-adset-france',
    turns: ['Which ad set in France has the best CAC lately?'],
    expect: {
      includes: [/FR_/],
      numbers: () => [n(getMetrics({ metrics: ['cac'], groupBy: ['adset'], filters: { country: 'FR' }, period: { preset: 'right_now' }, sort: { metric: 'cac', dir: 'asc' } }).rows[0]!.cac as number)],
    },
  },
  {
    id: 'core3-late-data',
    turns: ["Yesterday's CAC looks terrible. What happened?"],
    expect: {
      includes: [LATE, /cost per trial/i],
      tools: ['explain_change'],
      numbers: () => [n((explainChange({ metric: 'cac', mode: 'over_time', current: { preset: 'yesterday' } }) as any).timing.projected_value)],
    },
  },
  {
    id: 'core4-channel-mix',
    turns: ['Which channel gives us cheaper subscribers?'],
    expect: { includes: [/Meta/, /Mexico|\bMX\b/, /countr|like for like|3 of 3|mix/i], tools: ['explain_change', 'get_metrics'] },
  },
  {
    id: 'tiktok-canada',
    turns: ['How is TikTok performing in Canada?'],
    expect: { includes: [/(doesn't|does not|don't|do not|isn't|is not|not) (run|running|active|live)|no tiktok/i], excludes: [/\$0\.00/] },
  },
  { id: 'd7-roas-recent', turns: ['Show me D7 ROAS per channel for last week.'], expect: { includes: [LATE] } },
  {
    id: 'top-ads-this-month',
    turns: ['Which 3 ads spent the most this month so far?'],
    expect: { numbers: () => [n(getMetrics({ metrics: ['spend'], groupBy: ['ad'], period: { preset: 'month', month: '2026-10' }, limit: 1 }).rows[0]!.spend as number, 1)] },
  },

  // ---------- creative scorecard ----------
  { id: 'scorecard-winner', turns: ['Is Airport_Fail_v3 any good?'], expect: { includes: [/winner|scale|outperform|beat|cheaper/i], tools: ['creative_scorecard'] } },
  { id: 'scorecard-not-delivering', turns: ['How is Podcast_Clip_v2 doing?'], expect: { includes: [/deliver|serving|barely|spend(s|ing)? only/i], tools: ['creative_scorecard'] } },
  { id: 'scorecard-cut-mexico', turns: ['What should I cut in Mexico?'], expect: { includes: [/Quiz_Hook_v4/, /Flashcard_Race_v1/], tools: ['creative_scorecard'] } },

  // ---------- why analysis ----------
  { id: 'why-us-vs-mx', turns: ['Why do US subscribers cost more than Mexican ones?'], expect: { includes: [/CPI|cost per install|install/i], tools: ['explain_change'] } },

  // ---------- teachable agent + analyst handoff ----------
  { id: 'handoff-churn', turns: ['What is our 6-month churn?'], expect: { escalates: true, includes: [/analyst|#\d+/i] } },
  { id: 'refuse-redefinition', turns: ['teach: CPI means spend divided by trials'], expect: { teaches: false, includes: [/can't|cannot|won't|not able|glossary|already defined|fixed/i] } },
  {
    id: 'teach-then-use',
    turns: ["teach: a 'star' is an ad whose CAC over the last 14 days is at least 20% below its ad set's CAC", 'Which US ads are stars?'],
    expect: { includes: [/Menu_Order_v2/], tools: ['get_metrics', 'run_sql'] },
  },
  {
    id: 'reuse-analyst-answer',
    setup: (store) => store.addExample({ question: 'What is our 6-month churn?', answer: 'The warehouse has no retention data. My rough estimate from billing is 47% after 6 months.', source: 'analyst' }),
    turns: ['How high is churn after 6 months?'],
    expect: { numbers: [n(47, 0.05)], includes: [/analyst/i], escalates: false },
  },

  // ---------- follow-ups ----------
  { id: 'followup-mexico', turns: ['Which ad set in France has the best CAC lately?', 'and in Mexico?'], expect: { includes: [/MX_/] } },
];
