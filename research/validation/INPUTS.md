# Preparing research inputs

Run wrapped commands from the public checkout; inputs, downloads, configuration
and output belong to the selected personal workspace. No paid source is assumed.

## Download provisional prices

```sh
pnpm market:fetch-validation .validation/sources/etfs \
  --symbols VAS.AX,VGS.AX,VAF.AX --start 2014-01-01 --end 2026-01-01
```

The end date is exclusive. This stages Yahoo quotes, raw JSON responses and hash
receipts. It does not change market.db or certify completeness. Histories containing
splits (including splits after the requested end) are refused because they need
actual historical raw-price exports. Null quotes are listed separately; the importer
checks inconsistent OHLC. No missing prices are filled in.

The generated `inputs.json` contains the price CSV declarations. It can be passed
directly to `prepare`, or its `prices` entries can be added to your workspace's
manifest with paths adjusted. `actions-needing-pay-dates.csv` is a candidate list,
not an import-ready action history: verify the amounts and add payment dates from
a reliable source. An ex-date is not a payment date. Downloading successful quotes
alone does not establish that actions or historical membership are complete.

## Workspace manifest

File paths resolve relative to the manifest. Config overrides are explicit; the
saved campaign freezes the resulting config and dataset. ETF symbols are fully
configurable, though the fixed VAS comparator additionally requires VAS.AX.
`agent.model` should include the provider and exact model ID, not a fuzzy model
pattern. A recorded provider ID cannot guarantee the provider never updates its
underlying model; responses are retained as campaign evidence.

```json
{
  "schema": "validation-inputs.v1",
  "config": {
    "etfs": ["VAS.AX", "VGS.AX", "VAF.AX"],
    "assessmentYears": [2019, 2020, 2021, 2022, 2023, 2024, 2025]
  },
  "prices": [{
    "file": "inputs/prices.csv",
    "source": "Supplier name and export reference; actual historical raw OHLC",
    "retrievedAt": "2026-09-28T00:00:00Z"
  }],
  "actions": {
    "file": "inputs/actions.csv",
    "source": "Supplier action export reference",
    "retrievedAt": "2026-09-28T00:00:00Z",
    "complete": false,
    "from": "2014-01-01",
    "to": "2025-12-31",
    "symbols": ["VAS.AX", "VGS.AX", "VAF.AX"]
  }
}
```

Add `membership`, `sessions` and `cash` using the same source/file/coverage shape.
`actions` and `membership` must cover **all configured stocks and ETFs**, including
historical departures, across the full supplied session range. Calendar and cash
coverage require `from` and `to`, without a symbols list. Only set `complete: true`
after verifying the declared coverage against the source. The program validates
records and coverage; it cannot authenticate a supplier's claim.

Optional `priceDatabases` entries accept `file`, `source`, `retrievedAt` and read
SQLite's existing `prices` schema. They fill missing dates or replace malformed
rows only; an explicit price CSV replaces matching symbol/date records. The
report retains before/after values and rejected records, including rejections
resolved by another valid source. No source database is written.

## CSV formats

| Input | Required header | Meaning |
|---|---|---|
| prices | `symbol,date,open,high,low,close,volume,totalReturn` | Actual historical raw prices; separate dividend/split-adjusted return index. Optional `terminal` is `true`/`false`. |
| actions | `symbol,date,split,distribution,distributionPayDate` | Ex-date, split multiplier, distribution per post-split share, payment date. A no-action day is omitted; completeness must still be documented. |
| membership | `symbol,from,to` | Inclusive historical eligibility intervals. Include departed stocks in `config.stocks`; current watchlists are insufficient. |
| sessions | `date` | Independent exchange calendar, including sessions missing from every price source. |
| cash | `date,return` | Decimal return actually available on uninvested cash since the previous session, including intervening nontrading days. Zero requires a documented zero-interest assumption/account. |

Headers are case sensitive; dates use YYYY-MM-DD. Empty required numbers and
duplicate keys fail. Do not infer zero dividends from missing records or declare
a cash rate equal to a central-bank rate unless that was investable in the account.
A delisted instrument needs an explicit settlement price; total loss permits a
zero terminal bar. Splits and distributions reconcile against the return index.

## Review before registering

```sh
pnpm research:validation prepare .validation/next validation.inputs.json
pnpm research:validation check-data .validation/next/config.json .validation/next/data.json
```

Inspect `report.json` (changes, rejected records, coverage and limitations), plus
`limitations.json`. Hashed files under `sources/` preserve the exact supplied CSVs
and database extracts. The previous draft and legacy archives remain unchanged.

If historical stock inputs change, old TimesFM forecasts are removed from the new
snapshot and comparison remains blocked pending regeneration from those corrected
inputs. Refreshing forecasts against the unchanged legacy database is insufficient.
Do not start a campaign by clearing warnings or flipping flags: supply the missing
evidence, correct the source, and prepare a new snapshot.


Regenerated forecasts can be supplied with a `forecasts` file/source/retrievedAt
entry in the manifest. Its JSON contract is:

```json
{
  "schema": "validation-forecasts.v1",
  "model": {
    "name": "timesfm_ohlcv",
    "revision": "EXACT_40_CHARACTER_MODEL_REVISION",
    "context": 256,
    "stride": 5,
    "inference": {},
    "inputFingerprint": "FORECAST_INPUT_HASH_FROM_REPORT",
    "license": "Verified model license reference",
    "productionPermitted": false
  },
  "forecasts": {
    "EXAMPLE.AX": {
      "2025-01-02": {"asOf": "2025-01-02", "horizonDays": 10, "predictedReturnPct": 1.2}
    }
  }
}
```

Generate each forecast using only data available at its origin. `forecastInputHash`
in the preparation report identifies the exact corrected stock bars (canonical
JSON SHA-256); the importer refuses a different fingerprint. The hash binds an
export to its declared inputs, but does not prove an external model used them.
Retain the model runner's configuration and generation evidence.


---

📡 free trading signals — daily picks → [https://194-242-56-10.sslip.io/m/gh](https://194-242-56-10.sslip.io/m/gh)
