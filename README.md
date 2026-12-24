# Marketing Ops Agent

An AI agent that answers a marketing team's questions about ad performance. It picks the right
analysis, checks every number in its answer against a query result before showing it, and hands the
question to a human analyst when the data can't answer it.

TypeScript · Gemini (AI SDK) · SQLite · plain HTML/JS UI · 55 tests that run without a model

> **All data here is synthetic.** [`scripts/make-data.ts`](scripts/make-data.ts) generates a
> fictional language-learning app's ad account. The project began as a take-home exercise; this
> version contains none of the original data or materials.

![Creatives page](docs/screenshots/creatives.png)

## The two traps it is built around

Real ad data makes simple answers wrong in two ways, and the synthetic data has both.

**1. Recent days are unfinished.** Trials last 3 days and are booked on the install day. On the demo
data, yesterday's cost per subscriber (CAC) reads **$134.23** against **$28.52** last week. Nothing
happened: the subscriptions just haven't arrived. The agent projects the final value (**$27.37**, 80%
range $26.04–$28.84) and says so.

**2. Blended numbers hide mix.** TikTok looks cheaper than Meta (**$22.62** vs **$34.79**), but 73% of
its spend is in Mexico, where every subscriber is cheap. Country by country, Meta is cheaper in all
three shared markets.

## How it works

```mermaid
flowchart LR
  Q["Question"] --> A["Agent loop<br/>(Gemini)"]
  A -- "picks a tool" --> T["Analytics tools<br/>(TypeScript)"]
  T -- "SQL" --> D[("SQLite")]
  T -- "numbers + warnings" --> A
  A -- "draft" --> V{"Grounding<br/>check"}
  V -- "pass" --> R["Answer"]
  V -- "fail" --> F["One repair turn"]
  F -- "pass" --> R
  F -- "fail" --> E["Answer with caveat<br/>+ analyst ticket"]
```

- **The model never does arithmetic.** It chooses a tool and a period such as "last week". Code
  resolves the dates, applies each metric's rules and computes the numbers.
- **Every answer is checked** ([`verify.ts`](src/core/agent/verify.ts)). Each number must appear in a
  tool result, and each caveat a tool raised must be mentioned. If not, the model gets one repair turn
  that names the exact problem.
- **Known limit:** the check is not semantic. It catches invented numbers and dropped caveats, but not
  a correct number attached to the wrong row.

| Tool | Used for |
| --- | --- |
| `get_metrics` | any metric, breakdown and period, with comparisons |
| `explain_change` | "why did X move?" and "is A better than B?" |
| `creative_scorecard` | which new ads to scale, cut or leave running |
| `list_entities` | account structure and names |
| `run_sql` | last resort: one read-only `SELECT`, 200 rows at most |
| `teach_term` | team vocabulary; core metrics can't be redefined |
| `escalate_to_analyst` | questions the data can't answer |

## Features

- **Creative scorecard.** Compares each new ad with the other ads in its ad set, using projected
  subscriptions and a Bayesian check, so a handful of early sales isn't mistaken for a winner.
- **Why analysis.** Tells real changes from late data, splits a change into funnel steps, and
  separates performance from budget mix.
- **Analyst handoff that teaches the agent.** Unanswerable questions become tickets with a draft. An
  approved answer is reused later, quoted with its source.
- **Also:** follow-up questions, a morning digest, and a usage page with verification and handoff rates.

## Run it

Needs Node 22.13 or newer.

```bash
npm install
cp .env.example .env      # add GEMINI_API_KEY (aistudio.google.com/apikey)
npm run ui                # http://localhost:3000
./ask "Which channel gives us cheaper subscribers?"
```

These work without an API key:

```bash
npm test                  # 55 tests
./ask scorecard           # the creative scorecard
npm run backtest          # projection accuracy
npm run data              # regenerate the synthetic warehouse
```

Other settings (model, fallback model, password, rate limit) are in [`.env.example`](.env.example).
If you deploy the UI, set `DEMO_PASSWORD`: every question uses your model quota.

## Testing

- **Unit tests** compare the tools with independent SQL, check that both traps are caught, and run the
  agent loop (tool call → check → repair → escalate) against a scripted mock model.
- **Projection backtest** on the synthetic data, predicting final subscriptions from day-0 data only:
  2.2% average error in total and 9.1% per ad set. Without the projection, a dashboard is off by 83%
  the next morning.
- **End-to-end evals:** `npm run eval` runs 16 cases against the live model. It needs your own key, and
  no results for this dataset are published here yet.

## Layout

```
src/core/domain/      metrics, periods, data maturity, names
src/core/analytics/   queries, projection, why analysis, scorecard, digest
src/core/agent/       prompt, tools, grounding check, agent loop
src/server.ts         web UI and JSON API (no framework)
src/cli.ts            ./ask
evals/ tests/ scripts/
```

## Limits

- It recommends; it can't change budgets or pause ads.
- Tickets and taught terms are stored in local JSON files, so they reset on hosts without a disk.
- Synthetic data is cleaner than a real ad account, so treat the accuracy numbers as a sanity check.

