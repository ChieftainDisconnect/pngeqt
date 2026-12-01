// Robustness protocol, aligned with the genetic-trader finalist qualification.
//
// Every stress scenario re-runs the selection-window portfolio backtest and
// the gates read the actual scenario returns, drawdowns and trade counts. A
// stress that was not tested is a failure, never a pass: an untested
// perturbation or symbol removal fails qualification outright.
//
// All thresholds are pre-registered constants; a threshold chosen after
// seeing its result is not a robustness test.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Candle } from "./strategy.js";
import type { DateRange, EvaluationConfig, ExecutionCosts, BacktestFeatures, WindowTrade } from "./walkforward.js";
import { runWindow, windowedStrategyPathFor, type WindowScore } from "./walkforward.js";
import { annualize, HURDLE_RATE } from "./score-model.js";
import { MIN_TOTAL_TRADES } from "./falsification.js";
import { loadParameterSpec, loadSelectedParameters, renderTemplate } from "./parameter-template.js";

export const ROBUSTNESS_PROTOCOL = 3;

// ─── Pre-registered thresholds ───────────────────────────────────────────────

export const MAX_DRAWDOWN_PCT = 30;
export const MIN_RETAINED_PROFIT = 0.5;
export const MIN_PERTURBED_ALPHA = 0.05;
export const MIN_PERTURBED_RETURN = 0;
export const MIN_COST_STRESS_RETURN = 0;
export const MIN_WITHOUT_BEST_SYMBOL_RETURN = 0;
export const MAX_SYMBOL_CONCENTRATION = 0.9;
// Price-path replica pairs: 4 pairs = 8 paired ± paths (genetic-trader finalist protocol).
export const REPLICA_PAIRS = 4;
export const PERTURBATION_BPS = 10;
export const PARAMETER_PERTURBATION_PCT = 0.05;
// Cost stress: max(20, slippageBps + 15) bps per side, same brokerage.
export const COST_STRESS_SLIPPAGE_FLOOR_BPS = 20;
export const COST_STRESS_SLIPPAGE_INCREMENT_BPS = 15;

export interface RobustnessThresholds {
  minimumPerturbedReturn: number;
  minimumRetainedProfit: number;
  minimumAlpha: number;
  maximumDrawdownPct: number;
  minimumCostStressReturn: number;
  minimumWithoutBestSymbolReturn: number;
}

export const ROBUSTNESS_THRESHOLDS: RobustnessThresholds = {
  minimumPerturbedReturn: MIN_PERTURBED_RETURN,
  minimumRetainedProfit: MIN_RETAINED_PROFIT,
  minimumAlpha: MIN_PERTURBED_ALPHA,
  maximumDrawdownPct: MAX_DRAWDOWN_PCT,
  minimumCostStressReturn: MIN_COST_STRESS_RETURN,
  minimumWithoutBestSymbolReturn: MIN_WITHOUT_BEST_SYMBOL_RETURN,
};

// ─── Deterministic price perturbation ────────────────────────────────────────
// Stable symbol/date-specific noise at a bounded amplitude. Each pair uses
// opposite signs of the same path, so paired replicas cancel first-order drift.

export function priceNoise(symbol: string, date: string, replica: number): number {
  // 32-bit FNV-1a over the separator-joined key. Replicas 2k-1 and 2k share a
  // key, so a pair replays one path in both directions.
  let h = 0x811c9dc5;
  const key = `${symbol}\0${date}\0${(replica - 1) >> 1}`;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  // splitmix32 finalizer, then map to [-1, 1].
  h = (h + 0x9e3779b9) | 0;
  let t = Math.imul(h ^ (h >>> 16), 0x21f0aaad);
  t = Math.imul(t ^ (t >>> 15), 0x735a2d97);
  const noise = (((t ^ (t >>> 15)) >>> 0) / 4294967296) * 2 - 1;
  return replica % 2 === 1 ? noise : -noise;
}

export function perturbCandles(
  allCandles: Record<string, Candle[]>,
  replica: number,
  amplitudeBps: number = PERTURBATION_BPS,
): Record<string, Candle[]> {
  const perturbed: Record<string, Candle[]> = {};
  for (const [symbol, candles] of Object.entries(allCandles)) {
    perturbed[symbol] = candles.map((candle) => {
      const factor = 1 + priceNoise(symbol, candle.date, replica) * amplitudeBps / 10000;
      return {
        date: candle.date,
        open: candle.open * factor,
        high: candle.high * factor,
        low: candle.low * factor,
        close: candle.close * factor,
        volume: candle.volume,
      };
    });
  }
  return perturbed;
}

// ─── Evidence and gates ──────────────────────────────────────────────────────

export interface PerturbationScenario {
  name: string;
  kind: "price" | "parameter";
  parameter: string | null;
  original: number | null;
  changed: number | null;
  /** Relative change of the perturbed parameter value. */
  relativeChange: number | null;
  /** Selection-window return fraction. */
  return: number;
  maxDrawdownPct: number;
  trades: number;
  alpha: number | null;
}

export interface RobustnessEvidence {
  protocol: number;
  status: "tested" | "not-tested";
  baselineReturn: number;
  worstReturn: number | null;
  worstAlpha: number | null;
  worstDrawdownPct: number | null;
  retainedProfit: number | null;
  parameterScenarios: number;
  priceScenarios: number;
  /** Whether the strategy's own parameter surface was probed, or simply absent. */
  parameterProbes: "tested" | "none";
  higherCostReturn: number | null;
  removedSymbol: string | null;
  withoutBestSymbolReturn: number | null;
  thresholds: RobustnessThresholds;
  scenarios: PerturbationScenario[];
  constraintFailures: string[];
}

export function buildRobustnessEvidence(input: {
  baseline: { return: number; maxDrawdownPct: number; trades: number };
  scenarios: PerturbationScenario[];
  higherCostReturn: number | null;
  removedSymbol: string | null;
  withoutBestSymbolReturn: number | null;
  annualization: { from: string; to: string };
  /**
   * Require a declared, probe-able parameter surface. Off by default: a
   * free-form strategy may legitimately expose no numeric parameters, and the
   * remaining stresses (price paths, costs, symbol removal) still gate it.
   */
  requireParameterProbes?: boolean;
}): RobustnessEvidence {
  const alphaFor = (value: number) => {
    const annualized = annualize(value, input.annualization.from, input.annualization.to);
    return annualized === null ? null : annualized - HURDLE_RATE;
  };
  const scenarios = input.scenarios.map((scenario) => ({
    ...scenario,
    alpha: alphaFor(scenario.return),
  }));
  const baselineReturn = input.baseline.return;
  const parameterScenarios = scenarios.filter((s) => s.kind === "parameter").length;
  const priceScenarios = scenarios.filter((s) => s.kind === "price").length;
  const finite = scenarios.every((s) =>
    [s.return, s.maxDrawdownPct, s.trades].every(Number.isFinite));
  const parameterProbes = parameterScenarios > 0 ? "tested" as const : "none" as const;
  const parameterSurfaceAccepted = parameterScenarios > 0 || input.requireParameterProbes !== true;
  const tested =
    parameterSurfaceAccepted &&
    priceScenarios > 0 &&
    finite &&
    [baselineReturn, input.baseline.maxDrawdownPct, input.baseline.trades].every(Number.isFinite);

  const worstReturn = tested
    ? Math.min(baselineReturn, ...scenarios.map((s) => s.return))
    : null;
  const worstDrawdownPct = tested
    ? Math.max(input.baseline.maxDrawdownPct, ...scenarios.map((s) => s.maxDrawdownPct))
    : null;
  const retainedProfit =
    tested && baselineReturn > 0
      ? Math.max(0, worstReturn! / baselineReturn)
      : null;
  const worstAlpha = tested ? alphaFor(worstReturn!) : null;
  const thresholds = ROBUSTNESS_THRESHOLDS;

  const constraintFailures: string[] = [];
  if (!tested) {
    constraintFailures.push("robustness-not-tested");
  } else {
    if (worstReturn! <= thresholds.minimumPerturbedReturn) {
      constraintFailures.push("perturbation-loss");
    }
    if (
      retainedProfit !== null &&
      worstReturn! < baselineReturn * thresholds.minimumRetainedProfit - 1e-12
    ) {
      constraintFailures.push("perturbation-degradation");
    }
    if (worstAlpha === null || worstAlpha <= thresholds.minimumAlpha + 1e-12) {
      constraintFailures.push("perturbation-alpha");
    }
    if (worstDrawdownPct! > thresholds.maximumDrawdownPct) {
      constraintFailures.push("perturbation-drawdown");
    }
  }
  if (input.higherCostReturn === null) {
    constraintFailures.push("cost-stress-not-tested");
  } else if (input.higherCostReturn < thresholds.minimumCostStressReturn) {
    constraintFailures.push("higher-cost-loss");
  }
  if (input.withoutBestSymbolReturn === null) {
    constraintFailures.push("symbol-removal-not-tested");
  } else if (input.withoutBestSymbolReturn < thresholds.minimumWithoutBestSymbolReturn) {
    constraintFailures.push("symbol-removal-loss");
  }

  return {
    protocol: ROBUSTNESS_PROTOCOL,
    status: tested ? "tested" : "not-tested",
    baselineReturn,
    worstReturn,
    worstAlpha,
    worstDrawdownPct,
    retainedProfit,
    parameterScenarios,
    priceScenarios,
    parameterProbes,
    higherCostReturn: input.higherCostReturn,
    removedSymbol: input.removedSymbol,
    withoutBestSymbolReturn: input.withoutBestSymbolReturn,
    thresholds,
    scenarios,
    constraintFailures,
  };
}

// ─── Selection-period failures (genetic-trader's failures()) ─────────────────

/** Share of a positive total selection profit contributed by the best symbol. */
export function symbolConcentration(returns: Record<string, number>): number | null {
  const values = Object.values(returns);
  if (values.length < 2) return null;
  const total = values.reduce((sum, x) => sum + x, 0);
  const best = Math.max(...values);
  return total > 0 && best > 0 ? best / total : null;
}

export function selectionFailures(input: {
  trades: number;
  maxDrawdownPct: number;
  returns: Record<string, number>;
}): string[] {
  const out: string[] = [];
  // Not a preference: below this floor "it made money" is indistinguishable
  // from luck, so the score is not evidence of anything.
  if (input.trades < MIN_TOTAL_TRADES) out.push("insufficient-trades");
  if (input.maxDrawdownPct > MAX_DRAWDOWN_PCT) out.push("drawdown-too-high");
  // An edge that lives in one symbol is that symbol, not an edge.
  const concentration = symbolConcentration(input.returns);
  if (concentration !== null && concentration > MAX_SYMBOL_CONCENTRATION) {
    out.push("concentrated");
  }
  return out;
}

/** Per-symbol profit shares from a window's trades; every symbol starts at 0. */
export function symbolReturns(trades: WindowTrade[], symbols: string[] = []): Record<string, number> {
  const returns: Record<string, number> = Object.fromEntries(symbols.map((symbol) => [symbol, 0]));
  for (const trade of trades) {
    returns[trade.symbol] = (returns[trade.symbol] ?? 0) + trade.profit;
  }
  return returns;
}

// ─── Suite runner ────────────────────────────────────────────────────────────
// Runs the full finalist protocol on the selection window: paired price
// replicas, parameter probes over the declared grid, cost stress, and removal
// of the candidate's own best symbol.

export interface RobustnessSuiteInput {
  cwd: string;
  config: EvaluationConfig;
  selectionRange: DateRange;
  allCandles: Record<string, Candle[]>;
  costs: ExecutionCosts;
  features: BacktestFeatures;
  baseline: WindowScore;
  baselineTrades: WindowTrade[];
  /** First/last in-window selection trading dates, for annualization. */
  annualization: { from: string; to: string };
}

export async function runRobustnessSuite(input: RobustnessSuiteInput): Promise<RobustnessEvidence> {
  const runSelection = async (
    candles: Record<string, Candle[]>,
    costs: ExecutionCosts = input.costs,
    strategyPath?: string,
  ) => {
    const result = await runWindow(
      candles, input.selectionRange, costs, input.features, { strategyPath },
    );
    return result;
  };

  // Paired ± price replicas on the selection window.
  const priceScenarios: PerturbationScenario[] = [];
  for (let pair = 1; pair <= REPLICA_PAIRS; pair++) {
    for (const sign of ["positive", "negative"] as const) {
      const replica = sign === "positive" ? pair * 2 - 1 : pair * 2;
      const result = await runSelection(perturbCandles(input.allCandles, replica));
      priceScenarios.push({
        name: `price path ${pair} ${sign} (bounded ${PERTURBATION_BPS} bps)`,
        kind: "price",
        parameter: null,
        original: null,
        changed: null,
        relativeChange: null,
        return: result.score.returnFraction,
        maxDrawdownPct: result.score.maxDrawdownPct,
        trades: result.score.totalTrades,
        alpha: null,
      });
    }
  }

  // Parameter probes over the declared grid, both directions. A missing
  // parameter-search spec or selected-value sidecar leaves the scenario count
  // at zero, and an untested parameter set fails qualification.
  const parameterScenarios: PerturbationScenario[] = [];
  const spec = loadParameterSpec(input.cwd);
  const selected = loadSelectedParameters(input.cwd);
  if (spec && selected) {
    const template = readFileSync(path.join(input.cwd, spec.templateTs), "utf8");
    const probePath = path.join(input.cwd, ".autoresearch/trade-long/probe-strategy.ts");
    const numericParameters = spec.parameters
      .filter((parameter) => parameter.name in selected)
      .filter((parameter) => typeof selected[parameter.name] === "number" && Number.isFinite(selected[parameter.name]));
    for (const parameter of numericParameters) {
      const original = selected[parameter.name] as number;
      if (original === 0) continue;
      for (const direction of [-1, 1] as const) {
        const changed = original * (1 + direction * PARAMETER_PERTURBATION_PCT);
        if (changed === original) continue;
        const values = { ...selected, [parameter.name]: changed };
        mkdirSync(path.dirname(probePath), { recursive: true });
        writeFileSync(probePath, renderTemplate(template, values));
        const result = await runSelection(input.allCandles, input.costs, windowedStrategyPathFor(path.relative(input.cwd, probePath)));
        parameterScenarios.push({
          name: `${parameter.name} ${direction < 0 ? "down" : "up"} (${(direction * PARAMETER_PERTURBATION_PCT * 100).toFixed(0)}%)`,
          kind: "parameter",
          parameter: parameter.name,
          original,
          changed,
          relativeChange: changed / original - 1,
          return: result.score.returnFraction,
          maxDrawdownPct: result.score.maxDrawdownPct,
          trades: result.score.totalTrades,
          alpha: null,
        });
      }
    }
  }

  // Cost stress: increased slippage with the same brokerage.
  const stressSlippageBps = Math.max(
    COST_STRESS_SLIPPAGE_FLOOR_BPS,
    input.costs.slippageBpsPerSide + COST_STRESS_SLIPPAGE_INCREMENT_BPS,
  );
  const costResult = await runSelection(input.allCandles, {
    brokeragePerSide: input.costs.brokeragePerSide,
    slippageBpsPerSide: stressSlippageBps,
  });

  // Removal of the candidate's own best symbol by selection contribution.
  const returns = symbolReturns(input.baselineTrades, Object.keys(input.allCandles));
  let removedSymbol: string | null = null;
  let withoutBestSymbolReturn: number | null = null;
  if (Object.keys(input.allCandles).length >= 2) {
    const best = Object.entries(returns).sort(
      ([a, ar], [b, br]) => br - ar || a.localeCompare(b),
    )[0]?.[0];
    if (best) {
      removedSymbol = best;
      const reduced = Object.fromEntries(
        Object.entries(input.allCandles).filter(([symbol]) => symbol !== best),
      );
      const removalResult = await runSelection(reduced);
      withoutBestSymbolReturn = removalResult.score.returnFraction;
    }
  }

  return buildRobustnessEvidence({
    baseline: {
      return: input.baseline.returnFraction,
      maxDrawdownPct: input.baseline.maxDrawdownPct,
      trades: input.baseline.totalTrades,
    },
    requireParameterProbes: input.config.requireParameterProbes,
    scenarios: [...priceScenarios, ...parameterScenarios],
    higherCostReturn: costResult.score.returnFraction,
    removedSymbol,
    withoutBestSymbolReturn,
    annualization: input.annualization,
  });
}
