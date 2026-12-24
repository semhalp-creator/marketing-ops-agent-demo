/**
 * Tools the model can call. Each tool runs deterministic code; the model never sees raw tables it
 * has to aggregate itself. Every result is also recorded in the run context so the grounding check
 * can compare the final answer against it.
 */
import { tool } from 'ai';
import { z } from 'zod';
import { queryAll } from '../db.ts';
import { explainChange, ExplainInputSchema } from '../analytics/explain.ts';
import { getMetrics, GetMetricsInputSchema } from '../analytics/query.ts';
import { creativeScorecard, ScorecardInputSchema } from '../analytics/scorecard.ts';
import { activeMarkets, allAds, CHANNEL_LABEL, resolveEntity } from '../domain/entities.ts';
import type { Warning } from '../domain/maturity.ts';
import { METRICS } from '../domain/metrics.ts';
import { getStore } from '../store/index.ts';

export interface ToolCallRecord {
  tool: string;
  input: unknown;
  output: unknown;
  error?: string;
}

export interface RunContext {
  requester: string;
  calls: ToolCallRecord[];
  warnings: Warning[];
  escalationId?: number;
  taughtTermId?: number;
}

export function newRunContext(requester = 'cli'): RunContext {
  return { requester, calls: [], warnings: [], escalationId: undefined };
}

/** Strip internal fields (warning keywords) before the model sees a result. */
function forModel<T>(result: T): T {
  return JSON.parse(
    JSON.stringify(result, (k, v) => (k === 'keywords' ? undefined : v)),
  ) as T;
}

function collectWarnings(x: unknown, out: Warning[]): void {
  if (Array.isArray(x)) x.forEach((v) => collectWarnings(v, out));
  else if (x && typeof x === 'object') {
    const o = x as Record<string, unknown>;
    if (Array.isArray(o.warnings)) for (const w of o.warnings) if (w && typeof w === 'object' && 'keywords' in w) out.push(w as Warning);
    for (const [k, v] of Object.entries(o)) if (k !== 'warnings') collectWarnings(v, out);
  }
}

/** Wrap a tool implementation: record input/output/warnings, turn exceptions into readable errors. */
function recorded<I, O>(ctx: RunContext, name: string, fn: (input: I) => O | Promise<O>) {
  return async (input: I) => {
    try {
      const output = await fn(input);
      ctx.calls.push({ tool: name, input, output });
      collectWarnings(output, ctx.warnings);
      return forModel(output);
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      ctx.calls.push({ tool: name, input, output: null, error });
      return { error };
    }
  };
}

// ---------- run_sql guard ----------

const FORBIDDEN = /\b(insert|update|delete|drop|alter|create|replace|attach|detach|pragma|vacuum|reindex|begin|commit|rollback|savepoint)\b/i;

export function guardSql(sql: string): string {
  const s = sql.trim().replace(/;\s*$/, '');
  if (s.includes(';')) throw new Error('Only a single statement is allowed.');
  if (!/^(select|with)\b/i.test(s)) throw new Error('Only SELECT queries are allowed.');
  if (FORBIDDEN.test(s)) throw new Error('Query contains a forbidden keyword.');
  return `SELECT * FROM (${s}) LIMIT 200`;
}

// ---------- tool set ----------

export function buildTools(ctx: RunContext) {
  return {
    get_metrics: tool({
      description:
        'The main tool. Computes any registered metric for a period, optionally grouped/filtered/sorted, with maturity rules applied ' +
        '(recent days are trimmed per metric unless maturity says otherwise). Use compareTo to get changes between periods: never compute ' +
        'differences or percentages yourself. Returns rows, totals and meta.notes/meta.warnings that the answer must reflect. ' +
        `Metrics: ${Object.values(METRICS).map((m) => `${m.id} (${m.description})`).join('; ')}.`,
      inputSchema: GetMetricsInputSchema,
      execute: recorded(ctx, 'get_metrics', getMetrics),
    }),

    explain_change: tool({
      description:
        'Use for WHY questions and A-vs-B comparisons. over_time ("why did CAC go up yesterday/last week?"): checks whether the move is just ' +
        'immature data (nowcast + day-0 proxy), splits the change into funnel drivers and separates segment performance from budget-mix shifts. ' +
        'between_groups ("is TikTok cheaper than Meta?", "why is US CAC higher than MX?"): per-segment comparison, spend mix and a mix-adjusted ' +
        'value, flags segments where one group does not run. Prefer this over get_metrics for any "why" or "which is cheaper/better" question.',
      inputSchema: ExplainInputSchema,
      execute: recorded(ctx, 'explain_change', explainChange),
    }),

    creative_scorecard: tool({
      description:
        'New Creative Scorecard. For recently launched ads (default: first delivery in the last 21 days), gives a verdict vs sibling ads in the ' +
        'same ad set: winner (scale), underperformer (cut), keep_testing, too_early or not_delivering, using nowcasted subscriptions and a ' +
        'noise check. Use for "how is <ad> doing?", "is <creative> working?", "which new creatives should I scale/cut?". ' +
        'includeIncumbents=true also flags older live ads that are clearly worse than their siblings (for "what should I cut?").',
      inputSchema: ScorecardInputSchema,
      execute: recorded(ctx, 'creative_scorecard', creativeScorecard),
    }),

    list_entities: tool({
      description:
        'Lists account structure: campaigns, ad sets, ads (with launch date, status, creative type, concept) or markets (which channel runs ' +
        'in which country). Use to resolve names or answer structural questions ("what ad sets do we have in FR?", "when did X launch?").',
      inputSchema: z.object({
        kind: z.enum(['markets', 'campaigns', 'adsets', 'ads', 'concepts']),
        channel: z.string().optional(),
        country: z.string().optional(),
        adset: z.string().optional(),
        status: z.enum(['active', 'paused']).optional(),
      }),
      execute: recorded(ctx, 'list_entities', (i: { kind: string; channel?: string; country?: string; adset?: string; status?: string }) => {
        let ads = allAds();
        if (i.channel) ads = ads.filter((a) => resolveEntity('channel', i.channel!).includes(a.channel));
        if (i.country) ads = ads.filter((a) => resolveEntity('country', i.country!).includes(a.country));
        if (i.adset) ads = ads.filter((a) => resolveEntity('adset', i.adset!).includes(a.adset_id));
        const ch = (c: string) => CHANNEL_LABEL[c] ?? c;
        switch (i.kind) {
          case 'markets':
            return { markets: activeMarkets().map((m) => `${ch(m.channel)} ${m.country}`), note: 'There is no TikTok campaign in CA.' };
          case 'campaigns':
            return uniq(ads.map((a) => JSON.stringify({ campaign: a.campaign, channel: ch(a.channel), country: a.country })));
          case 'adsets':
            return uniq(
              ads
                .filter((a) => !i.status || a.adset_status === i.status)
                .map((a) => JSON.stringify({ adset: a.adset, channel: ch(a.channel), country: a.country, status: a.adset_status, daily_budget_usd: a.daily_budget_usd })),
            );
          case 'concepts': {
            const m = new Map<string, Set<string>>();
            for (const a of ads) m.set(a.concept, (m.get(a.concept) ?? new Set()).add(a.adset));
            return [...m.entries()].map(([concept, sets]) => ({ concept, adsets: [...sets] }));
          }
          default:
            return ads
              .filter((a) => !i.status || a.ad_status === i.status)
              .map((a) => ({
                ad: a.ad,
                concept: a.concept,
                adset: a.adset,
                channel: ch(a.channel),
                country: a.country,
                creative_type: a.creative_type,
                status: a.ad_status,
                first_delivery: a.first_day,
                last_delivery: a.last_day,
              }));
        }
      }),
    }),

    run_sql: tool({
      description:
        'LAST RESORT: read-only SQL (single SELECT, max 200 rows) for questions the other tools cannot express. Tables: ' +
        'campaigns(campaign_id, channel, name, country, objective, status, created_at), ad_sets(adset_id, campaign_id, name, audience_id, status, ' +
        'daily_budget_usd, created_at), ads(ad_id, adset_id, name, creative_type, status, created_at), ads_daily(date, ad_id, impressions, clicks, ' +
        'installs, trials, trial_conversions, subscriptions, spend_usd, d7_revenue_usd). channel values are lowercase (meta, tiktok). ' +
        'You must apply maturity rules yourself here (subs/CAC complete through 3 days before the last data day, trial conversions 4, D7 revenue 7).',
      inputSchema: z.object({ sql: z.string() }),
      execute: recorded(ctx, 'run_sql', ({ sql }: { sql: string }) => {
        const rows = queryAll(guardSql(sql));
        return { rows, rowCount: rows.length, truncated: rows.length === 200 };
      }),
    }),

    teach_term: tool({
      description:
        'Save a team vocabulary term when the user teaches one ("teach: …", "from now on X means …", "remember that X is …"). ' +
        'Glossary metrics (CAC, CPI, CTR, ROAS, cost per trial, trial→sub, spend, installs, trials, subscriptions) cannot be redefined: ' +
        'refuse and suggest a new name instead. Repeat the saved definition back to the user.',
      inputSchema: z.object({ term: z.string(), definition: z.string() }),
      execute: recorded(ctx, 'teach_term', ({ term, definition }: { term: string; definition: string }) => {
        if (isProtectedTerm(term)) {
          const same = matchingMetric(definition);
          return {
            saved: false,
            reason:
              `"${term}" is (or contains) a glossary metric with a fixed definition the whole team relies on, so it cannot be redefined or aliased. ` +
              (same ? `The definition given is already the metric "${same}"; tell the user to use that. ` : '') +
              'Do not save it under a variant name yourself; ask the user to pick a clearly different name if they still want a custom term.',
          };
        }
        const t = getStore().addTerm({ term: term.trim(), definition: definition.trim(), author: ctx.requester });
        ctx.taughtTermId = t.id;
        return { saved: true, id: t.id, term: t.term, definition: t.definition };
      }),
    }),

    escalate_to_analyst: tool({
      description:
        'Hand the question to the human analyst. Use when (a) the question needs data the warehouse does not have (LTV beyond D7, organic ' +
        'installs, retention/churn, competitor benchmarks, creative content, forecasts beyond the nowcast, budget planning), (b) the user ' +
        'explicitly asks for the analyst, or (c) you cannot answer reliably with the tools. Include your best partial answer as the draft. ' +
        'Do NOT escalate merely ambiguous wording: state an assumption and answer.',
      inputSchema: z.object({
        question: z.string(),
        reason: z.string().describe('Why the agent cannot answer this reliably'),
        draft: z.string().describe('What the agent can say now, for the analyst to build on'),
      }),
      execute: recorded(ctx, 'escalate_to_analyst', ({ question, reason, draft }: { question: string; reason: string; draft: string }) => {
        const e = getStore().addEscalation({ question, reason, agentDraft: draft, requester: ctx.requester });
        ctx.escalationId = e.id;
        return { ticket: e.id, status: 'sent to the analyst', tell_user: `Mention ticket #${e.id}; they can check it with ./ask ticket ${e.id}.` };
      }),
    }),
  };
}

const PROTECTED = ['cac', 'cpi', 'ctr', 'cpm', 'roas', 'd7 roas', 'cost per trial', 'trial to sub', 'trial→sub', 'trial-to-sub', 'spend', 'install', 'installs', 'trial', 'trials', 'subscription', 'subscriptions', 'trial conversion', 'd7 revenue'];

/** A term is protected if it is, or contains as a whole word, a glossary metric ("CAC", "CAC (custom)", "blended ROAS"). */
export function isProtectedTerm(term: string): boolean {
  const t = term.trim().toLowerCase().replace(/[“”"']/g, '');
  return PROTECTED.some((p) => t === p || new RegExp(`(^|[^a-z0-9])${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`).test(t));
}

/** "spend divided by installs" → "CPI", so the agent can point to the existing metric. */
function matchingMetric(definition: string): string | undefined {
  const d = definition.toLowerCase();
  const pairs: [RegExp, RegExp, string][] = [
    [/spend|cost/, /install/, 'CPI'],
    [/spend|cost/, /trial/, 'cost per trial'],
    [/spend|cost/, /subscri/, 'CAC'],
    [/revenue/, /spend/, 'D7 ROAS'],
    [/click/, /impression/, 'CTR'],
  ];
  return pairs.find(([a, b]) => a.test(d) && b.test(d))?.[2];
}

function uniq(jsonRows: string[]) {
  return [...new Set(jsonRows)].map((s) => JSON.parse(s) as unknown);
}

export type Tools = ReturnType<typeof buildTools>;
