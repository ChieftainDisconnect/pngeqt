// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import { archiveCandidate } from "./candidate-evidence.js";
import { assertResearchOpen, evaluationDataSha256, registerTrial, trialPeriods } from "./campaign.js";
// Frozen-periods evaluator for the trade-long domain, aligned with the
// genetic-trader evaluation protocol.
//
// The candidate strategy is scored on the EVOLUTION period (training end to
// two years before the frozen historyEnd): the emitted walkForwardScore is
// the evolution-period portfolio return fraction after costs. The selection
// period is cut into purged chronological blocks (ShareAnalysis geometry);
// qualification runs one independent portfolio backtest per block, and the
// selection score is the mean of block return fractions. The robustness
// protocol runs on the weakest block. The final test after historyEnd is
// sealed — a separate release command evaluates it and its result never feeds
// back into the score or promotion.

import { mkdirSync, writeFileSync, readdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { researchProvenance } from "../../scripts/research-provenance.js";
import {
  loadAllCandles,
  loadEvaluationConfig,
  executionFeatures,
  loadEvaluationFeatures,
  loadEvaluationPeriods,
  latestDataDate,
  runWindow,
  segmentRanges,
  writeMarketContext,
  resolvePortfolioSettings,
  windowedStrategyPathFor,
  LOOKBACK_DAYS,
  SEGMENT_MONTHS,
  type EvaluationPeriods,
  type WindowTrade,
} from "./walkforward.js";
import { runRobustnessSuite } from "./robustness.js";
import {
  evaluateSelectionBlocks,
  selectionBlockGates,
  weakestBlockByReturn,
} from "./selection-blocks.js";
import { calibrateConfidence, type ConfidenceProfile } from "./confidence.js";
import { SCHEMA_VERSION } from "../engine/index.mjs";

const ARTIFACT_PATH = ".autoresearch/trade-long/latest.json";
assertResearchOpen(process.cwd());
const provenance = researchProvenance();
const candidateArchive = await archiveCandidate(process.cwd(), provenance);

const config = loadEvaluationConfig();
const portfolio = resolvePortfolioSettings(config.portfolio);
const { initialCapital: INITIAL_CAPITAL, maxPositions: MAX_POSITIONS, minAvgTradedValue: MIN_AVG_TRADED_VALUE } = portfolio;
const latestData = latestDataDate(config);
const periods = loadEvaluationPeriods(process.cwd(), config, latestData);
const trialRegistration = registerTrial(process.cwd(), {
  strategySha256: provenance.strategySha256,
  configSha256: provenance.configSha256,
  engineVersion: SCHEMA_VERSION,
  periods: trialPeriods(periods),
  ...(process.env.AR_HYPOTHESIS_ID ? { hypothesisId: process.env.AR_HYPOTHESIS_ID } : {}),
  ...(process.env.AR_CYCLE_ID ? { cycleId: process.env.AR_CYCLE_ID } : {}),
});
const dataSha256 = evaluationDataSha256(config);
// Forecast coverage for the loop never includes the sealed final test.
const features = loadEvaluationFeatures(config, [
  periods.training,
  periods.evolution,
  periods.selection,
]);
const allCandles = loadAllCandles(config);
const marketSeries = writeMarketContext(config);
const backtestFeatures = { ...executionFeatures(config), timesfm: features?.forecasts };

// ─── Evolution window: the score ──────────────────────────────────────────────

const evolution = await runWindow(allCandles, periods.evolution, config.executionCosts, backtestFeatures);
const segments = segmentRanges(periods.evolution, config.segmentMonths ?? SEGMENT_MONTHS);
if (segments.length === 0) throw new Error("evolution period produced no diagnostic segments");

const evolutionTrades: (WindowTrade & { segment: string })[] = evolution.backtest.trades.map((trade) => {
  const segment = segments.find((range) => trade.exitDate >= range.start && trade.exitDate <= range.end);
  if (!segment) throw new Error(`Trade exits outside the evolution period: ${trade.exitDate}`);
  return { ...trade, segment: segment.name };
});
let previousSegmentCapital = INITIAL_CAPITAL;
const segmentProfits = segments.map((range) => {
  const lastPoint = evolution.backtest.capitalSeries
    .filter((point) => point.date <= range.end).at(-1);
  if (!lastPoint) throw new Error(`No portfolio equity in ${range.name}`);
  const profit = lastPoint.capital - previousSegmentCapital;
  previousSegmentCapital = lastPoint.capital;
  return { name: range.name, profit: Number(profit.toFixed(2)) };
});

// ─── Selection blocks: qualification ──────────────────────────────────────────

const selectionEvidence = await evaluateSelectionBlocks({
  allCandles,
  selection: periods.selection,
  config,
  costs: config.executionCosts,
  features: backtestFeatures,
});
const { blocks: selectionBlocks, selectionBlockScore, worstBlock, bestBlock } = selectionEvidence;
const robustnessBlock = weakestBlockByReturn(selectionEvidence);

// ─── Robustness protocol on the weakest block ────────────────────────────────

const robustness = await runRobustnessSuite({
  cwd: process.cwd(),
  config,
  selectionRange: robustnessBlock.range,
  allCandles,
  costs: config.executionCosts,
  features: backtestFeatures,
  baseline: robustnessBlock.score,
  baselineTrades: robustnessBlock.backtest.trades,
  annualization: {
    from: robustnessBlock.windowDates[0] ?? robustnessBlock.range.start,
    to: robustnessBlock.windowDates.at(-1) ?? robustnessBlock.range.end,
  },
});

const selectionConstraintFailures = selectionBlockGates(selectionEvidence, config.symbols);
const constraintFailures = [...selectionConstraintFailures, ...robustness.constraintFailures];
const promotable = constraintFailures.length === 0;

// ─── Confidence calibration (evidence, never self-reported) ──────────────────

const confidence = await calibrateSelectionConfidence(selectionEvidence.trades);

async function calibrateSelectionConfidence(trades: WindowTrade[]): Promise<ConfidenceProfile> {
  const models = await loadConfidenceModels();
  if (models.length === 0) return calibrateConfidence([], []);
  const observations = [];
  for (const trade of trades) {
    const bars = allCandles[trade.symbol];
    if (!bars) continue;
    const setupIndex = bars.findIndex((candle) => candle.date === trade.signalDate);
    if (setupIndex < 0) continue;
    const historySlice = bars.slice(Math.max(0, setupIndex + 1 - LOOKBACK_DAYS), setupIndex + 1);
    const support = models.filter((model) => {
      try {
        return model.proposeTrade(historySlice.map((c) => ({ ...c }))) !== null;
      } catch {
        return false;
      }
    }).length / models.length;
    observations.push({ support, success: trade.profit > 0 });
  }
  return calibrateConfidence(observations, models.map((model) => model.id));
}

// Comparable model strategies: the other active hypothesis lineages, capped
// at eight (the genetic-trader finalist-model set). The current candidate is
// never its own model.
async function loadConfidenceModels(): Promise<Array<{ id: string; proposeTrade: (history: unknown) => unknown }>> {
  const hypothesesRoot = path.join(process.cwd(), "research/trade-long/hypotheses");
  const currentStrategy = readFileSync(path.join(process.cwd(), "research/trade-long/strategy.ts"));
  const digest = (value: Buffer) => createHash("sha256").update(value).digest("hex");
  const currentDigest = digest(currentStrategy);
  let ids: string[] = [];
  try {
    ids = readdirSync(hypothesesRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
  const models: Array<{ id: string; proposeTrade: (history: unknown) => unknown }> = [];
  for (const id of ids) {
    if (models.length >= 8) break;
    const strategyPath = path.join(hypothesesRoot, id, "strategy.ts");
    let strategy: Buffer;
    try {
      strategy = readFileSync(strategyPath);
    } catch {
      continue;
    }
    if (digest(strategy) === currentDigest) continue;
    try {
      const wrapperRel = windowedStrategyPathFor(`research/trade-long/hypotheses/${id}/strategy.ts`);
      const mod = await import(pathToFileURL(path.resolve(process.cwd(), wrapperRel)).href) as {
        proposeTrade: (history: unknown) => unknown;
      };
      if (typeof mod.proposeTrade === "function") models.push({ id, proposeTrade: mod.proposeTrade });
    } catch {
      // An unloadable lineage strategy is not a comparable model.
    }
  }
  return models;
}

// ─── Final score ──────────────────────────────────────────────────────────────

// The score is the evolution-period portfolio return fraction. Gates below are
// independent and do not alter the score.

const finalScore = evolution.score.returnFraction;

// ─── Console output ───────────────────────────────────────────────────────────

console.log("--- Frozen Evidence Periods ---");
console.log(`evolution:   ${periods.evolution.start} → ${periods.evolution.end} (score basis)`);
console.log(`selection:  ${periods.selection.start} → ${periods.selection.end} (${selectionBlocks.length} purged blocks)`);
console.log(`finalTest:  ${periods.finalTest.start} → ${periods.finalTest.end} (sealed; release only)`);
console.log(`historyEnd:  ${periods.historyEnd}${periods.reservedHoldout ? " (reserved latest year)" : ""}`);
console.log("---");
console.log(`symbols:          ${config.symbols.length}`);
console.log(`maxPositions:     ${MAX_POSITIONS}`);
console.log(`brokerageSide:    ${config.executionCosts.brokeragePerSide.toFixed(2)}`);
console.log(`slippageBpsSide:  ${config.executionCosts.slippageBpsPerSide.toFixed(2)}`);
console.log(`minAvgTradedVal:  ${MIN_AVG_TRADED_VALUE}`);
console.log(`marketSeries:     ${marketSeries.join(",") || "none"}`);
console.log(`marketFilter:     ${config.marketFilter} (${config.riskOffAction})`);
console.log("--- Evolution (score basis) ---");
console.log(`return:           ${(evolution.score.returnFraction * 100).toFixed(2)}%`);
console.log(`annualizedReturn: ${evolution.score.annualizedReturn === null ? "n/a" : `${(evolution.score.annualizedReturn * 100).toFixed(2)}%`}`);
console.log(`alpha:            ${evolution.score.alpha === null ? "n/a" : `${(evolution.score.alpha * 100).toFixed(2)}%`}`);
console.log(`maxDrawdown:      ${evolution.score.maxDrawdownPct.toFixed(2)}%`);
console.log(`trades:           ${evolution.score.totalTrades} (win rate ${evolution.score.winRate.toFixed(1)}%)`);
console.log("--- Exposure (evolution; scored sessions only) ---");
const exposure = evolution.backtest.raw.exposure;
console.log(`timeInvested:     ${exposure.timeInvestedPct.toFixed(2)}% (${exposure.cashDays} cash days)`);
console.log(`averageCash:      ${exposure.averageCashPct.toFixed(2)}%`);
console.log(`turnover:         ${exposure.turnoverMultiple.toFixed(2)}x`);
console.log(`marketBlocked:    ${exposure.marketBlockedDays} days`);
console.log(`profitFactor:     ${exposure.profitFactor === null ? "n/a" : exposure.profitFactor.toFixed(2)}`);
for (const year of exposure.yearly) {
  console.log(`  ${year.year}: return ${year.returnPct.toFixed(2)}%  dd ${year.maxDrawdownPct.toFixed(2)}%  invested ${year.timeInvestedPct.toFixed(2)}%  turnover ${year.turnoverMultiple.toFixed(2)}x`);
}
console.log("--- Evolution segments (diagnostics) ---");
console.log(`${"Segment".padEnd(10)} ${"Start".padEnd(11)} ${"End".padEnd(11)} ${"Profit".padStart(10)} ${"Trades".padStart(6)}`);
segments.forEach((range, index) => {
  const trades = evolutionTrades.filter((trade) => trade.segment === range.name).length;
  console.log(
    `${range.name.padEnd(10)} ${range.start.padEnd(11)} ${range.end.padEnd(11)} ` +
    `${String(segmentProfits[index]?.profit.toFixed(2)).padStart(10)} ${String(trades).padStart(6)}`
  );
});
console.log("--- Selection (qualification) ---");
console.log(`selectionBlockScore: ${(selectionBlockScore * 100).toFixed(2)}% (mean of ${selectionBlocks.length} block returns)`);
console.log(`worstBlock:   ${worstBlock}`);
console.log(`bestBlock:    ${bestBlock}`);
console.log(`robustnessBlock: ${robustnessBlock.range.name}`);
console.log(`trades:           ${selectionEvidence.trades.length}`);
for (const block of selectionBlocks) {
  console.log(`  ${block.range.name.padEnd(8)} ${block.range.start} → ${block.range.end}  return ${(block.returnFraction * 100).toFixed(2)}%  dd ${block.maxDrawdownPct.toFixed(1)}%  trades ${block.trades}`);
}
console.log("--- Robustness protocol ---");
console.log(`status:           ${robustness.status} (${robustness.priceScenarios} price, ${robustness.parameterScenarios} parameter)`);
console.log(`parameterProbes:  ${robustness.parameterProbes === "tested" ? "tested" : "none declared (threshold fragility unmeasured)"}`);
console.log(`worstReturn:      ${robustness.worstReturn === null ? "n/a" : `${(robustness.worstReturn * 100).toFixed(2)}%`}`);
console.log(`worstAlpha:       ${robustness.worstAlpha === null ? "n/a" : `${(robustness.worstAlpha * 100).toFixed(2)}%`}`);
console.log(`retainedProfit:   ${robustness.retainedProfit === null ? "n/a" : `${(robustness.retainedProfit * 100).toFixed(1)}%`}`);
console.log(`higherCostReturn: ${robustness.higherCostReturn === null ? "n/a" : `${(robustness.higherCostReturn * 100).toFixed(2)}%`}`);
console.log(`removedSymbol:    ${robustness.removedSymbol ?? "none"} → ${robustness.withoutBestSymbolReturn === null ? "n/a" : `${(robustness.withoutBestSymbolReturn * 100).toFixed(2)}%`}`);
console.log("--- Confidence ---");
console.log(`evidenceTrades:   ${confidence.evidenceTrades} over ${confidence.models.length} model lineage(s)`);
console.log(`fallback:         ${confidence.fallback === null ? "n/a" : `${confidence.fallback}`}`);
console.log("---");
console.log(`constraintFailures: ${constraintFailures.length ? constraintFailures.join(",") : "none"}`);
console.log(`promotable:       ${promotable ? "yes" : "no"}`);
console.log(`score: ${finalScore.toFixed(6)}`);

// ─── Artifact output ──────────────────────────────────────────────────────────
// `checks` is intentionally empty: the generic harness rejects acceptance on
// any failed check, but these gates are enforced at promotion only (see
// summary.constraintFailures, read by the workflow hook). Lineage acceptance
// follows the score gradient alone.

function periodSummary(periods: EvaluationPeriods) {
  return {
    training: { start: periods.training.start, end: periods.training.end },
    evolution: { start: periods.evolution.start, end: periods.evolution.end },
    selection: { start: periods.selection.start, end: periods.selection.end },
    finalTest: { start: periods.finalTest.start, end: periods.finalTest.end },
  };
}

const artifact = {
  provenance: { ...provenance, dataSha256 },
  trialRegistration,
  candidateArchive,
  engineVersion: SCHEMA_VERSION,
  evidenceStage: "development",
  primary: {
    name: "walkForwardScore",
    value: Number(finalScore.toFixed(6)),
    direction: "maximize",
  },
  checks: [] as Array<{ name: string; passed: boolean; value?: number; threshold?: number }>,
  secondary: [
    { name: "evolutionReturnPct", value: Number((evolution.score.returnFraction * 100).toFixed(4)), direction: "maximize" },
    { name: "evolutionAlphaPct", value: evolution.score.alpha === null ? 0 : Number((evolution.score.alpha * 100).toFixed(4)), direction: "maximize" },
    { name: "evolutionMaxDrawdownPct", value: Number(evolution.score.maxDrawdownPct.toFixed(2)), direction: "minimize" },
    { name: "selectionBlockScorePct", value: Number((selectionBlockScore * 100).toFixed(4)), direction: "maximize" },
    { name: "selectionReturnPct", value: Number((selectionBlockScore * 100).toFixed(4)), direction: "maximize" },
    { name: "selectionMaxDrawdownPct", value: Number(Math.max(...selectionBlocks.map((block) => block.maxDrawdownPct)).toFixed(2)), direction: "minimize" },
    { name: "totalEvolutionTrades", value: evolution.score.totalTrades, direction: "maximize" },
    {
      name: "evolutionWinRate",
      value: Number((evolution.score.totalTrades > 0 ? evolution.score.winRate : 0).toFixed(2)),
      direction: "maximize",
    },
    { name: "worstPerturbedReturnPct", value: robustness.worstReturn === null ? 0 : Number((robustness.worstReturn * 100).toFixed(4)), direction: "maximize" },
  ],
  segments: segments.map((range, index) => ({
    name: range.name,
    group: "segment",
    value: segmentProfits[index]?.profit ?? 0,
    passed: (segmentProfits[index]?.profit ?? 0) > 0,
  })),
  diagnostics: {
    evaluation: {
      mode: "frozen-periods",
      scoringModel: "evolution-return-v1",
      portfolio,
      dbPath: config.dbPath,
      historyEnd: periods.historyEnd,
      reservedHoldout: periods.reservedHoldout,
      periods: periodSummary(periods),
      segmentMonths: config.segmentMonths ?? SEGMENT_MONTHS,
      marketSeries,
      marketFilter: config.marketFilter,
      riskOffAction: config.riskOffAction,
      timesfm: features?.metadata ?? null,
      minAvgTradedValue: MIN_AVG_TRADED_VALUE,
      selectionMetric: config.metric,
      maxHoldSessions: config.maxHoldSessions,
      purgeSessions: config.purgeSessions,
      selectionBlocks: config.selectionBlocks,
      initialCapital: INITIAL_CAPITAL,
      // Each block ran as an independent portfolio (flat start, liquidated at
      // the block end) — unlike one continuous backtest. Mirrors ShareAnalysis's disclosure.
      selectionExecutionNote: "Each selection block starts flat, purges its initial sessions, and liquidates at its end; positions never span a block boundary.",
    },
    exposure: {
      evolution: exposure,
      blocks: selectionBlocks.map(block => ({ name: block.range.name, ...block.backtest.raw.exposure })),
    },
    returns: {
      evolutionReturn: Number(evolution.score.returnFraction.toFixed(6)),
      evolutionAnnualizedReturn: evolution.score.annualizedReturn === null ? null : Number(evolution.score.annualizedReturn.toFixed(6)),
      evolutionAlpha: evolution.score.alpha === null ? null : Number(evolution.score.alpha.toFixed(6)),
      evolutionMaxDrawdownPct: Number(evolution.score.maxDrawdownPct.toFixed(2)),
      selectionReturn: Number(selectionBlockScore.toFixed(6)),
      selectionBlockScore: Number(selectionBlockScore.toFixed(6)),
      selectionAlpha: (() => {
        const alphas = selectionBlocks.map((block) => block.score.alpha).filter((alpha) => alpha !== null);
        return alphas.length === 0 ? null : Number((alphas.reduce((sum, alpha) => sum + alpha!, 0) / alphas.length).toFixed(6));
      })(),
      selectionMaxDrawdownPct: Number(Math.max(...selectionBlocks.map((block) => block.maxDrawdownPct)).toFixed(2)),
    },
    segments: segments.map((range, index) => {
      const trades = evolutionTrades.filter((trade) => trade.segment === range.name);
      return {
        name: range.name,
        start: range.start,
        end: range.end,
        profit: segmentProfits[index]?.profit ?? 0,
        totalTrades: trades.length,
        winRate: Number((trades.length > 0
          ? trades.filter((trade) => trade.profit > 0).length / trades.length * 100
          : 0).toFixed(2)),
      };
    }),
    segmentProfits,
    blocks: selectionBlocks.map((block) => ({
      name: block.range.name,
      start: block.range.start,
      end: block.range.end,
      boundaryStart: block.range.boundaryStart,
      purgeSessions: block.range.purgeSessions,
      returnFraction: Number(block.returnFraction.toFixed(6)),
      maxDrawdownPct: Number(block.maxDrawdownPct.toFixed(2)),
      trades: block.trades,
      winRate: Number(block.winRate.toFixed(2)),
      equity: block.equity,
    })),
    selectionBlockScore: Number(selectionBlockScore.toFixed(6)),
    worstBlock,
    bestBlock,
    omittedOldestDates: selectionEvidence.omittedOldestDates,
    purgeSessions: selectionEvidence.purgeSessions,
  },
  generatedAt: new Date().toISOString(),
  mode: "frozen-periods",
  symbols: config.symbols,
  maxPositions: MAX_POSITIONS,
  executionCosts: config.executionCosts,
  summary: {
    walkForwardScore: Number(finalScore.toFixed(6)),
    evolutionReturn: Number(evolution.score.returnFraction.toFixed(6)),
    selectionBlockScore: Number(selectionBlockScore.toFixed(6)),
    selectionBlockCount: selectionBlocks.length,
    selectionReturn: Number(selectionBlockScore.toFixed(6)),
    selectionMetric: config.metric,
    initialCapital: INITIAL_CAPITAL,
    robustnessBlock: robustnessBlock.range.name,
    promotable,
    constraintFailures,
    totalEvolutionTrades: evolution.score.totalTrades,
    totalSelectionTrades: selectionEvidence.trades.length,
    robustness,
    confidence,
  },
  trades: evolutionTrades.map((trade) => ({
    ...trade,
    target: trade.target === null ? null : Number(trade.target.toFixed(4)),
    profit: Number(trade.profit.toFixed(2)),
  })),
};

mkdirSync(".autoresearch/trade-long", { recursive: true });
writeFileSync(ARTIFACT_PATH, `${JSON.stringify(artifact, null, 2)}\n`);
