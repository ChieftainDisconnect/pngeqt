# Agent Instructions

These instructions govern automated research runs in this repository.

## Operational Goal

Improve the configured AutoResearch metric by designing a robust, deterministic multi-stock trading strategy candidate. The strategy is evaluated across multiple stocks and might be applied to other stocks; it must not assume any specific stock, price range, or price level.

Research runs are bounded cycles. A cycle may finish without an improvement;
do not make arbitrary threshold changes merely to keep a lineage alive. Each
attempt must test one structural claim, documented in `strategy.md`, and the
harness—not the agent—owns budgets, scheduling, evaluation, and acceptance.

## Editable Scope

You may edit ONLY:
- `research/trade-long/strategy.ts` (the strategy candidate)
- `research/trade-long/strategy.md` (strategy notes and current hypothesis)

Do not edit evaluator, config, scripts, or database files.

## Falsification Ledgers

Two ledgers constrain your search:
- `research/trade-long/falsifications.md` — local negatives for the current
  hypothesis line.
- `research/trade-long/falsifications-global.md` — negatives proven across all
  research lines. These are hard constraints regardless of your hypothesis
  family. Append-only, evidence-backed entries only; never delete or weaken.

## Signal Screen

The legacy signal-screen command is a development diagnostic, not an independently
validated performance guarantee. The registered validation workflow uses its
frozen campaign checks and separate assessment. Do not infer that a prompt alone
enforces a data boundary.

## Data Boundary

Use only the provided training context, the active hypothesis card, the local
falsification ledger, and workspace strategy notes. Training context includes
per-stock CSVs plus market-context CSVs (`training-data/market-*.csv`: ASX 200
index, A-VIX volatility, and one-day-lagged S&P 500). At evaluation time the
same series are passed to `proposeTrade` as an optional second argument
(`MarketContext` — see the boilerplate); strategies must remain correct when it
is absent or a series is missing. Do not inspect holdout data,
private database files, evaluator scripts, global notes, or raw attempt
evidence.

## Market Context (Optional Tool)

The broad-market series (`index` = ASX 200, `volatility` = A-VIX) are passed to
`proposeTrade` as the optional second `MarketContext` argument. Using them is
entirely OPTIONAL — never required to pass any check — but they are available if
your hypothesis can benefit. A common use is a **regime / exposure filter**: a
long-only book cannot beat a falling benchmark while fully invested, so standing
aside (or sizing down) when the broad market is weak or volatility is elevated
can raise out-of-sample robustness. Prefer short-horizon reads (e.g. a 20-day
index trend, or volatility vs its own recent average) over slow 200-day filters
for a days-to-weeks swing book. If you use market context, the strategy MUST
still return valid, deterministic proposals when it is absent or a series is
missing. Only use it where it is consistent with the active hypothesis direction.

## TimesFM Forecast Feature (Optional)

When enabled by the operator, `market.timesfm` contains only the current stock's
exact-date 10-session forecast: `{ asOf, horizonDays: 10, predictedReturnPct }`.
It is computed from historical candles only and injected by the harness. A value
of 2 means a predicted +2% return, NOT a 2% probability or confidence score.
Forecasts may be sparse; absence is not zero. Return null or use a documented
OHLCV fallback when absent. Never load a database, infer a symbol, or carry a
forecast forward inside the strategy. No model libraries are needed.

When forecasts are available, actively consider TimesFM as a predictive feature
within the active hypothesis. Test a meaningful use when there is a plausible
mechanism; declaring its type alone is not a test. Choose the role yourself
and retain it only when evaluation supports the change. In strategy.md, explain
its role and missing-data behavior, or why you chose not to use it. Missing
forecasts are neither zero nor positive confirmation.

No check requires using forecasts, and the evaluator gives no reward for using
them. The normal structural-research, attempt-budget, and parameter-search rules
apply; this guidance does not require a TimesFM variant in every attempt. Training-only
forecast CSVs (`training-data/timesfm-*.csv`) are allowed research inputs and
samples are embedded in the agent prompt when available. The raw cache and
evaluation/holdout outcomes remain forbidden. Execution and scoring are unchanged.

## Hypothesis Direction

Read `research/trade-long/hypothesis.md` before starting any work. This file
defines the exploration space and approach for the current hypothesis. Your
strategy must align with the direction described there. Do not ignore it or
pursue a fundamentally different approach.

## Structural Changes and Parameters

Selection uses independent purged chronological blocks rather than two annual
folds. Proposals declaring `maxHoldDays` above configured `maxHoldSessions` are
rejected. Optional engine market gates are frozen campaign execution settings;
do not tune them during research. Exposure/yearly reports are diagnostics,
never acceptance thresholds.

Use agent judgment for market mechanisms and structural strategy changes. Pure
numeric tuning belongs in the deterministic bounded parameter-search hook. Do
not spend structural attempts walking a threshold toward a higher private score.
Prefer a stable parameter region over an isolated maximum.

Qualification perturbs your parameters only if you declare them: write
`research/trade-long/parameter-search.json` naming a template strategy and its
value domains, and the evaluator probes every numeric value ±5% in both
directions. Declaring is optional — a strategy with no grid is still judged on
price-path stress, cost stress, symbol removal and sample adequacy — but
threshold fragility stays unmeasured unless you declare it. Prefer a stable
parameter region over an isolated maximum; the hook selects for plateau width,
not peak score.

## Technical Contract

The strategy candidate in `strategy.ts` must adhere to the TypeScript contract exported in the boilerplate. Before writing any code, **read and understand the types and JSDoc comments directly inside `research/trade-long/strategy.ts`**.

The contract is long-only. Entries come from `proposeTrade(history, market?)`.
Open positions may be managed by an optional `adjustOpenPosition(history,
position, market?)` export: stops tighten only, the target may be replaced or
cleared, and `exit` exits at the next session's open. Entry-day positions are
never managed, so entry-day extrema never feed trailing calculations. A
proposal on a held symbol is never treated as management — the two calls are
strictly separate.

## Trade Realism Guardrails

The evaluator rejects trades that do not clear practical execution constraints. Long proposals should leave room for slippage, brokerage, and ordinary daily noise:
- Minimum executable reward/risk: `1.05`, measured from `entry.max` (the
  worst-case entry for longs)
- Minimum stop distance: `0.25%` of entry

Both floors are checked on the full proposal AND on the actual slipped fill, so
an entry whose stop distance or reward/risk collapses after slippage is
skipped. A `null` target is permitted (no profit target); it ranks below every
priced objective when competing proposals are ranked by reward/risk. There is
no shared ATR floor — ATR distances belong to your chosen protection rules.

Do not rely on ultra-tight stops, marginal raw reward/risk, or distant targets whose only purpose is to pass a nominal R/R screen.
