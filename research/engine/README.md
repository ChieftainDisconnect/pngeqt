# Trading Strategy Engine (vendored)

The deterministic execution boundary shared by every strategy: given candles
and a strategy module exporting `proposeTrade(history)` (and an optional
`adjustOpenPosition(history, position, market?)`), it simulates a long-only
multi-symbol portfolio and reports capital, trades, and risk diagnostics.

Output schema: `trading-strategy-engine.v4`. Callers should reject unknown
schema versions rather than guess how to interpret fields.

## Why it lives here

This was previously a separate `trading-strategy-engine` checkout that had to
sit beside this repository, invoked as a subprocess. It is now vendored so the
repository is self-contained, and exposed as a library that callers import.

It sits under `research/` rather than `src/` because it is trading-domain
knowledge, and `src/` must stay domain-neutral.

## Execution policy (v4)

Aligned with the genetic-trader evaluator:

- Long-only entries; position management exclusively through the strategy's
  optional `adjustOpenPosition` export (stops tighten only, target may be
  replaced or cleared, `exit` exits at the next session's open).
- Competing proposals are ranked by reward/risk at the worst-case entry
  (`entry.max`), rounded to ten places half up, then by symbol; a `null`
  target ranks at 0. Only slots available at that close receive orders, and
  orders expire after the next universe session.
- Entry protection (0.25% stop distance, 1.05 reward/risk) is validated on
  both the full proposal and the actual slipped fill; invalid entries are
  skipped without moving protection levels.
- Fills and exits require positive volume; the raw fill clamps the open to the
  touched range, then adds adverse slippage.
- Exit priority: overdue deadline at open, gap stop at open, pending strategy
  exit at open, pending market risk-off exit at open, intraday stop, eligible target (never on an entry-day intraday
  fill), deadline at close. Entry day counts as day one; stops win ties.
- A final liquidation that cannot execute (absent or suspended final candle)
  fails the whole evaluation.
- Fixed risk per trade (default 1%); no risk sweep, no profiles, no ensemble.
- Optional `market_filter`: `none` (default), `trend` (close above the
  200-session benchmark mean), or `trend_volatility` (also requires trailing
  20-return realised volatility below the 90th percentile of the previous 252
  volatility observations). The current volatility is excluded from its own
  threshold. Gates use `market_index`; implied volatility remains an optional
  strategy feature and does not define this gate.
- `risk_off_action` defaults to `block_entries`: the close's regime gates
  next-session candidates, leaving existing positions alone. `exit_next_open`
  also marks positions for exit at the next observed positive-volume open.
  Suspension retains the exit even if the regime recovers before execution.
- Missing benchmark dates or insufficient warmup mean ineligible. Supply the
  full preceding benchmark history; independent windows retain that history.
- Missing/suspended stock bars carry the last observed portfolio mark.

`exposure` reports time invested (any exposure during a session, including
intraday round trips), cash days, mean cash percentage, turnover (both buys and
sells at slipped fills, excluding brokerage, divided by starting equity), market
blocked days, profit factor, maximum held sessions, symbol P&L and calendar-year
rows. Yearly returns compound along continuous equity; yearly turnover uses
that year's starting equity. `reporting_start` excludes strategy warmup from
these reports. Independent selection blocks have separate reports; their
yearly returns must not be compounded together. Diagnostics do not gate
qualification or change the score.

## Usage

```js
import { runPortfolioBacktest } from "../engine/index.mjs";

const result = await runPortfolioBacktest(context, {
  engineRoot: ".",
  side: "long",
  strategyPath: "research/trade-long/strategy.ts",
});
```

Callers may supply `context.timesfm_forecasts`, a symbol/date map of
`{ asOf, horizonDays: 10, predictedReturnPct }` records. The engine passes only
the current symbol's exact-date record as `market.timesfm` in the strategy's
optional second argument. It never carries forecasts forward or turns them
into trading rules. Omitting the map preserves the existing behavior.

A backtest is CPU-bound and fully synchronous once started, so running several
on the calling thread serialises them. Use the worker form for fold sweeps and
cap the concurrency yourself:

```js
import { runPortfolioBacktestInWorker } from "../engine/index.mjs";
```

`research/trade-long/walkforward.ts` does this, limiting concurrency to
`ENGINE_CONCURRENCY`.

## Files

- `index.mjs` / `index.d.mts` — public entry point and its typed contract.
- `portfolio-backtest.mjs` — the simulation.
- `worker-pool.mjs` / `backtest-worker.mjs` — run one backtest on a worker thread.
- `market-context.mjs` — aligns a market-index series to a symbol's candles.
- `market-regime.mjs` — past-only benchmark gate states (ShareAnalysis port).
- `exposure.mjs` — session exposure, cash, turnover and yearly diagnostics.
- `strategy-contract.ts` — CLI that validates a strategy's `proposeTrade` and
  optional `adjustOpenPosition` shape. Run via `pnpm run strategy:shared-contract`.
- `validation-portfolio.ts` — the separate raw-price/cash execution interface
  for registered validation campaigns (`cash-portfolio.v1`). It is not affected
  by this engine's versioning.

## Changing this code

The v4 change adds optional gates and exposure diagnostics, and carries the last
observed mark across absent/suspended bars. It invalidates v3 score comparisons.
Archive existing campaign state and retain all registrations, seals and holdout
journals before starting a fresh baseline; never delete evidence to migrate.
Engine versions and gate settings cannot be mixed within a campaign.

The v3 change invalidates v2 scores: long-only management via
`adjustOpenPosition`, reward/risk ranking (null target ranks at 0), slipped
-fill revalidation, positive-volume fills/exits, entry-day intraday target
refusal, overdue-at-open deadlines, hard-failing final liquidation, and removal
of the ensemble/profile machinery.

`validation-portfolio.ts` is the separate raw-price/cash execution interface for
registered validation campaigns (`cash-portfolio.v1`). Its versioned artifacts
cannot be ranked against this adjusted-price simulation.

Treat it as a frozen boundary. Every score recorded in this repository is
produced by a specific schema version; changing the numerics invalidates
comparisons against past results. If you must, bump `SCHEMA_VERSION` and say
so loudly.
