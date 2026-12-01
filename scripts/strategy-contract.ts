// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Candle, MarketContext, OpenPosition, PositionAdjustment, TradeProposal } from "../research/trade-long/strategy.js";
import { proposalRewardRisk, worstCaseEntry } from "../research/trade-long/trade-model.js";

const strategy = await import(pathToFileURL(path.resolve("research/trade-long/strategy.ts")).href) as {
  proposeTrade: (history: Candle[], market?: MarketContext) => TradeProposal | null;
  adjustOpenPosition?: (history: Candle[], position: OpenPosition, market?: MarketContext) => PositionAdjustment | null;
  STRATEGY_BOILERPLATE?: boolean;
};
const { proposeTrade } = strategy;
const { adjustOpenPosition } = strategy;

const MIN_REWARD_RISK = 1.05;
const MIN_STOP_DISTANCE_PCT = 0.0025;

const histories = [
  { name: "90-bar steady uptrend", candles: makeHistory(90, "trend") },
  { name: "90-bar uptrend with late pullback", candles: makeHistory(90, "pullback") },
  { name: "30-bar steady uptrend", candles: makeHistory(30, "trend") }
];

let nonNullProposals = 0;
const contractOutcomes: string[] = [];
for (const { name, candles } of histories) {
  for (const predictedReturnPct of [undefined, 2, -2]) {
    const history = candles;
    const market = predictedReturnPct === undefined ? undefined : {
      timesfm: { asOf: history.at(-1)!.date, horizonDays: 10 as const, predictedReturnPct },
    };
    const before = JSON.stringify(history);
    const input = cloneHistory(history);
    const contextBefore = JSON.stringify(market);
    const first = proposeTrade(input, market);
    assert.equal(JSON.stringify(input), before, "proposeTrade must not mutate supplied history");
    assert.equal(JSON.stringify(market), contextBefore, "proposeTrade must not mutate market context");
    const second = proposeTrade(cloneHistory(history), market);
    assert.deepEqual(second, first, "proposeTrade must be deterministic for identical input");
    assert.equal(JSON.stringify(history), before, "proposeTrade must not mutate history");
    assertProposalContract(first);
    const label = `${name} (forecast ${predictedReturnPct ?? "absent"})`;
    if (first !== null) {
      nonNullProposals += 1;
      contractOutcomes.push(`${label}: proposal ${String((first as { setup?: unknown }).setup ?? "unknown setup")}`);
    } else {
      contractOutcomes.push(`${label}: null`);
    }
  }
}

// Position management contract: adjustOpenPosition is optional; when exported
// it must be deterministic, must not mutate its inputs, may only tighten the
// stop, may replace or clear the target, and may signal an exit.
if (typeof adjustOpenPosition === "function") {
  const positions = [
    { name: "profitable", position: makePosition(9, 2) },
    { name: "losing", position: makePosition(9, -2) },
    { name: "near deadline", position: makePosition(10, 1) },
    { name: "freshly opened", position: makePosition(1, 1) }
  ];
  for (const { name: historyName, candles } of histories) {
    for (const { name: positionName, position } of positions) {
      for (const predictedReturnPct of [undefined, 2]) {
        const market = predictedReturnPct === undefined ? undefined : {
          timesfm: { asOf: candles.at(-1)!.date, horizonDays: 10 as const, predictedReturnPct },
        };
        const before = JSON.stringify(candles);
        const positionBefore = JSON.stringify(position);
        const contextBefore = JSON.stringify(market);
        const first = adjustOpenPosition(cloneHistory(candles), position, market);
        assert.equal(JSON.stringify(candles), before, "adjustOpenPosition must not mutate supplied history");
        assert.equal(JSON.stringify(position), positionBefore, "adjustOpenPosition must not mutate the position");
        assert.equal(JSON.stringify(market), contextBefore, "adjustOpenPosition must not mutate market context");
        const second = adjustOpenPosition(cloneHistory(candles), position, market);
        assert.deepEqual(second, first, "adjustOpenPosition must be deterministic for identical input");
        assertAdjustmentContract(first, position, `${historyName}/${positionName}`);
      }
    }
  }
  contractOutcomes.push("adjustOpenPosition: validated");
} else {
  contractOutcomes.push("adjustOpenPosition: not exported (no position management)");
}

// Contract correctness does not require firing on synthetic fixtures.
if (strategy.STRATEGY_BOILERPLATE === true && nonNullProposals === 0) {
  console.log("strategy contract skipped for neutral boilerplate");
} else {
  console.log("strategy contract ok");
}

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
  const validProposal = typed as unknown as Parameters<typeof proposalRewardRisk>[0];

  assert.ok(entryMin > 0, "entry.min must be positive");
  assert.ok(entryMax >= entryMin, "entry.max must be at least entry.min");
  assert.ok(entryMin > stopLoss, "entry range must be above stopLoss for long trades");
  if (target !== null) {
    assert.ok(target > entryMax, "target must be above entry range for long trades");
  }
  assertStopDistance(worstCaseEntry(validProposal) - stopLoss, worstCaseEntry(validProposal));
  assert.ok(
    proposalRewardRisk(validProposal) >= MIN_REWARD_RISK,
    `worst-case reward/risk must be at least ${MIN_REWARD_RISK}`
  );
}

function assertAdjustmentContract(
  adjustment: unknown,
  position: OpenPosition,
  label: string
): void {
  if (adjustment === null) return;
  assert.equal(typeof adjustment, "object", `adjustment must be an object or null (${label})`);
  assert.ok(adjustment, `adjustment must be an object or null (${label})`);
  const keys = Object.keys(adjustment as object).sort();
  for (const key of keys) {
    assert.ok(
      key === "stopLoss" || key === "target" || key === "exit",
      `adjustment may only carry stopLoss, target or exit (${label})`
    );
  }
  const typed = adjustment as { stopLoss?: unknown; target?: unknown; exit?: unknown };
  if ("stopLoss" in typed && typed.stopLoss !== undefined) {
    assertFiniteNumber(typed.stopLoss, `adjustment.stopLoss (${label})`);
    assert.ok(
      (typed.stopLoss as number) >= position.stopLoss,
      `adjustment.stopLoss may only tighten the current stop (${label})`
    );
  }
  if ("target" in typed && typed.target !== undefined) {
    if (typed.target !== null) {
      assertFiniteNumber(typed.target, `adjustment.target (${label})`);
      assert.ok((typed.target as number) > 0, `adjustment.target must be positive or null to clear (${label})`);
    }
  }
  if ("exit" in typed && typed.exit !== undefined) {
    assert.equal(typed.exit, "exit-triggered", `adjustment.exit must be "exit-triggered" (${label})`);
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

function makePosition(daysOpen: number, movePct: number): OpenPosition {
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
