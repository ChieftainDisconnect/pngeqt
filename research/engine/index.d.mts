// Types for the vendored engine. The implementation is JavaScript; this file
// is the typed contract its callers compile against.

export declare const SCHEMA_VERSION: "trading-strategy-engine.v4";

export interface EngineCandle {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface PortfolioBacktestContext {
  timesfm_forecasts?: import("./timesfm-context.mjs").TimesfmForecasts;
  symbols: Record<string, EngineCandle[]>;
  initial_capital?: number;
  risk_per_trade?: number;
  max_hold_days?: number | null;
  max_positions?: number;
  min_avg_traded_value?: number;
  /** Limit proposal input to the strategy's declared history window. */
  strategy_lookback_days?: number;
  /** Reuse deterministic strategy proposals within a backtest. */
  cache_strategy_proposals?: boolean;
  hurdle_rate?: number;
  execution_costs?: {
    brokerage_per_side?: number;
    slippage_bps_per_side?: number;
  };
  market_index?: Array<{ date: string; close: number }>;
  market_filter?: import("./market-regime.mjs").MarketFilter;
  risk_off_action?: import("./market-regime.mjs").RiskOffAction;
  /** Exclude strategy warmup sessions from exposure reports. */
  reporting_start?: string;
}

export interface PortfolioBacktestOptions {
  /** Root that strategy paths resolve against. Defaults to the process cwd. */
  engineRoot?: string;
  /** Side used to build the default strategy path. Defaults to "long". */
  side?: string;
  /** Strategy path relative to engineRoot. */
  strategyPath?: string;
}

export interface PortfolioBacktestTrade {
  symbol: string;
  signalDate: string;
  entryDate: string;
  exitDate: string;
  entryPrice: number;
  exitPrice: number;
  stopLoss: number;
  target: number | null;
  qty: number;
  pnl: number;
  brokerage: number;
  slippage: number;
  maxHoldDays: number;
  heldSessions: number;
  setup?: string;
  regime?: string;
  strategyVersion?: string;
  adjustments?: Array<{ date: string; stopLoss: number; target: number | null; label: string }>;
  reason:
    | "stop"
    | "target"
    | "exit_signal"
    | "market_risk_off"
    | "deadline_open"
    | "deadline_close"
    | "liquidation";
}

export interface PortfolioBacktestResult {
  schemaVersion?: string;
  initialCapital: number;
  finalCapital: number;
  returnPct: number;
  totalTrades: number;
  maxDrawdownPct: number;
  riskPerTrade?: number;
  ruinProbability?: number;
  confidenceDrawdown?: number;
  sortino?: number;
  trades: PortfolioBacktestTrade[];
  capitalSeries: Array<{ date: string; capital: number }>;
  exposure: ExposureDiagnostics;
  [key: string]: unknown;
}

export interface ExposureDiagnostics {
  timeInvestedPct: number;
  cashDays: number;
  averageCashPct: number;
  turnoverMultiple: number;
  marketBlockedDays: number;
  profitFactor: number | null;
  maxHeldSessions: number;
  bySymbol: Record<string, number>;
  yearly: Array<{ year: string; start: string; end: string; returnPct: number;
    maxDrawdownPct: number; totalTrades: number; timeInvestedPct: number;
    cashDays: number; turnoverMultiple: number }>;
}

/** Run a portfolio backtest on the calling thread. */
export declare function runPortfolioBacktest(
  context: PortfolioBacktestContext,
  options?: PortfolioBacktestOptions,
): Promise<PortfolioBacktestResult>;

/**
 * Run a portfolio backtest on a worker thread. Backtests are CPU-bound, so
 * callers should cap how many run concurrently.
 */
export declare function runPortfolioBacktestInWorker(
  context: PortfolioBacktestContext,
  options?: PortfolioBacktestOptions,
): Promise<PortfolioBacktestResult>;
