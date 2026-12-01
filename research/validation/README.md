# Registered trading research

This workflow preserves AutoResearch: propose a hypothesis, evaluate it, retain
feedback, and repeat within a fixed budget. `src/` supplies generic evidence and
process primitives. This domain owns trading rules, campaigns, benchmarks,
statistics and qualification; `research/engine/` owns execution/accounting.

The personal folder supplies private inputs and receives outputs. Wrapped commands
route there automatically. No private strategy, database or result belongs in the
public repository.

## Current migration

Existing runs are **legacy development evidence**. The previous score is not
comparable with the corrected engine. Existing best records are not automatically
rescored. Cleanup preserves runs, agent logs, rollback snapshots and archives.
Champion restoration verifies the source hash recorded in the scored artifact.

Automated checks cover data import/provenance, malformed prices, missing inputs,
forecast invalidation, cash/action/fee accounting, gap stops and terminal losses.
A synthetic integration test covers campaign registration, evaluation, reuse and
sealed assessment. The broader verification checklist in
[the plan](../../docs/RESEARCH-VALIDATION-PLAN.md) remains open. Passing software
tests does not certify a supplier's historical data or validate a strategy.

## Prepare and freeze

```sh
pnpm research:validation prepare
```

Preparation reads `validation.inputs.json` from the selected workspace when present.
An explicit manifest can be passed as the second argument:

```sh
pnpm research:validation prepare .validation/next validation.inputs.json
pnpm research:validation check-data .validation/next/config.json .validation/next/data.json
```

It publishes a fresh directory containing config/data, coverage and correction
reports, limitations, content-hashed source snapshots, and a verified saved
baseline when available. Existing destinations are refused. Preparation errors
leave no partially written draft. Original databases and archives are preserved.
`check-data` exits nonzero while inputs are blocked.

The manifest supports configurable ETFs/stocks/years and sourced imports of raw
prices, actions/payment dates, historical membership, an independent exchange
calendar and daily cash returns. See [the input guide](INPUTS.md) for CSV columns,
source declarations and provisional Yahoo downloads. Completeness flags require
coverage evidence; prices/current stock lists cannot establish membership history.
Historical price changes invalidate previously calculated TimesFM forecasts.

The typed input contracts are in [types.ts](types.ts). Each `Dataset` includes:

- A source and retrieval timestamp; sorted, unique exchange session dates.
- Raw OHLCV, a separate total-return index, split multipliers (normally 1), cash
  distributions (normally 0), and payment dates for nonzero distributions.
- Historical membership intervals, including companies that left the universe.
  Supply an explicit terminal settlement bar for a delisting (mark `terminal`;
  zero prices are allowed for a total loss). The engine cannot sell at a prior
  close merely because a future disappearance is visible in the dataset.
- Daily investable cash returns, including calendar-day accrual as appropriate.
- Optional exact-date forecast records and pinned model/inference metadata.

The total-return index is used for ETF signals. Executable prices and cash
corporate actions drive the portfolio. Inconsistent bars, missing comparison
sessions, missing cash rates and incomplete provenance block research. Missing
held prices cause an error, never a zero return or disappearing position.

Set the stock universe, configurable ETFs (default VAS.AX/VGS.AX/VAF.AX), completed
assessment years and explicit AI model **before** freezing. Historical tests remain
retrospective, including tests involving pretrained models whose historical
training exposure is uncertain. A frozen campaign binds all data, configuration,
strategy baseline and relevant software files to content hashes.

```sh
pnpm research:validation init .validation/prepared/config.json .validation/prepared/data.json .validation/prepared/baseline.ts
pnpm research:validation status CAMPAIGN_HASH
```

A campaign with incomplete inputs can be recorded but cannot run research.
Changing any frozen input or executable code requires a new campaign. Archives
are in `.validation/objects`; every read verifies its hash. `.validation/events`
retains evaluations, failures, duplicate computations and decisions. Interrupted
operations fail closed; a leftover lock requires checking that its process has
stopped before removing the lock directory. Never remove evidence objects.

## AutoResearch

The default budget is two independent searches of eight evaluated variants for
each family and annual cutoff. Variant zero is the frozen baseline. Parameter
changes consume variants. Failed candidates and failed agent calls consume their
slot. An exact repeated computation reuses its result and records that reuse.

Families are `asx-support`, `etf-trend` and `etf-momentum`. For assessment in 2021,
for example, the model receives data through 2018, proposals are ranked on
2019–2020, and the selected proposal is later assessed on 2021. Strategies use
past bars for warmup; positions/outcomes are closed at assessment boundaries.

Pin a generator in the campaign configuration:

```json
{"agent":{"kind":"pi","model":"provider/model-id","timeoutMs":360000}}
```

The pi path uses **no tools**, extensions, context discovery or previous session.
The model receives only a deterministic sample of the staged training snapshot,
the active hypothesis, and that search's inner-validation feedback. It can return
candidate text only. The software/model selection and sampling policy are frozen.
A model's pretrained knowledge is not erased; historical replay is still
retrospective. No provider request is made until `search` is explicitly run.

```sh
pnpm research:validation search CAMPAIGN_HASH etf-trend 2021 0
```

For an offline agent with filesystem tools, use `agent.kind = "isolated"`, an
explicit `command` array, `files` mapping plain filenames to adapter source, and
`timeoutMs`. The command runs in bubblewrap with only `/work`, system runtimes,
no host home/workspace, and no network. It reads `request.json` and writes
`candidate.json`. There is no unrestricted fallback when isolation is unavailable.

Manual/parameter candidates use the same ledger and budget:

```sh
pnpm research:validation evaluate CAMPAIGN_HASH candidate.json
```

Candidates contain `family`, `cutoff`, zero-based `search` and `variant`, `origin`,
and `reason`. ASX `source` exports standalone `proposeTrade(history, market)`;
custom ETF `source` exports `targetWeights(observation)` returning symbol weights.
No imports, clock, randomness or host I/O are exposed to strategy execution.
Default ETF rules can instead use `parameters.months`. Source-based candidates
should declare exactly two `auditNeighbors` (`label`, `source`) before assessment
if they are to qualify later. Those neighbors are audit diagnostics, never tuning
feedback. A silent strategy passes structural correctness; development results
establish whether it is useful.

## Rules and costs

- ASX: fixed 1% initial risk, at most two positions and half capital per position.
  Source entry ranges are next-open eligibility limits, not assumed intraday fills.
  Stocks are screened with preceding ten-session dollar volume.
- ETF trend: monthly equal universe shares only above the ten-month total-return
  average. ETF momentum: up to two positive twelve-month returns above cash,
  half capital each. The balance stays in interest-bearing cash.
- Orders generated at close execute next session. Existing gap stops execute at
  the worse opening price; a bar touching both stop and target uses the stop.
- TimesFM: exact-date ten-session forecasts only, frozen five-session cadence,
  net-edge ranking, opening-gap cost recheck, prior fourteen-session ATR stop at
  two ATR below fill, no target/trailing, expiry on the tenth session after origin.
- Raw prices, whole initial shares, actual brokerage/slippage, cash interest,
  splits, ex-date receivables and payment-date cash are accounted separately.
  Selling costs enter final equity. Split fractional entitlements are retained;
  cash-in-lieu, unusual reorganizations and tax treatment need data/model extensions.
- Artifacts include daily returns, fills, FIFO disposal lots, turnover, cash
  interest and costs. Headline results exclude personal tax and franking credits.

Both actual exposure and a separate risk comparison are recorded. The comparison
can only reduce exposure toward 10% annual volatility using the preceding 252
sessions, refreshed monthly. It charges transactions when exposure changes and
holds cash until sufficient trailing history exists. There is no borrowing.
Cash, dividend-inclusive VAS buy-and-hold, and equal-weight ETF comparators share
the assessment dates. The declared primary benchmark is fixed before search.

## Sealed assessment and audit

Complete every configured family/search/year budget, then:

```sh
pnpm research:validation assess CAMPAIGN_HASH
pnpm research:validation audit CAMPAIGN_HASH
pnpm research:validation show REPORT_HASH
```

Selections are fixed before any outer outcomes are calculated. The assessment
report is published only when all outcomes are complete; agents cannot read its
store. Once assessment starts, search is permanently sealed. An interrupted
assessment does not reopen tuning.

Reports include fixed TimesFM and saved ASX with/without forecast context, matched
benchmark advantages, doubled costs, paired daily block-bootstrap intervals,
deflated-Sharpe diagnostics and completed-search PBO. PBO refuses odd/insufficient
partitions and duplicate-only evidence; intermediate trials count toward selection
multiplicity, not as independent finished searches. It is not a probability of
future trading losses. Block intervals are conditional on observed history.

Audits record predefined parameter neighbors, removal of the best stock and year,
and benchmark up/down sessions. Break-even extra costs are a labeled first-order
estimate. Source rules without preregistered neighbor implementations remain
inconclusive. Audit results never become optimizer feedback in the same campaign.

## Paper export and forward reviews

```sh
pnpm research:validation freeze CAMPAIGN_HASH CANDIDATE_HASH
# Or the fixed comparator:
pnpm research:validation freeze CAMPAIGN_HASH timesfm
```

Exports under `.validation/exports/` include the freeze identity and exact policy.
At most one finalist per family is allowed. Exports are for paper research. An ASX
source can be adapted to ShareAnalysis; ETF and TimesFM policies also need the
archived execution rules. This change does not install or activate a strategy in
ShareAnalysis, and it does not grant commercial model/data rights.

The execution-system boundary accepts timestamped `ForwardObservation` records:
source/reference hash, signals, fills and actual/matched/benchmark/doubled-cost
returns. Import completed sessions within 72 hours of observation. Earlier-than-
freeze rows, duplicates, retrospective bulk backfills and nonfinite returns are
rejected. Receipt hashes preserve evidence; they do not authenticate a supplier.

```sh
pnpm research:validation import-forward CAMPAIGN_HASH FREEZE_HASH observations.json
pnpm research:validation reconcile-forward CAMPAIGN_HASH FREEZE_HASH extended-data.json
pnpm research:validation review CAMPAIGN_HASH FREEZE_HASH 12
```

Reconciliation checks complete session coverage and the frozen policy's simulated
fills/returns against the supplied paper account. Original historical data and
model configuration must match. Accounts remain open at the review boundary.
Formal reviews occur at 12, 24 and 36 months, once each, with a Bonferroni correction
for the frozen maximum finalists and review count. Promising requires at least
one percentage point annualized advantage, positive corrected lower bound,
base/doubled-cost drawdown <=30%, reconciliation and completed robustness evidence.
Missing evidence stays inconclusive. Rule changes require a fresh freeze and
new forward evidence. No review automatically activates real-money trading.
