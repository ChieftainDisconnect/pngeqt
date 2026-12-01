# Research validation implementation plan

Approved scope: ASX plus alternatives, preserving AutoResearch and the separation
between the generic `src/` harness and trading policy in research/hooks/scripts.
The personal repository is a workspace, not another application.

## Objective and frozen defaults

Seek higher net returns than diversified investing at comparable risk. Disqualify
simulated drawdown above 30%, including doubled execution costs. Headline returns
are before personal tax. Default configurable ETF universe: VAS.AX, VGS.AX, VAF.AX;
freeze it before a campaign starts. Initial capital $10,000, 1% risk per ASX trade,
two positions, $3 and 5 basis points per side, no leverage.

## Phases and exit criteria

| Phase | Status | Exit criterion |
|---|---|---|
| 1. Evidence and identity | In progress | Immutable campaign/candidate inputs; verified restoration/export; all trials retained; legacy snapshot |
| 2. Simulation | In progress | Executable stops, accounting, fixed sizing, deterministic ties, daily block resampling, version separation |
| 3. Data and benchmarks | In progress | Raw/adjusted separation, provenance and historical membership, aligned benchmarks, costed risk comparisons |
| 4. Search separation | In progress | Frozen budgets and hypotheses; annual nested replay; physically isolated development inputs; sealed assessment |
| 5. Statistical audit | In progress | Comparable completed searches for PBO; DSR and paired blocks; predefined robustness and missing-evidence handling |
| 6. Strategies and forward workflow | In progress | Bounded ASX/ETF research, fixed TimesFM comparator, verified exports and timestamped forward evidence |

### 1. Evidence

Snapshot private research as legacy development evidence. Bind strategy, engine,
config, data and optional model hashes. Count failures, manual variants, parameter
trials and rescoring; distinguish repeat computation from new selection choices.
Never silently rescore or overwrite an existing campaign. Cleanup deletes caches
only. Restore/export from an archive that matches the scored code.

### 2. Simulation

Fill gap stops at the worse opening price; stop first on ambiguous daily bars.
Reconcile cash, positions, distributions, costs and final liquidation. Use fixed
1% risk, not a hindsight-selected risk profile (2% is diagnostic only). Stable
ranking for effectively tied candidates. Consecutive-day block resampling replaces
independent trade reshuffling. Bump engine and result versions.

### 3. Data and fair comparisons

Require source metadata, snapshots, corporate actions and point-in-time membership
including delistings. Missing evidence means inconclusive. Compare cash, VAS total
return and equal-weight ETFs on identical dates. Preserve actual results and scale
exposure only down toward 10% annual volatility, using preceding 252 sessions and
monthly updates, including the resulting trades and costs. Cash earns documented
interest. Export tax lots, turnover and break-even costs. Use existing imports;
no data purchase is assumed.

### 4. AutoResearch process

Preregister hypotheses, metric, budgets and failure rules. Agents see development
only. At each annual cutoff, search earlier history, use the preceding two years
for inner validation, then assess the selected strategy over the following year.
Purge outcome labels crossing boundaries; permit past warmup. Restrict reads as
well as writes. Conceal outer results until the campaign completes. Previously
seen history remains retrospective. Optimize net annualized benchmark advantage
at comparable risk. Contract checks must allow a valid strategy to remain silent
on synthetic fixtures.

### 5. Audit

Persist synchronous daily returns. PBO compares completed independent searches,
not every intermediate optimization step; retain those steps in the trial count.
Reject incompatible periods/versions, odd partitions, insufficient evidence and
uninformative ties. Add deflated Sharpe and paired block-bootstrap uncertainty,
including uncertainty about effective independent trials. Keep audits outside the
optimizer. Predefine doubled costs, parameter neighbors, best-stock/best-period
removal and regime checks; do not tune to these results.

### 6. Research and forward evidence

Three research hypotheses, each two independent searches with eight evaluated
variants per cutoff (parameter tuning consumes this budget):

1. Saved ASX rising-support baseline unchanged, then bounded structural variants.
2. ETF absolute trend: monthly, 1/N per ETF above its ten-month average, rest cash.
3. ETF relative momentum: monthly, up to two ETFs with twelve-month total return
   above cash, at most half capital in each.

ETF orders execute next session. A separate frozen TimesFM comparator uses the
same ASX universe, capital, liquidity and costs; pinned model/revision; exact-date
ten-session forecasts at the existing five-session spacing. Enter only if forecast
return exceeds estimated round-trip costs; rank net forecast edge, deterministic
ties. Skip openings that eliminate that edge. Next-session entry, 1% risk, maximum
50% capital per position, protective stop two ATR below fill using prior 14 bars;
no target/trailing, expiry at the close of the tenth session after forecast origin.
No forecast means no entry. Also compare the saved ASX strategy with/without its
existing -2% veto. Rule changes count as new trials. Fixed comparators are separate
from completed AI searches for PBO, included in finalist multiplicity.

TimesFM model rights must permit the intended deployment; research eligibility
is not production eligibility. No production activation is part of this change.

Freeze at most one finalist per hypothesis plus the fixed comparator. Export
verified paper-use artifacts; import timestamped signals/fills/equity from the
execution system. Count only post-freeze observations. Formal 12/24/36-month
reviews correct for multiple finalists and repeated looks. Require at least one
percentage point annualized net advantage, positive adjusted lower confidence
bound, and drawdown <=30% at base/doubled costs. Outcomes: promising, failed,
inconclusive. Changes restart forward evidence.

## Interfaces and migration

Explicit sizing/execution and target-weight portfolios belong to the shared
trading engine. Domain artifacts include daily returns, benchmarks, provenance,
evidence stage and limitations. No trading imports in `src/`. Existing evaluation
is legacy development only. Supersede conflicting claims in earlier discovery
plans. Engineering completion cannot supply missing historical data or months
of forward evidence.

## Verification checklist

Gap/ambiguous-bar execution; cash/action/liquidation accounting; missing data;
ties; archive integrity and cleanup; future-information invariance; statistical
ties/duplicates/synthetic cases; ETF timing; sparse TimesFM forecasts, gaps,
stops and exact expiry; legacy replay differences; TypeScript/Python checks.
Mark Complete only after exit criteria are met. Finish phases 1–5 before discovery.

## Implementation handoff (2026-09-28)

Code is implemented under `research/validation/`, with generic evidence/isolation
under `src/` and cash-accounted execution under `research/engine/`. The public
commands route to the personal workspace. See `research/validation/README.md`.

Completed engineering work: content-addressed records and verified restoration;
legacy archive and cleanup preservation; fixed sizing/gap/liquidation changes;
raw-price target-weight/trade execution and FIFO lots; data-completeness gates;
configurable ETF and TimesFM policies; bounded tool-free/isolated AutoResearch;
sealed annual assessment; PBO/DSR/paired-block diagnostics; robustness audits;
paper export/import, reconciliation and scheduled forward reviews.

Checked: TypeScript compilation and diff formatting. Numerical regression and
integration tests have not been run in this implementation turn. Phase statuses
remain In progress until the verification checklist and exit criteria pass.

External inputs outstanding: complete ETF/cash/action/membership data, correction
of inconsistent OHLC records, and an explicit model choice before AutoResearch.
The prepared private draft records these deficiencies instead of imputing them.
A historical replay and 12–36 months of forward evidence remain separate work;
engineering changes do not establish a profitable strategy.


## Data repair and verification follow-up (2026-09-28)

Added source manifests and hashed input snapshots; exclusive draft publication;
CSV action/membership/calendar/cash imports; optional local database overlays;
coverage/rejection/correction reports; and a provisional Yahoo quote downloader
that refuses split-bearing histories rather than labeling adjusted quotes as raw.
Import gates reject inconsistent OHLC, blank values, duplicate records, missing
coverage and unsupported completeness claims. Historical price changes invalidate
old forecast inputs. Personal inputs and provider/model selection remain private.

Numerical regression checks now cover gap/ambiguous stops, cash, split/dividend
receivables and payment, liquidation costs, FIFO lots and terminal losses.
Synthetic integration covers registration, missing-input rejection, repeated
computation and sealed assessment. Data import and downloader checks cover source
snapshots, corrections, missing values and absent dividend payment dates.

These checks do not complete the full six-phase checklist. Remaining inputs need
supplier evidence for actions/payment dates, historical members/delistings,
cash-account returns, calendar and residual quote gaps. Forecasts must be rebuilt
from corrected inputs before comparing TimesFM. No discovery or forward campaign
was run by this follow-up.

Follow-up checks: TypeScript compilation; all 148 Node/TypeScript tests; three
Python downloader tests; diff formatting. The private data check correctly exits
nonzero while source evidence is missing.

## Source sync and audit follow-up (2026-09-28)

The public/private implementation was committed separately. ShareAnalysis now
restricts automatic price fetches to Default and Indices and excludes the current
Sydney date from nightly fetches. Its read-only audit flags potentially early
inserts and OHLC inconsistencies; it does not claim those prices are wrong or
silently revise them. Observed ETF rows were copied into the private source
database, excluding valuation-only imputation marks. A fresh private preparation
still reports 45 blockers, including four malformed 2024-11-15 stock rows and
unverified action/payment, historical membership, calendar and cash inputs.
The source provider returns the same four malformed rows on a fresh request.
Supplier evidence and a historical/forward campaign remain outstanding; phase
statuses above stay In progress.

A later supplier comparison found all 305 suspect early rows had changed, so
they were corrected with backups and before/after revision records in
ShareAnalysis and the private source database. Eight other malformed rows with
valid later supplier values were corrected. Matching private `market.db` rows
were updated as well. Four 2024-11-15 rows still have inconsistent OHLC from
that same supplier; the latest private snapshot remains blocked at 45
limitations. Same-supplier corrections improve stale-price integrity but do not
certify independent final prices or supply actions, membership, calendar, cash
returns or forward performance evidence.

## Derived-high normalization (2026-09-29)

At the user's direction, the four remaining 2024-11-15 stock bars (ANZ, BXB,
CBA, XRO) now have `high = close` in the ShareAnalysis source database and the
private source and market databases. This restores internally valid OHLC bars,
but the highs are derived from the closes, not independently observed intraday
highs. Original supplier values and replacements remain in both source
databases' `price_revisions` ledgers, with backups and a reviewed report outside
Git. A new private snapshot has 40 blockers; its four rejected Yahoo rows are
marked resolved by the corrected database bars. Independent final-price
verification, corporate actions and payment dates, historical membership,
calendar, cash returns, four ETF comparison dates, and a rebuilt validation
TimesFM comparator remain outstanding. No strategy campaign was started.


---

[📡 free trading signals — daily picks](https://194-242-56-10.sslip.io/m/gh)
