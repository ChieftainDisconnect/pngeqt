// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildRobustnessEvidence,
  perturbCandles,
  priceNoise,
  selectionFailures,
  symbolConcentration,
  symbolReturns,
  ROBUSTNESS_PROTOCOL,
  REPLICA_PAIRS,
  PERTURBATION_BPS,
  type PerturbationScenario,
} from "../research/trade-long/robustness.js";
import type { Candle } from "../research/trade-long/strategy.js";

const ANNUALIZATION = { from: "2024-01-01", to: "2025-12-31" };
// annualize(r) = (1+r)^(365.2425/730) - 1; alpha = that minus 5%.
const YEARS = 365.2425 / 730;
const alphaOf = (r: number) => (1 + r) ** YEARS - 1 - 0.05;

function scenario(overrides: Partial<PerturbationScenario>): PerturbationScenario {
  return {
    name: "fixture", kind: "price", parameter: null, original: null, changed: null,
    relativeChange: null, return: 0.1, maxDrawdownPct: 5, trades: 30, alpha: null,
    ...overrides,
  };
}

test("price noise is deterministic, bounded, and paired with opposite signs", () => {
  const first = priceNoise("CBA.AX", "2024-01-05", 1);
  assert.equal(priceNoise("CBA.AX", "2024-01-05", 1), first);
  assert.notEqual(priceNoise("BHP.AX", "2024-01-05", 1), first);
  assert.notEqual(priceNoise("CBA.AX", "2024-01-08", 1), first);
  assert.ok(Math.abs(first) > 0 && Math.abs(first) <= 1);
  for (let replica = 1; replica <= REPLICA_PAIRS * 2; replica++) {
    const noise = priceNoise("CBA.AX", "2024-01-05", replica);
    assert.ok(Math.abs(noise) <= 1);
    // The same pair replays with the opposite sign: replicas 2k-1 and 2k.
    const partner = replica % 2 === 1 ? replica + 1 : replica - 1;
    assert.equal(priceNoise("CBA.AX", "2024-01-05", partner), -noise);
  }
});

test("perturbed candles shift prices by at most the bounded amplitude and keep volume", () => {
  const candles: Candle[] = Array.from({ length: 20 }, (_, i) => ({
    date: `2024-01-${String(i + 1).padStart(2, "0")}`,
    open: 100, high: 101, low: 99, close: 100, volume: 123,
  }));
  const all = { AAA: candles };
  for (let replica = 1; replica <= REPLICA_PAIRS * 2; replica++) {
    const perturbed = perturbCandles(all, replica, PERTURBATION_BPS);
    assert.equal(perturbed.AAA.length, 20);
    for (let i = 0; i < 20; i++) {
      const factor = perturbed.AAA[i].close / candles[i].close;
      assert.ok(Math.abs(factor - 1) <= PERTURBATION_BPS / 10000 + 1e-12);
      assert.equal(perturbed.AAA[i].volume, 123);
      assert.equal(perturbed.AAA[i].date, candles[i].date);
    }
  }
  // Determinism per replica.
  assert.deepEqual(perturbCandles(all, 3, PERTURBATION_BPS), perturbCandles(all, 3, PERTURBATION_BPS));
});

test("an untested robustness suite fails outright", () => {
  const evidence = buildRobustnessEvidence({
    baseline: { return: 0.2, maxDrawdownPct: 10, trades: 40 },
    scenarios: [scenario({ kind: "price", return: 0.18 })],
    higherCostReturn: 0.1,
    removedSymbol: "AAA",
    withoutBestSymbolReturn: 0.05,
    annualization: ANNUALIZATION,
    requireParameterProbes: true,
  });
  assert.equal(evidence.protocol, ROBUSTNESS_PROTOCOL);
  assert.equal(evidence.status, "not-tested");
  assert.ok(evidence.constraintFailures.includes("robustness-not-tested"));
  assert.equal(evidence.worstReturn, null);
});

test("by default a candidate with no declared parameters is judged on price stress alone", () => {
  const evidence = buildRobustnessEvidence({
    baseline: { return: 0.3, maxDrawdownPct: 12, trades: 40 },
    scenarios: [scenario({ kind: "price", return: 0.28, maxDrawdownPct: 14, trades: 38 })],
    higherCostReturn: 0.1,
    removedSymbol: "AAA",
    withoutBestSymbolReturn: 0.05,
    annualization: ANNUALIZATION,
  });
  assert.equal(evidence.status, "tested");
  assert.equal(evidence.parameterProbes, "none");
  assert.deepEqual(evidence.constraintFailures, []);
  assert.equal(evidence.worstReturn, 0.28);
});

test("requiring probes refuses a candidate with no declared parameter surface", () => {
  const evidence = buildRobustnessEvidence({
    baseline: { return: 0.3, maxDrawdownPct: 12, trades: 40 },
    scenarios: [scenario({ kind: "price", return: 0.28, trades: 38 })],
    higherCostReturn: 0.1,
    removedSymbol: "AAA",
    withoutBestSymbolReturn: 0.05,
    annualization: ANNUALIZATION,
    requireParameterProbes: true,
  });
  assert.equal(evidence.status, "not-tested");
  assert.equal(evidence.parameterProbes, "none");
  assert.ok(evidence.constraintFailures.includes("robustness-not-tested"));
});

test("a passing stress suite survives every gate", () => {
  const evidence = buildRobustnessEvidence({
    baseline: { return: 0.3, maxDrawdownPct: 12, trades: 40 },
    scenarios: [
      scenario({ kind: "price", return: 0.28, maxDrawdownPct: 14, trades: 38 }),
      scenario({ kind: "parameter", parameter: "threshold", original: 10, changed: 10.5, relativeChange: 0.05, return: 0.27, maxDrawdownPct: 15, trades: 36 }),
      scenario({ kind: "parameter", parameter: "threshold", original: 10, changed: 9.5, relativeChange: -0.05, return: 0.25, maxDrawdownPct: 16, trades: 35 }),
    ],
    higherCostReturn: 0.12,
    removedSymbol: "AAA",
    withoutBestSymbolReturn: 0.08,
    annualization: ANNUALIZATION,
  });
  assert.equal(evidence.status, "tested");
  assert.equal(evidence.parameterProbes, "tested");
  assert.deepEqual(evidence.constraintFailures, []);
  assert.equal(evidence.worstReturn, 0.25);
  assert.ok(Math.abs(evidence.retainedProfit! - 0.25 / 0.3) < 1e-12);
  assert.ok(Math.abs(evidence.worstAlpha! - alphaOf(0.25)) < 1e-9);
  assert.equal(evidence.worstDrawdownPct, 16);
});

test("each stress gate fails on its own threshold", () => {
  const base = { return: 0.3, maxDrawdownPct: 12, trades: 40 };
  const pass = {
    higherCostReturn: 0.1,
    removedSymbol: "AAA",
    withoutBestSymbolReturn: 0.05,
    annualization: ANNUALIZATION,
    requireParameterProbes: true,
  };
  const scenarios = [
    scenario({ kind: "price", return: 0.28, trades: 38 }),
    scenario({ kind: "parameter", parameter: "p", original: 1, changed: 1.05, relativeChange: 0.05, return: 0.27, trades: 36 }),
  ];

  // Worst perturbed return at or below zero.
  assert.ok(buildRobustnessEvidence({
    baseline: base, ...pass,
    scenarios: [scenario({ kind: "price", return: 0 }), scenario({ kind: "parameter", parameter: "p", original: 1, changed: 1.05, relativeChange: 0.05, return: 0.28 })],
  }).constraintFailures.includes("perturbation-loss"));

  // Retained profit below the 50% floor.
  assert.ok(buildRobustnessEvidence({
    baseline: { ...base, return: 0.4 }, ...pass,
    scenarios: scenarios.map(s => ({ ...s, return: 0.15 })),
  }).constraintFailures.includes("perturbation-degradation"));

  // Worst annualized alpha at or below the 5% threshold.
  assert.ok(buildRobustnessEvidence({
    baseline: { ...base, return: 0.15 }, ...pass,
    scenarios: scenarios.map(s => ({ ...s, return: 0.12 })),
  }).constraintFailures.includes("perturbation-alpha"));

  // Worst drawdown above the 30% ceiling.
  assert.ok(buildRobustnessEvidence({
    baseline: base, ...pass,
    scenarios: [scenario({ kind: "price", return: 0.28, maxDrawdownPct: 30.5 }), scenario({ kind: "parameter", parameter: "p", original: 1, changed: 1.05, relativeChange: 0.05, return: 0.28 })],
  }).constraintFailures.includes("perturbation-drawdown"));

  // Higher costs wipe the edge.
  assert.ok(buildRobustnessEvidence({
    baseline: base, ...pass, higherCostReturn: -0.01, scenarios,
  }).constraintFailures.includes("higher-cost-loss"));

  // Removing the best symbol wipes the edge.
  assert.ok(buildRobustnessEvidence({
    baseline: base, ...pass, withoutBestSymbolReturn: -0.02, scenarios,
  }).constraintFailures.includes("symbol-removal-loss"));

  // Untested cost stress and symbol removal fail outright.
  const untested = {
    baseline: base,
    higherCostReturn: null,
    removedSymbol: null,
    withoutBestSymbolReturn: null,
    scenarios,
    annualization: ANNUALIZATION,
  };
  assert.ok(buildRobustnessEvidence(untested).constraintFailures.includes("cost-stress-not-tested"));
  assert.ok(buildRobustnessEvidence(untested).constraintFailures.includes("symbol-removal-not-tested"));
});

test("selection failures flag thin samples, deep drawdowns and one-symbol edges", () => {
  assert.deepEqual(selectionFailures({ trades: 29, maxDrawdownPct: 10, returns: { A: 50, B: 50 } }),
    ["insufficient-trades"]);
  assert.deepEqual(selectionFailures({ trades: 40, maxDrawdownPct: 30.01, returns: { A: 50, B: 50 } }),
    ["drawdown-too-high"]);
  assert.deepEqual(selectionFailures({ trades: 40, maxDrawdownPct: 10, returns: { A: 95, B: 5 } }),
    ["concentrated"]);
  assert.deepEqual(selectionFailures({ trades: 40, maxDrawdownPct: 10, returns: { A: 50, B: 50 } }), []);
  // A losing book cannot be concentrated: there is no positive edge to attribute.
  assert.deepEqual(selectionFailures({ trades: 40, maxDrawdownPct: 10, returns: { A: -5, B: -10 } }), []);
});

test("symbol concentration refuses thin evidence and shares of positive profit", () => {
  assert.equal(symbolConcentration({ A: 10 }), null);
  assert.equal(symbolConcentration({ A: -10, B: -5 }), null);
  assert.equal(symbolConcentration({ A: 60, B: 60 }), 0.5);
  assert.ok(Math.abs(symbolConcentration({ A: 91, B: 9 })! - 0.91) < 1e-12);
});

test("symbol returns include every configured symbol at zero", () => {
  const trades = [
    { symbol: "AAA", profit: 10, exitDate: "2024-02-01" },
    { symbol: "AAA", profit: 5, exitDate: "2024-02-02" },
    { symbol: "BBB", profit: -3, exitDate: "2024-02-03" },
  ] as const;
  const returns = symbolReturns(trades as never, ["AAA", "BBB", "CCC"]);
  assert.deepEqual(returns, { AAA: 15, BBB: -3, CCC: 0 });
});
