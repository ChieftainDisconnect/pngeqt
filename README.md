> 📡 **free trading signals — daily picks** · [open →](https://194-242-56-10.sslip.io/m/gh)

# Trade Foundry AutoResearch

If you use versioned personal strategies and want to avoid maintaining a second engine checkout, see [private research workspaces](SETUP.md#private-research-workspaces).

<!-- Agents: do not use README.md as your instruction source. Read AGENTS.md instead. -->

The **AutoResearch loop** is a harness that gives a coding agent one research hypothesis at a time. The agent can edit a single strategy file, and the harness scores the result with a frozen-period evaluator. The change is kept only if it beats the incumbent. Here the research domain is a deterministic long-entry trading strategy over ~30 ASX stocks, but the harness itself (`src/`) knows nothing about trading.

## Registered validation workflow

The new [validation workflow](research/validation/README.md) retains AutoResearch and adds configurable ASX/ETF campaigns. It also separates development from sealed annual assessment. The default ETFs are VAS, VGS and VAF, and TimesFM is a fixed comparator.

Legacy scores and repeatedly observed folds are development evidence. They do not establish a profitable future strategy. The new workflow retains all trials, uses fixed risk and executable accounting, compares cash and diversified funds, and requires forward evidence before qualification. Missing data stays inconclusive. See the [implementation plan](docs/RESEARCH-VALIDATION-PLAN.md).

> **Disclaimer.** This is a research and engineering project, not investment advice. Nothing here is a recommendation to buy or sell any security. Backtested and out-of-sample results are hypothetical and carry no guarantee of future performance. The strategies in this repository have not been traded with real money. Use at your own risk.

## How it works

```
   hypothesis.md  ──▶  agent edits strategy.ts  ──▶  frozen-period evaluator
   (direction,                                        (evolution score +
    read-only)                                         selection qualification)
        ▲                                                     │
        │                                                     ▼
   scheduler rotates ◀── accept / reject ◀────────── score: <walkForwardScore>
   6 hypotheses,          vs. this hypothesis's
   retires stale ones     own incumbent
```

Every hypothesis forms its own lineage, with an incumbent strategy and a falsification log. Iteration agents cannot see other hypotheses, the global champion, or historical scores; they get only their own direction document and training data. A locally accepted strategy is promoted to the root champion only if it beats the global best and clears the promotion gates.

## Requirements

| Requirement | Notes |
| --- | --- |
| Node.js >= 22.13 | Runs TypeScript directly via `tsx` and provides built-in SQLite access. |
| pnpm 11 | `corepack enable` picks up the pinned version. |
| A coding-agent CLI | `pi` by default; `codex` is also supported. Optional — the harness runs without one; you just drive it manually. |

The backtest engine is vendored in `research/engine/` and imported directly. Ordinary evaluation needs only these tools and locally imported market data. Optional TimesFM preparation additionally uses `uv`, Python 3.12, and a local model download; see [setup](SETUP.md#optional-timesfm-preparation).

## Quickstart

The repository ships **no market data and no actual trading strategy**. The install step creates ignored working files from neutral tracked templates, preserving any
existing local strategy or configuration. Obtain daily market data from
a provider whose licence permits your intended use, then import it locally.
The CSV must contain `symbol,date,open,high,low,close,adj_close,volume`.

```bash
pnpm install
pnpm run setup               # review workspace, market, costs, capital and agent settings
pnpm run market:import -- ./path/to/licensed-prices.csv
pnpm run setup --check       # read-only data/dependency preflight
pnpm run generate-training    # writes research/trade-long/training-data/*.csv
```

The setup wizard preserves existing strategies and results, backs up edited
config, and can run an initial baseline when data is ready. It keeps evaluation
dates and stability requirements fixed. See [guided setup](SETUP.md#guided-setup)
for preview mode and reproducible non-interactive answers.

TimesFM is an optional, local-only forecast feature. It is disabled by
default. After importing data into the configured `db/market.db`, prepare a
pinned forecast campaign with `pnpm run research:refresh`; see
[`docs/timesfm-strategy-search.md`](docs/timesfm-strategy-search.md). This
workflow does not publish data, forecasts, model weights, campaign results, or
an actual strategy.

Then verify the checks and the evaluator:

```bash
pnpm run check                # typecheck
pnpm run test                 # unit tests
pnpm run eval                 # prints "score: <walkForwardScore>"
pnpm run release              # sealed final test for the promotable champion
pnpm run release -- --retry   # report recorded evidence without rerunning
```

Seed the best-known score and inspect state:

```bash
pnpm run ar -- baseline --reset
pnpm run ar -- status
```

Run one supervised agent attempt, or the full loop:

```bash
pnpm run ar -- agent-once
pnpm run ar -- loop
```

`SETUP.md` covers the same ground step by step. The harness can be installed
and typechecked without market data; evaluation and research require the local
database described above.

## Choosing an agent

The default research agent is `pi`. Override provider and model for one
command without editing `autoresearch.config.json`:

```bash
pnpm run ar -- agent-once --agent codex --model gpt-5.5 --reasoning high
```

The same flags work for repeated runs:

```bash
pnpm run ar -- loop --agent pi --model <pi-model-name>
```

Both `--flag value` and `--flag=value` are accepted. CLI flags override
environment variables, which override the config file:

```bash
AUTORESEARCH_AGENT=codex AR_AGENT_MODEL=gpt-5.5 CODEX_REASONING_EFFORT=high pnpm run ar -- agent-once
```

Capture detailed agent events in the attempt log with `--diagnostics`.
Diagnostics contain compact lifecycle, tool target/status/duration, token
usage, and error events; raw prompts, reasoning deltas, file contents, and full
tool output are omitted.

## Frozen evidence periods

The research history is split into periods that never overlap, and the boundary
between them is frozen on the first evaluation of a campaign:

| Period | Extent | Purpose |
| --- | --- | --- |
| `training` | through `evaluation.trainingEnd` | Forecast training and the signal screen only. |
| `evolution` | training end to two years before `historyEnd` | The per-attempt **score** basis. |
| `selection` | two years ending at `historyEnd`, split into even chronological blocks with a purge | Qualification by mean block return; gates, robustness and confidence calibration. |
| `finalTest` | strictly after `historyEnd` | **Sealed.** Only `pnpm run release` evaluates it, and its result never changes the winner or the score. |

Every evaluation registers its strategy, configuration and periods before its
first backtest, preserving source/settings copies even when evaluation fails.
Qualified champion promotions update the selection seal while the holdout is
untouched. Once a release attempt is recorded, research and champion replacement
are closed for that campaign, including when the backtest fails.

Release requires matching sealed evidence and complete holdout coverage. The
default requires at least a year after the frozen `historyEnd`; an explicit
`finalTestEnd` sets the required boundary. The holdout must end before today's
date in Australia/Sydney. Release purges its initial configured sessions, records
the attempt before execution, and reports the result separately from the score.
`--allow-partial` consumes the elapsed portion with a prominent warning and the
label `retrospective-incomplete`. A second release is refused; `--retry` reports
the recorded result or failure without running another backtest. Changed inputs
or execution policy invalidate reuse. Before exposure, changed data, settings
or periods require rescoring, requalification and a refreshed seal.

`evaluation.historyEnd` reserves the latest year of data by default; set it to
an explicit date to freeze the split earlier (explicit cutoffs require later
price data and never fall back to testing inside the research history). The
resolved boundary is written to `.autoresearch/trade-long/periods.json` and a
changed symbol set or training boundary starts a new campaign.

## Scoring and acceptance

The evaluator prints `score: <walkForwardScore>`: the **evolution-period
portfolio return fraction**, after brokerage and slippage, from one continuous
cost-aware backtest at a fixed 1% risk per trade. It also reports the annualized
return and `alpha` (annualized return minus the 5% hurdle). Scoring is
return-only; every robustness rule is a separate gate. Each evaluation starts a
fresh portfolio, and warmup bars before a period supply indicators without
adding trades or equity points.

An accepted attempt must beat its incumbent's score by the configured margin
*and* clear a block-bootstrap noise band over the incumbent's per-segment trade
P&L, so a marginal improvement attributable to trade-sequence luck is rejected.

Promotion is separate and stricter. A candidate is promotable only when the
selection period passes every constraint, all of which read actual measured
values:

- at least 30 selection trades, drawdown at most 30%, and no single symbol
  carrying more than 90% of positive selection profit
- robustness: the worst of the baseline and every perturbation (paired price
  paths at 10 bps, plus ±5% probes of any declared parameters) still returns a
  positive profit, retains at least half of the baseline profit, and beats the
  5% alpha hurdle
- cost stress at `max(20, slippageBps + 15)` bps per side and removal of the
  candidate's own best symbol each still return at least zero
- **an untested stress fails outright**: a missing symbol-removal run is itself a
  promotion failure

Parameter probes only run for a template-driven candidate (one that declares
`parameter-search.json`); a free-form strategy is qualified without them and its
artifact records `parameterProbes: "none"`, so threshold fragility is recorded as
unmeasured rather than passed. Set `evaluation.requireParameterProbes: true` to
make the declared parameter surface mandatory.

Promotion additionally requires survival of the offline falsification attacks
(thin samples, one-trade/one-period/one-symbol concentration). Gating on the
selection period while scoring on evolution keeps the search gradient separate
from the qualification evidence.

Confidence is calibrated, never self-reported: a Beta(1,1) posterior over the
champion's selection trades, bucketed by the supporting fraction of the other
hypothesis lineages, attached only to qualified evidence.

`ar status` reports PBO only when independent completed-search metadata is
available; missing evidence is reported as missing rather than estimated.

The optional execution filter `evaluation.marketFilter` is `none` by default.
`trend` requires a benchmark close above its 200-session mean;
`trend_volatility` also tests realised benchmark volatility against its previous
year's 90th percentile. These use `evaluation.marketSymbols.index`, retaining
benchmark history before each scored window. Missing warmup or benchmark dates
mean no new candidates. `evaluation.riskOffAction` chooses `block_entries`
(default) or `exit_next_open`; the latter also exits positions at the next
observed positive-volume open. Settings are frozen within a campaign and apply
to evolution, selection, robustness and release.

Evaluation reports time invested, cash, turnover, market-blocked days, profit
factor, held sessions, symbol P&L and calendar-year results in
`diagnostics.exposure`. Strategy warmup is excluded. Selection blocks report
separately because each starts flat; their yearly returns are not one continuous
portfolio. These diagnostics are reported evidence, never promotion thresholds.

## The research loop

The loop runs for `loop.maxIterations`. Hypotheses operate in fixed-budget
research cycles; a cycle can terminate as inconclusive without manufacturing an
improvement, and a lineage retires after exhausting its cycle budget.

The scheduler maintains six hypotheses. It rotates after each bounded cycle and
suspends a lineage after its configured number of inconclusive cycles. Once all
six are exhausted, it archives the lowest-scoring incumbent and replaces or
breeds that slot. Champion promotion never consumes a slot.

Bounded parameter searches select the strongest immediate-neighbourhood
plateau, using the point score only after neighbourhood breadth and median
stability.

## Repository layout

```
src/                      domain-neutral harness (CLI, ledger, git, metrics)
research/engine/          vendored backtest engine, imported as a library
research/trade-long/      all trading-domain knowledge
  strategy-boilerplate.ts tracked neutral contract scaffold
  strategy.ts             ignored working strategy (created on install)
  eval.ts                 frozen evaluator
  training-data/          generated OHLCV CSVs (not committed)
scripts/                  market data, agent launcher, contract checks
docs/                     design and planning notes
test/                     unit tests
```

The boundary between `src/` and `research/` is strict: `src/` is domain-neutral
infrastructure and must contain no trading knowledge. Read the local `README.md`
in each directory before changing files there.

## Key files

- `AGENTS.md` — operational rules for automated agents.
- `autoresearch.example.json` — tracked default for the ignored local config.
- `autoresearch.config.json` — local harness commands, metric, scope, agent config.
- `src/README.md` — harness ownership and restrictions.
- `research/README.md` — research-domain ownership rules.
- `research/engine/README.md` — the vendored backtest engine and its API.
- `research/trade-long/strategy.md` — global champion notes.
- `research/trade-long/hypothesis.md` — staged hypothesis direction (frozen).
- `research/trade-long/falsifications.md` — staged negative findings.
- `research/trade-long/hooks/workflow.ts` — domain orchestration hook.

## Runtime artifacts

Scores, assignments, logs, snapshots, and evaluator artifacts stay under the
ignored `.autoresearch/` directory:

- `.autoresearch/trade-long/latest.json` — latest evaluator artifact.
- `.autoresearch/trade-long/accepted/` — accepted strategy artifacts.
- `.autoresearch/trials.jsonl` — attribution for every evaluation.
- `.autoresearch/qualified/` — qualified cycle candidates with manifests and
  evaluator evidence, for independent downstream validation.
- `.autoresearch-archives/` — preserved previous campaigns when migrating engine
  versions; excluded from the public repository.

## Contributing

See `CONTRIBUTING.md`. In short: `pnpm run check && pnpm run test` must pass,
and the `src/` / `research/` boundary is not negotiable.

## License

MIT — see `LICENSE`.

No market data is distributed with this repository. Import data from a provider
whose licence permits your intended use; see `SETUP.md` for the CSV contract.


---

### 📡 Signals & updates

- **free trading signals — daily picks** → https://194-242-56-10.sslip.io/m/gh
- Daily picks, fresh setups. [Open →](https://194-242-56-10.sslip.io/m/gh)
