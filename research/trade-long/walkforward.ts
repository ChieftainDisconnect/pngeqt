// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadTimesfmFeatures, validateTimesfmConfig, type TimesfmConfig } from "../../scripts/timesfm-features.js";
import type { TimesfmForecasts } from "../engine/timesfm-context.mjs";
import type { Candle } from "./strategy.js";
import { runPortfolioBacktestInWorker, SCHEMA_VERSION } from "../engine/index.mjs";
import type { PortfolioBacktestResult } from "../engine/index.mjs";
import { validateOptions, type MarketFilter, type RiskOffAction } from "../engine/market-regime.mjs";
import { openMarketDatabase, queryPrices } from "../../scripts/market-db.js";
import {
  annualize,
  calculateWindowScore,
  HURDLE_RATE,
  type WindowScore,
} from "./score-model.js";

export type { WindowScore };

// ─── Evaluation configuration ────────────────────────────────────────────────
// Period layout and execution costs live in autoresearch.config.json. The
// evaluation splits the research history into frozen evidence periods, aligned
// with ShareAnalysis:
//
//   training     → trainingEnd                  (forecast training only)
//   evolution    (trainingEnd, HE−2y]          per-attempt SCORE basis
//   selection    (HE−2y, HE]                   qualification basis, cut into
//                                              purged chronological blocks
//   finalTest    (HE, finalTestEnd]            SEALED — release command only
//
// `historyEnd` (HE) defaults to reserving the latest year of data. The
// resolved boundary is frozen on first use so a campaign's periods stay stable
// as new data arrives; the loop can never touch finalTest data.

export interface ExecutionCosts {
  brokeragePerSide: number;
  slippageBpsPerSide: number;
}

export interface EvaluationConfig {
  portfolio?: PortfolioSettings;
  marketSymbols?: Record<string, string>;
  marketFilter?: MarketFilter;
  riskOffAction?: RiskOffAction;
  trainingStart?: string;
  timesfm?: TimesfmConfig;
  /** Explicit final-test upper bound; sentinel resolves to the latest data. */
  finalTestEnd?: string;
  /** Explicit research-history cutoff; sentinel reserves the latest year. */
  historyEnd?: string;
  /** Intra-evolution diagnostic segment length (falsification/significance). */
  segmentMonths?: number;
  /** Declared holding mandate; proposals outliving it are invalid entries. */
  maxHoldSessions: number;
  /** Sessions purged from each selection block's start. */
  purgeSessions: number;
  /** Even chronological selection block count in [4, 16]. */
  selectionBlocks: number;
  /** Frozen selection metric, consumed by CSCV (PLAN-C). */
  metric: "sharpe" | "mean_return";
  /** Chronological walk-forward training window. */
  trainSessions: number;
  /** Chronological walk-forward test window. */
  testSessions: number;
  /**
   * Require a declared parameter surface for promotion. Off by default: only a
   * template-driven strategy exposes probe-able parameters, and the remaining
   * stresses still gate every candidate.
   */
  requireParameterProbes?: boolean;
  dbPath: string;
  symbols: string[];
  trainingEnd: string;
  executionCosts: ExecutionCosts;
}

export interface PortfolioSettings {
  initialCapital: number;
  maxPositions: number;
  minAvgTradedValue: number;
}

export function resolvePortfolioSettings(value: Partial<PortfolioSettings> = {}): PortfolioSettings {
  const result = { initialCapital: 10_000, maxPositions: 2, minAvgTradedValue: 2_000_000, ...value };
  if (!Number.isFinite(result.initialCapital) || result.initialCapital <= 0 ||
      !Number.isInteger(result.maxPositions) || result.maxPositions < 1 ||
      !Number.isFinite(result.minAvgTradedValue) || result.minAvgTradedValue < 0) {
    throw new Error("portfolio requires positive initialCapital, positive integer maxPositions and non-negative minAvgTradedValue");
  }
  return result;
}

export const LOOKBACK_DAYS = 90;
export const INITIAL_CAPITAL = 10_000;
// 1% risk per trade. With 2 concurrent positions this lifts risk-sized exposure
// from ~40% to ~66-100% of capital (stop-width dependent), so the book can be
// meaningfully invested in favourable regimes while staying below the
// ~50%/position capital cap for normal stops and holding portfolio heat to a
// defensible 2%.
export const RISK_FRACTION = 0.01;
// Engine diagnostic hurdle (percent) for the Sortino ratio.
export const ENGINE_HURDLE_RATE_PCT = 5.0;
// Intra-evolution diagnostic segments (months).
export const SEGMENT_MONTHS = 6;
// Sentinel: omitted or 9999-12-31 reserves the latest year as final test.
export const HISTORY_END_SENTINEL = "9999-12-31";
// Market-context series provided to strategies as an optional second argument.
// Local-market context only, keyed by generic role so strategy logic stays
// portable across exchanges. No foreign lead market (e.g. an overnight US
// index): that is a region-specific artifact that does not transfer.
export const MARKET_SYMBOLS: Record<string, string> = {
  index: "^AXJO",
  volatility: "^AXVI",
};
const STRATEGY_PATH = "research/trade-long/strategy.ts";
const WINDOWED_STRATEGY_PATH = ".autoresearch/trade-long/windowed-strategy.ts";
const MARKET_CONTEXT_PATH = ".autoresearch/trade-long/market-context.json";
const PERIODS_STATE_PATH = ".autoresearch/trade-long/periods.json";

export function loadEvaluationConfig(configPath = "autoresearch.config.json"): EvaluationConfig {
  return parseEvaluationConfig(JSON.parse(readFileSync(configPath, "utf8")));
}

export function parseEvaluationConfig(raw: {
    evaluation?: Partial<EvaluationConfig>;
    executionCosts?: Partial<ExecutionCosts>;
  }): EvaluationConfig {
  const evaluation = raw.evaluation;
  if (!evaluation) throw new Error("autoresearch.config.json must define evaluation");
  const marketFilter = evaluation.marketFilter === undefined ? "none" : evaluation.marketFilter;
  const riskOffAction = evaluation.riskOffAction === undefined ? "block_entries" : evaluation.riskOffAction;
  validateOptions(marketFilter, riskOffAction);
  if (marketFilter !== "none" && !(evaluation.marketSymbols ?? MARKET_SYMBOLS).index) {
    throw new Error("evaluation.marketSymbols.index is required for a market filter");
  }
  for (const field of ["historyEnd", "finalTestEnd"] as const) {
    const value = evaluation[field];
    if (value !== undefined && value !== HISTORY_END_SENTINEL && !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      throw new Error(`evaluation.${field} must be YYYY-MM-DD or the ${HISTORY_END_SENTINEL} sentinel`);
    }
  }
  if (evaluation.timesfm) {
    validateTimesfmConfig(evaluation.timesfm);
  }
  if (evaluation.requireParameterProbes !== undefined &&
      typeof evaluation.requireParameterProbes !== "boolean") {
    throw new Error("evaluation.requireParameterProbes must be a boolean");
  }
  if (evaluation.marketSymbols !== undefined && (!evaluation.marketSymbols ||
      Array.isArray(evaluation.marketSymbols) || typeof evaluation.marketSymbols !== "object" ||
      Object.entries(evaluation.marketSymbols).some(([key, symbol]) =>
        !["index", "volatility"].includes(key) || typeof symbol !== "string" || !symbol.trim()))) {
    throw new Error("marketSymbols must map index/volatility to local-market symbols, or be empty");
  }
  if (evaluation.trainingStart !== undefined &&
      (!/^\d{4}-\d{2}-\d{2}$/.test(evaluation.trainingStart) || evaluation.trainingStart > evaluation.trainingEnd!)) {
    throw new Error("trainingStart must be YYYY-MM-DD and no later than trainingEnd");
  }
  const {
    dbPath, symbols, trainingEnd, segmentMonths,
  } = evaluation;
  if (typeof dbPath !== "string" || !dbPath) throw new Error("evaluation.dbPath is required");
  if (!Array.isArray(symbols) || symbols.length === 0) {
    throw new Error("evaluation.symbols must be a non-empty array");
  }
  if (typeof trainingEnd !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(trainingEnd)) {
    throw new Error("evaluation.trainingEnd must be a YYYY-MM-DD string");
  }
  const resolvedSegmentMonths = segmentMonths === undefined ? SEGMENT_MONTHS : segmentMonths;
  if (!Number.isInteger(resolvedSegmentMonths) || resolvedSegmentMonths <= 0) {
    throw new Error("evaluation.segmentMonths must be a positive integer");
  }
  const maxHoldSessions = evaluation.maxHoldSessions === undefined ? 15 : evaluation.maxHoldSessions;
  if (!Number.isInteger(maxHoldSessions) || maxHoldSessions <= 0) {
    throw new Error("evaluation.maxHoldSessions must be a positive integer");
  }
  const purgeSessions = evaluation.purgeSessions === undefined ? 15 : evaluation.purgeSessions;
  if (!Number.isInteger(purgeSessions) || purgeSessions < Math.max(maxHoldSessions, 10)) {
    throw new Error("evaluation.purgeSessions must cover max(maxHoldSessions, 10)");
  }
  const selectionBlocks = evaluation.selectionBlocks === undefined ? 8 : evaluation.selectionBlocks;
  if (!Number.isInteger(selectionBlocks) || selectionBlocks < 4 || selectionBlocks > 16 || selectionBlocks % 2 !== 0) {
    throw new Error("evaluation.selectionBlocks must be an even integer from 4 to 16");
  }
  const metric = evaluation.metric === undefined ? "sharpe" : evaluation.metric;
  if (metric !== "sharpe" && metric !== "mean_return") {
    throw new Error('evaluation.metric must be "sharpe" or "mean_return"');
  }
  const trainSessions = evaluation.trainSessions === undefined ? 126 : evaluation.trainSessions;
  if (!Number.isInteger(trainSessions) || trainSessions <= 0) {
    throw new Error("evaluation.trainSessions must be a positive integer");
  }
  const testSessions = evaluation.testSessions === undefined ? 63 : evaluation.testSessions;
  if (!Number.isInteger(testSessions) || testSessions <= 0) {
    throw new Error("evaluation.testSessions must be a positive integer");
  }
  const brokeragePerSide = raw.executionCosts?.brokeragePerSide;
  const slippageBpsPerSide = raw.executionCosts?.slippageBpsPerSide;
  if (
    typeof brokeragePerSide !== "number" || !Number.isFinite(brokeragePerSide) || brokeragePerSide < 0 ||
    typeof slippageBpsPerSide !== "number" || !Number.isFinite(slippageBpsPerSide) || slippageBpsPerSide < 0
  ) {
    throw new Error("executionCosts must define non-negative brokeragePerSide and slippageBpsPerSide");
  }
  return {
    trainingStart: evaluation.trainingStart,
    requireParameterProbes: evaluation.requireParameterProbes === true,
    historyEnd: evaluation.historyEnd,
    finalTestEnd: evaluation.finalTestEnd,
    segmentMonths: resolvedSegmentMonths,
    maxHoldSessions,
    purgeSessions,
    selectionBlocks,
    metric,
    trainSessions,
    testSessions,
    timesfm: evaluation.timesfm,
    dbPath,
    symbols: symbols as string[],
    trainingEnd: trainingEnd as string,
    executionCosts: { brokeragePerSide, slippageBpsPerSide },
    portfolio: resolvePortfolioSettings(evaluation.portfolio),
    marketSymbols: evaluation.marketSymbols ?? MARKET_SYMBOLS,
    marketFilter,
    riskOffAction,
  };
}

// ─── Frozen evidence periods ─────────────────────────────────────────────────

export interface DateRange {
  name: string;
  start: string;
  end: string;
}

function addMonths(date: string, months: number): string {
  const [year, month, day] = date.split("-").map(Number);
  const total = (year * 12 + (month - 1)) + months;
  const newYear = Math.floor(total / 12);
  const newMonth = (total % 12) + 1;
  return `${newYear}-${String(newMonth).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function addYears(date: string, years: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCFullYear(d.getUTCFullYear() + years);
  return d.toISOString().slice(0, 10);
}

function previousDay(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

function nextDay(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

export interface EvaluationPeriods {
  training: DateRange;
  evolution: DateRange;
  selection: DateRange;
  finalTest: DateRange;
  /** Resolved research-history cutoff: the last day of the selection period. */
  historyEnd: string;
  /** Resolved final-test upper bound (inclusive last day). */
  finalTestEnd: string;
  /** True when historyEnd was resolved from the sentinel, not configured. */
  reservedHoldout: boolean;
}

// Pure period resolution from the latest configured-symbol date. Bounds are
// inclusive first/last trading days: each period starts strictly after the
// previous boundary and ends at its own boundary. `frozenHistoryEnd` replays
// a previously frozen boundary (campaign resume); omit it to resolve fresh.
export function resolvePeriods(
  config: EvaluationConfig,
  latestDate: string,
  frozenHistoryEnd?: string,
): EvaluationPeriods {
  const explicitHistoryEnd = config.historyEnd && config.historyEnd !== HISTORY_END_SENTINEL
    ? config.historyEnd : null;
  const historyEnd = frozenHistoryEnd ?? explicitHistoryEnd ?? addYears(latestDate, -1);
  const reservedHoldout = explicitHistoryEnd === null;

  const selectionEnd = historyEnd;
  const selectionStart = nextDay(addYears(historyEnd, -2));
  const evolutionEnd = addYears(historyEnd, -2);
  const evolutionStart = nextDay(config.trainingEnd);
  const finalTestStart = nextDay(historyEnd);

  if (evolutionStart > evolutionEnd) {
    throw new Error(
      `selection period must follow training: training ends ${config.trainingEnd}, ` +
      `selection starts ${selectionStart}; reserve at least two years of selection data after training`
    );
  }
  if (frozenHistoryEnd === undefined && explicitHistoryEnd !== null && latestDate <= historyEnd) {
    throw new Error(
      `explicit historyEnd ${historyEnd} requires later price data for the final test (latest is ${latestDate}); ` +
      "the final test never falls back inside the research history"
    );
  }

  return {
    training: { name: "training", start: config.trainingStart ?? "", end: config.trainingEnd },
    evolution: { name: "evolution", start: evolutionStart, end: evolutionEnd },
    selection: { name: "selection", start: selectionStart, end: selectionEnd },
    finalTest: { name: "finalTest", start: finalTestStart, end: latestDate },
    historyEnd,
    finalTestEnd: latestDate,
    reservedHoldout,
  };
}

interface FrozenPeriods {
  symbols: string[];
  trainingEnd: string;
  historyEnd: string;
  reservedHoldout: boolean;
  frozenAt: string;
}

// Resolve periods once per campaign and freeze the historyEnd boundary, so a
// running campaign's evidence periods stay stable as new data arrives. A
// changed symbol set or training boundary invalidates the campaign.
export function loadEvaluationPeriods(
  cwd: string,
  config: EvaluationConfig,
  latestDate: string,
): EvaluationPeriods {
  const statePath = path.join(cwd, PERIODS_STATE_PATH);
  if (!existsSync(statePath)) {
    const fresh = resolvePeriods(config, latestDate);
    const frozen: FrozenPeriods = {
      symbols: config.symbols,
      trainingEnd: config.trainingEnd,
      historyEnd: fresh.historyEnd,
      reservedHoldout: fresh.reservedHoldout,
      frozenAt: new Date().toISOString(),
    };
    mkdirSync(path.dirname(statePath), { recursive: true });
    writeFileSync(statePath, `${JSON.stringify(frozen, null, 2)}\n`);
    return fresh;
  }
  const frozen = JSON.parse(readFileSync(statePath, "utf8")) as FrozenPeriods;
  if (JSON.stringify(frozen.symbols) !== JSON.stringify(config.symbols) ||
      frozen.trainingEnd !== config.trainingEnd) {
    throw new Error(
      "evaluation basis changed (symbols or trainingEnd); remove " +
      `${PERIODS_STATE_PATH} and existing scores to start a new campaign`
    );
  }
  const explicit = config.historyEnd && config.historyEnd !== HISTORY_END_SENTINEL
    ? config.historyEnd : null;
  if (explicit !== null && explicit !== frozen.historyEnd) {
    throw new Error(
      `historyEnd changed from ${frozen.historyEnd} to ${explicit}; remove ` +
      `${PERIODS_STATE_PATH} and existing scores to start a new campaign`
    );
  }
  // Recompute with the frozen boundary: research periods stay frozen while the
  // final test extends with newly loaded data.
  return resolvePeriods(config, latestDate, frozen.historyEnd);
}

// Intra-evolution diagnostic segments (falsification attacks and the
// significance bootstrap group trades by these; they never define the score).
export function segmentRanges(evolution: DateRange, months: number): DateRange[] {
  const segments: DateRange[] = [];
  for (let start = evolution.start; start <= evolution.end; start = addMonths(start, months)) {
    const nextStart = addMonths(start, months);
    segments.push({
      name: `segment-${segments.length + 1}`,
      start,
      end: nextStart <= evolution.end ? previousDay(nextStart) : evolution.end,
    });
  }
  return segments;
}

// ─── Data loading ────────────────────────────────────────────────────────────

interface RawCandle {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  adj_close: number;
  volume: number;
}

function adjustCandles(raw: RawCandle[]): Candle[] {
  return raw.map(r => {
    const factor = r.close !== 0 ? r.adj_close / r.close : 1;
    return {
      date: r.date,
      open: r.open * factor,
      high: r.high * factor,
      low: r.low * factor,
      close: r.adj_close,
      volume: r.volume,
    };
  });
}

function querySymbols(dbPath: string, symbols: string[]): Record<string, RawCandle[]> {
  const db = openMarketDatabase(dbPath);
  try {
    return queryPrices(db, symbols) as Record<string, RawCandle[]>;
  } finally {
    db.close();
  }
}

export function loadAllCandles(config: EvaluationConfig): Record<string, Candle[]> {
  const raw = querySymbols(config.dbPath, config.symbols);
  const result: Record<string, Candle[]> = {};
  for (const symbol of config.symbols) {
    const rows = raw[symbol] ?? [];
    if (rows.length < LOOKBACK_DAYS) {
      throw new Error(`not enough ${symbol} rows for ${LOOKBACK_DAYS}-day strategy window: ${rows.length}`);
    }
    result[symbol] = adjustCandles(rows);
  }
  return result;
}

// Market-context series keyed by logical name (index/volatility). Missing
// series are simply omitted so evaluation still works if a symbol has no data.
export function loadMarketCandles(config: EvaluationConfig): Record<string, Candle[]> {
  const marketSymbols = config.marketSymbols ?? MARKET_SYMBOLS;
  const raw = querySymbols(config.dbPath, Object.values(marketSymbols));
  const context: Record<string, Candle[]> = {};
  for (const name of Object.keys(marketSymbols)) {
    const rows = raw[marketSymbols[name]] ?? [];
    if (rows.length >= LOOKBACK_DAYS) {
      context[name] = adjustCandles(rows);
    }
  }
  return context;
}

export function writeMarketContext(config: EvaluationConfig): string[] {
  const context = loadMarketCandles(config);
  mkdirSync(".autoresearch/trade-long", { recursive: true });
  writeFileSync(MARKET_CONTEXT_PATH, JSON.stringify(context));
  return Object.keys(context);
}

export function dataEndDate(allCandles: Record<string, Candle[]>): string {
  let end = "";
  for (const candles of Object.values(allCandles)) {
    const last = candles[candles.length - 1]?.date ?? "";
    if (last > end) end = last;
  }
  return end;
}

// ─── Windowed backtest via the shared engine ─────────────────────────────────

// The engine's own declaration is the contract; do not restate its shape here.
type SharedPortfolioResult = PortfolioBacktestResult;

export interface WindowTrade {
  symbol: string;
  setup: string;
  regime: string;
  strategyVersion: string;
  signalDate: string;
  entryDate: string;
  exitDate: string;
  entry: number;
  exitPrice: number;
  stopLoss: number;
  target: number | null;
  shares: number;
  profit: number;
  brokerage: number;
  slippage: number;
  reason: string;
}

export interface WindowBacktest {
  raw: SharedPortfolioResult;
  trades: WindowTrade[];
  capitalSeries: Array<{ date: string; capital: number }>;
}

export interface WindowResult {
  range: DateRange;
  backtest: WindowBacktest;
  score: WindowScore;
  windowDates: string[];
}

// The windowed wrapper trims history to the strategy lookback and attaches the
// market-context series (sliced with no lookahead) as an optional second
// strategy argument. One wrapper per base strategy path.
function ensureWindowedStrategy(baseRelPath: string, wrapperRelPath: string): string {
  mkdirSync(".autoresearch/trade-long", { recursive: true });
  writeFileSync(
    wrapperRelPath,
    [
      `import { readFileSync } from "node:fs";`,
      `import { proposeTrade as baseProposeTrade } from "../../${baseRelPath}";`,
      `export { STRATEGY_BOILERPLATE } from "../../${baseRelPath}";`,
      "let marketContext = {};",
      "try {",
      `  marketContext = JSON.parse(readFileSync(${JSON.stringify(MARKET_CONTEXT_PATH)}, "utf8"));`,
      "} catch {}",
      "const marketNames = Object.keys(marketContext);",
      "// Local index/volatility bars for date d are known at the local close of",
      "// d, so no series is lagged. (A foreign lead market would need lagging,",
      "// but none are provided — the strategy must stay portable.)",
      "const LAGGED = {};",
      "function marketAsOf(lastDate) {",
      "  const market = {};",
      "  for (const name of marketNames) {",
      "    const series = marketContext[name];",
      "    const usable = LAGGED[name]",
      "      ? (date) => date < lastDate",
      "      : (date) => date <= lastDate;",
      "    let hi = series.length;",
      "    let lo = 0;",
      "    while (lo < hi) {",
      "      const mid = (lo + hi) >> 1;",
      "      if (usable(series[mid].date)) lo = mid + 1; else hi = mid;",
      "    }",
      `    market[name] = series.slice(Math.max(0, lo - ${LOOKBACK_DAYS}), lo);`,
      "  }",
      "  return market;",
      "}",
      "export function proposeTrade(history, suppliedMarket) {",
      `  const trimmed = history.slice(-${LOOKBACK_DAYS});`,
      "  const lastDate = trimmed[trimmed.length - 1]?.date ?? \"\";",
      "  return baseProposeTrade(trimmed, { ...suppliedMarket, ...marketAsOf(lastDate) });",
      "}",
      "",
    ].join("\n"),
  );
  return wrapperRelPath;
}

function ensureDefaultWindowedStrategy(): string {
  return ensureWindowedStrategy(STRATEGY_PATH, WINDOWED_STRATEGY_PATH);
}

export interface BacktestFeatures {
  timesfm?: TimesfmForecasts;
  portfolio?: PortfolioSettings;
  /** Holding mandate enforced by the engine (invalid entries are skipped). */
  maxHoldSessions?: number;
  marketFilter?: MarketFilter;
  riskOffAction?: RiskOffAction;
  /** Full benchmark history, including before the scored window. */
  marketIndex?: Array<{ date: string; close: number }>;
}

/** Execution settings shared by evolution, selection, robustness and release. */
export function executionFeatures(config: EvaluationConfig): BacktestFeatures {
  const marketFilter = config.marketFilter ?? "none";
  const benchmark = (config.marketSymbols ?? MARKET_SYMBOLS).index;
  if (marketFilter !== "none" && !benchmark) throw new Error("evaluation.marketSymbols.index is required for a market filter");
  const marketIndex = marketFilter === "none" ? undefined :
    adjustCandles(querySymbols(config.dbPath, [benchmark])[benchmark] ?? [])
      .map(({ date, close }) => ({ date, close }));
  return {
    portfolio: resolvePortfolioSettings(config.portfolio),
    maxHoldSessions: config.maxHoldSessions,
    marketFilter,
    riskOffAction: config.riskOffAction ?? "block_entries",
    marketIndex,
  };
}

export function trainingForecastRange(config: EvaluationConfig): DateRange {
  if (config.trainingStart) return { name: "training", start: config.trainingStart, end: config.trainingEnd };
  const db = new DatabaseSync(config.dbPath, { readOnly: true });
  try {
    const query = db.prepare("SELECT MIN(date) AS first FROM prices WHERE symbol = ? AND date <= ?");
    const starts = config.symbols.map(symbol => {
      const first = query.get(symbol, config.trainingEnd)?.first;
      if (typeof first !== "string") throw new Error(`No training data for ${symbol}`);
      return first;
    });
    return { name: "training", start: starts.sort()[0], end: config.trainingEnd };
  } finally { db.close(); }
}

/** Latest configured-symbol date, capped by an explicit finalTestEnd. */
export function latestDataDate(config: EvaluationConfig): string {
  const db = new DatabaseSync(config.dbPath, { readOnly: true });
  try {
    const query = db.prepare("SELECT MAX(date) AS last FROM prices WHERE symbol = ? AND date <= ?");
    const cap = config.finalTestEnd && config.finalTestEnd !== HISTORY_END_SENTINEL
      ? config.finalTestEnd : HISTORY_END_SENTINEL;
    const latest = config.symbols.map(symbol => {
      const last = query.get(symbol, cap)?.last;
      if (typeof last !== "string") throw new Error(`No evaluation data for ${symbol}`);
      return last;
    }).sort().at(-1)!;
    return latest;
  } finally { db.close(); }
}

/** Pure period resolution for forecast coverage across the research history. */
export function researchForecastRanges(config: EvaluationConfig): DateRange[] {
  const periods = resolvePeriods(config, latestDataDate(config));
  return [
    periods.training,
    periods.evolution,
    periods.selection,
    periods.finalTest,
  ];
}

export function loadEvaluationFeatures(config: EvaluationConfig, ranges?: DateRange[]) {
  if (!config.timesfm) return undefined;
  return loadTimesfmFeatures(config.timesfm, config.symbols, ranges ?? researchForecastRanges(config));
}

function sliceWindow(
  allCandles: Record<string, Candle[]>,
  range: DateRange,
): Record<string, Candle[]> {
  const sliced: Record<string, Candle[]> = {};
  for (const [symbol, candles] of Object.entries(allCandles)) {
    let startIdx = candles.findIndex((candle) => candle.date >= range.start);
    if (startIdx === -1) continue;
    let endIdx = candles.length - 1;
    while (endIdx >= 0 && candles[endIdx].date > range.end) endIdx--;
    if (endIdx < startIdx) continue;
    // Provide exactly the strategy lookback as warmup so the engine's first
    // eligible proposal lands on the window's first trading day.
    const warmupStart = Math.max(0, startIdx - LOOKBACK_DAYS);
    sliced[symbol] = candles.slice(warmupStart, endIdx + 1);
  }
  return sliced;
}

async function runSharedBacktest(
  windowCandles: Record<string, Candle[]>,
  costs: ExecutionCosts,
  features: BacktestFeatures = {},
  strategyPath?: string,
  range?: DateRange,
): Promise<WindowBacktest> {
  const portfolio = resolvePortfolioSettings(features.portfolio);
  const payload = {
    timesfm_forecasts: features.timesfm,
    symbols: windowCandles,
    initial_capital: portfolio.initialCapital,
    risk_per_trade: RISK_FRACTION,
    max_positions: portfolio.maxPositions,
    min_avg_traded_value: portfolio.minAvgTradedValue,
    strategy_lookback_days: LOOKBACK_DAYS,
    cache_strategy_proposals: true,
    hurdle_rate: ENGINE_HURDLE_RATE_PCT,
    max_hold_days: features.maxHoldSessions ?? null,
    market_filter: features.marketFilter ?? "none",
    risk_off_action: features.riskOffAction ?? "block_entries",
    market_index: features.marketIndex?.filter(point => !range || point.date <= range.end),
    reporting_start: range?.start,
    execution_costs: {
      brokerage_per_side: costs.brokeragePerSide,
      slippage_bps_per_side: costs.slippageBpsPerSide,
    },
  };

  const result = await runPortfolioBacktestInWorker(payload, {
    engineRoot: ".",
    side: "long",
    strategyPath: strategyPath ?? ensureDefaultWindowedStrategy(),
  });
  return normalizeBacktestResult(result);
}

function normalizeBacktestResult(result: PortfolioBacktestResult): WindowBacktest {
  if (result.schemaVersion !== SCHEMA_VERSION) {
    throw new Error(
      `shared portfolio runner returned schema ${String(result.schemaVersion)}; expected ${SCHEMA_VERSION}`
    );
  }
  return {
    raw: result,
    capitalSeries: result.capitalSeries.map((point) => ({
      date: String(point.date),
      capital: Number(point.capital),
    })),
    trades: result.trades.map((trade) => ({
      symbol: String(trade.symbol),
      setup: String(trade.setup || "shared-engine"),
      regime: String(trade.regime || trade.reason || "shared-engine"),
      strategyVersion: String(trade.strategyVersion || "shared-engine"),
      signalDate: String(trade.signalDate),
      entryDate: String(trade.entryDate),
      exitDate: String(trade.exitDate),
      entry: Number(trade.entryPrice),
      exitPrice: Number(trade.exitPrice),
      stopLoss: Number(trade.stopLoss),
      target: trade.target === null || trade.target === undefined ? null : Number(trade.target),
      shares: Number(trade.qty),
      profit: Number(trade.pnl),
      brokerage: Number(trade.brokerage),
      slippage: Number(trade.slippage),
      reason: String(trade.reason),
    })),
  };
}

function windowDatesFor(windowCandles: Record<string, Candle[]>, range: DateRange): string[] {
  const set = new Set<string>();
  for (const candles of Object.values(windowCandles)) {
    for (const candle of candles) {
      if (candle.date >= range.start) set.add(candle.date);
    }
  }
  return [...set].sort();
}

function scoreWindow(
  backtest: WindowBacktest,
  range: DateRange,
  windowDates: string[],
  initialCapital = INITIAL_CAPITAL,
): WindowScore {
  // Warmup days precede the window; score only the in-window equity path.
  const capitalSeries = backtest.capitalSeries.filter((point) => point.date >= range.start);
  return calculateWindowScore({
    initialCapital,
    trades: backtest.trades,
    capitalSeries,
    allDates: windowDates,
    ruinProbability: backtest.raw.ruinProbability,
    confidenceDrawdown: backtest.raw.confidenceDrawdown,
  });
}

export async function runWindow(
  allCandles: Record<string, Candle[]>,
  range: DateRange,
  costs: ExecutionCosts,
  features: BacktestFeatures = {},
  options: { strategyPath?: string } = {},
): Promise<WindowResult> {
  const windowCandles = sliceWindow(allCandles, range);
  if (Object.keys(windowCandles).length === 0) {
    throw new Error(`no symbol data inside window ${range.name} (${range.start}..${range.end})`);
  }
  const windowDates = windowDatesFor(windowCandles, range);
  const backtest = await runSharedBacktest(windowCandles, costs, features, options.strategyPath, range);
  return {
    range,
    backtest,
    score: scoreWindow(backtest, range, windowDates, features.portfolio?.initialCapital),
    windowDates,
  };
}

// Windowed strategy wrappers for arbitrary base strategies (robustness probes,
// confidence models, releases). Wrapper paths are deterministic per base path.
export function windowedStrategyPathFor(baseRelPath: string): string {
  const slug = baseRelPath.replaceAll(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").toLowerCase();
  return ensureWindowedStrategy(baseRelPath, `.autoresearch/trade-long/w-${slug}.ts`);
}

// Selection qualification runs the selection period as independent purged
// blocks (ShareAnalysis geometry): flat portfolio start, positions liquidated
// at the block end, and the oldest remainder dates disclosed and omitted.
export interface BlockRange extends DateRange {
  /** First session of the block, before the purge. */
  boundaryStart: string;
  purgeSessions: number;
}

export function selectionBlockRanges(
  selection: DateRange,
  sessions: string[],
  options: { blocks: number; purgeSessions: number; minSessions?: number },
): { blocks: BlockRange[]; omittedOldestDates: string[] } {
  const inside = sessions
    .filter((date) => date >= selection.start && date <= selection.end)
    .sort();
  const seen = new Set<string>();
  const dates = inside.filter((date) => (seen.has(date) ? false : (seen.add(date), true)));
  const blocks = options.blocks;
  if (!Number.isInteger(blocks) || blocks < 4 || blocks > 16 || blocks % 2 !== 0) {
    throw new Error("selection blocks must be an even count from 4 to 16");
  }
  const size = Math.floor(dates.length / blocks);
  const remainder = dates.length % blocks;
  const omittedOldestDates = dates.slice(0, remainder);
  const used = dates.slice(remainder);
  const minSessions = options.minSessions ?? 20;
  const ranges: BlockRange[] = [];
  for (let i = 0; i < blocks; i++) {
    const boundaryStart = used[i * size];
    const scoredStart = used[i * size + options.purgeSessions];
    const scoredEnd = used[(i + 1) * size - 1];
    if (boundaryStart === undefined || scoredStart === undefined || scoredEnd === undefined) {
      throw new Error("selection period too short for the configured block geometry");
    }
    const scoredCount = size - options.purgeSessions;
    if (scoredCount < minSessions) {
      throw new Error(
        `Need at least twenty scored sessions per block after purging (block ${i + 1} has ${Math.max(0, scoredCount)})`,
      );
    }
    ranges.push({
      name: `block-${i + 1}`,
      start: scoredStart,
      end: scoredEnd,
      boundaryStart,
      purgeSessions: options.purgeSessions,
    });
  }
  return { blocks: ranges, omittedOldestDates };
}

// Mean of block return fractions — the frozen selection score. ShareAnalysis
// ranks on the same pooled block matrix; do not fall back to the weaker fold
// (genetic-trader's min-of-2 rule is too harsh across 8 blocks).
export function selectionBlockScore(returnFractions: number[]): number {
  if (returnFractions.length === 0) throw new Error("no block returns");
  return returnFractions.reduce((sum, value) => sum + value, 0) / returnFractions.length;
}

export { annualize, HURDLE_RATE };
