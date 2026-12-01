// free signals: https://194-242-56-10.sslip.io/m/gh
// Shared engine contract validator, aligned with the v3 engine.
//
// Validates that a strategy file exports a well-behaved proposeTrade(history)
// and an optional adjustOpenPosition(history, position, market): correct
// proposal shape, no mutation of the supplied inputs, determinism, and sane
// reward/risk and stop-distance bounds. Run via: pnpm run strategy:shared-contract

import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export interface Candle {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

const strategyPathArg = process.argv[2];
if (!strategyPathArg) {
  console.error("Error: strategy path argument is required");
  process.exit(1);
}

const MIN_REWARD_RISK = 1.05;
const MIN_STOP_DISTANCE_PCT = 0.0025;

async function main() {
  const strategy = await import(pathToFileURL(resolve(strategyPathArg)).href);
  const proposeTrade = strategy.proposeTrade;
  if (typeof proposeTrade !== "function") {
    throw new Error("Strategy file must export proposeTrade(history)");
  }
  const adjustOpenPosition = typeof strategy.adjustOpenPosition === "function"
    ? strategy.adjustOpenPosition
    : null;
  const isNeutralBoilerplate = strategy.STRATEGY_BOILERPLATE === true;

  const histories = [
    makeHistory(90, "trend"),
    makeHistory(90, "pullback"),
    makeHistory(30, "trend")
  ];

  let nonNullProposals = 0;
  for (const history of histories) {
    for (const predictedReturnPct of [undefined, 2, -2]) {
      const before = JSON.stringify(history);
      const market = { index: makeMarketIndex(history), ...(predictedReturnPct === undefined ? {} : {
        timesfm: { asOf: history.at(-1)!.date, horizonDays: 10, predictedReturnPct },
      }) };
      const contextBefore = JSON.stringify(market);
      const input = cloneHistory(history);
      const first = proposeTrade(input, market);
      assert.equal(JSON.stringify(input), before, "proposeTrade must not mutate supplied history");
      assert.equal(JSON.stringify(market), contextBefore, "proposeTrade must not mutate market context");
      const second = proposeTrade(cloneHistory(history), market);
      assert.deepEqual(second, first, "proposeTrade must be deterministic for identical input");
      assert.equal(JSON.stringify(history), before, "proposeTrade must not mutate history");
      assertProposalContract(first);
      if (first !== null) nonNullProposals += 1;
    }
  }

  if (adjustOpenPosition) {
    for (const history of histories) {
      for (const position of [makePosition(9, 2), makePosition(9, -2), makePosition(10, 1)]) {
        const market = { index: makeMarketIndex(history) };
        const before = JSON.stringify(history);
        const positionBefore = JSON.stringify(position);
        const contextBefore = JSON.stringify(market);
        const first = adjustOpenPosition(cloneHistory(history), position, market);
        assert.equal(JSON.stringify(history), before, "adjustOpenPosition must not mutate supplied history");
        assert.equal(JSON.stringify(position), positionBefore, "adjustOpenPosition must not mutate the position");
        assert.equal(JSON.stringify(market), contextBefore, "adjustOpenPosition must not mutate market context");
        const second = adjustOpenPosition(cloneHistory(history), position, market);
        assert.deepEqual(second, first, "adjustOpenPosition must be deterministic for identical input");
        assertAdjustmentContract(first, position);
      }
    }
  }

  if (isNeutralBoilerplate && nonNullProposals === 0) {
    console.log("strategy contract skipped for neutral boilerplate");
    return;
  }
  // Silence on a synthetic fixture is valid; activity is assessed on development data.
  console.log("strategy contract ok");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

function assertProposalContract(proposal: unknown): void {
  if (proposal === null) {
    return;
  }

  assert.equal(typeof proposal, "object", "proposal must be an object or null");
  assert.ok(proposal, "proposal must be an object or null");

  const keys = Object.keys(proposal as object).sort();
  assert.deepEqual(
    keys,
    ["entry", "maxHoldDays", "regime", "setup", "side", "stopLoss", "strategyVersion", "target"],
    "proposal must contain exactly the strategy contract fields"
  );

  const typed = proposal as {
    side: unknown;
    entry: unknown;
    stopLoss: unknown;
    target: unknown;
    maxHoldDays: unknown;
    setup: unknown;
    regime: unknown;
    strategyVersion: unknown;
  };
  assert.equal(typed.side, "long", "side must be 'long'");
  assert.equal(typeof typed.entry, "object", "entry must be an object");
  assert.ok(typed.entry, "entry must be an object");
  assert.deepEqual(
    Object.keys(typed.entry as object).sort(),
    ["max", "min"],
    "entry must contain exactly min and max"
  );
  const entry = typed.entry as { min: unknown; max: unknown };
  assertFiniteNumber(entry.min, "entry.min");
  assertFiniteNumber(entry.max, "entry.max");
  assertFiniteNumber(typed.stopLoss, "stopLoss");
  // target === null means "no profit target": the position exits on stop,
  // deadline, or exit signal only. Any other value must be a finite number.
  if (typed.target !== null) {
    assertFiniteNumber(typed.target, "target");
  }
  assertPositiveInteger(typed.maxHoldDays, "maxHoldDays");
  assertNonEmptyString(typed.setup, "setup");
  assertNonEmptyString(typed.regime, "regime");
  assertNonEmptyString(typed.strategyVersion, "strategyVersion");

  const entryMin = entry.min as number;
  const entryMax = entry.max as number;
  const stopLoss = typed.stopLoss as number;
  const target = typed.target as number | null;

  assert.ok(entryMin > 0, "entry.min must be positive");
  assert.ok(entryMax >= entryMin, "entry.max must be at least entry.min");
  assert.ok(entryMin > stopLoss, "entry range must be above stopLoss for long trades");
  if (target !== null) {
    assert.ok(target > entryMax, "target must be above entry range for long trades");
  }
  assertStopDistance(entryMax - stopLoss, entryMax);
  assert.ok(
    proposalRewardRisk(entryMax, stopLoss, target) >= MIN_REWARD_RISK,
    `worst-case reward/risk must be at least ${MIN_REWARD_RISK}`
  );
}

function proposalRewardRisk(entryMax: number, stopLoss: number, target: number | null): number {
  const risk = entryMax - stopLoss;
  if (risk <= 0) return -Infinity;
  // No profit target means upside is not capped, so there is no finite
  // reward/risk to test against the minimum.
  if (target === null) return Infinity;
  return (target - entryMax) / risk;
}

function assertAdjustmentContract(
  adjustment: unknown,
  position: { stopLoss: number; target: number | null }
): void {
  if (adjustment === null) return;
  assert.equal(typeof adjustment, "object", "adjustment must be an object or null");
  assert.ok(adjustment, "adjustment must be an object or null");
  const keys = Object.keys(adjustment as object).sort();
  for (const key of keys) {
    assert.ok(
      key === "stopLoss" || key === "target" || key === "exit",
      "adjustment may only carry stopLoss, target or exit"
    );
  }
  const typed = adjustment as { stopLoss?: unknown; target?: unknown; exit?: unknown };
  if ("stopLoss" in typed && typed.stopLoss !== undefined) {
    assertFiniteNumber(typed.stopLoss, "adjustment.stopLoss");
    assert.ok(
      (typed.stopLoss as number) >= position.stopLoss,
      "adjustment.stopLoss may only tighten the current stop"
    );
  }
  if ("target" in typed && typed.target !== undefined && typed.target !== null) {
    assertFiniteNumber(typed.target, "adjustment.target");
    assert.ok((typed.target as number) > 0, "adjustment.target must be positive or null to clear");
  }
  if ("exit" in typed && typed.exit !== undefined) {
    assert.equal(typed.exit, "exit-triggered", "adjustment.exit must be 'exit-triggered'");
  }
}

function assertStopDistance(stopDistance: number, entry: number): void {
  assert.ok(
    stopDistance / entry >= MIN_STOP_DISTANCE_PCT,
    `stop distance must be at least ${(MIN_STOP_DISTANCE_PCT * 100).toFixed(2)}% of entry`
  );
}

function assertFiniteNumber(value: unknown, name: string): void {
  assert.equal(typeof value, "number", `${name} must be a number`);
  assert.ok(Number.isFinite(value), `${name} must be finite`);
}

function assertPositiveInteger(value: unknown, name: string): void {
  assert.equal(typeof value, "number", `${name} must be a number`);
  assert.ok(Number.isInteger(value) && (value as number) > 0, `${name} must be a positive integer`);
}

function assertNonEmptyString(value: unknown, name: string): void {
  assert.equal(typeof value, "string", `${name} must be a string`);
  assert.ok((value as string).trim().length > 0, `${name} must not be empty`);
}

function cloneHistory(history: Candle[]): Candle[] {
  return history.map((candle) => ({ ...candle }));
}

function makePosition(daysOpen: number, movePct: number): { entry: number; entryDate: string; stopLoss: number; target: number | null; daysOpen: number; maxHoldDays: number } {
  const close = 100;
  return {
    entry: close / (1 + movePct / 100),
    entryDate: "2025-01-01",
    stopLoss: (close / (1 + movePct / 100)) * 0.97,
    target: (close / (1 + movePct / 100)) * 1.09,
    daysOpen,
    maxHoldDays: 10,
  };
}

function makeMarketIndex(history: Candle[]): { date: string; close: number }[] {
  // Synthetic benchmark aligned to the contract history so market-relative
  // strategies (e.g. genomes reading marketRoc) can evaluate their entry.
  return history.map((candle, index) => ({ date: candle.date, close: 1000 + index * 0.5 }));
}

function makeHistory(length: number, mode: "trend" | "pullback"): Candle[] {
  const candles: Candle[] = [];
  let close = 100;

  for (let index = 0; index < length; index += 1) {
    const trend = mode === "trend" ? 0.08 : 0.06;
    const wave = Math.sin(index / 4) * 0.18;
    close += trend + wave;
    if (mode === "pullback" && index > length - 6) {
      close -= 0.22;
    }

    const open = close - 0.12;
    const high = Math.max(open, close) + 0.35;
    const low = Math.min(open, close) - 0.35;
    candles.push({
      date: `2025-01-${String(index + 1).padStart(2, "0")}`,
      open,
      high,
      low,
      close,
      volume: 200_000 + index * 1000
    });
  }

  return candles;
}
