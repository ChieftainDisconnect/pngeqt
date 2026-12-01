// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
export interface Candle {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface TradeProposal {
  side: "long";
  entry: {
    min: number;
    max: number;
  };
  stopLoss: number;
  /** null = no profit target; exit on stop, deadline, or exit signal only. */
  target: number | null;
  maxHoldDays: number;
  setup: string;
  regime: string;
  strategyVersion: string;
}

export const STRATEGY_BOILERPLATE = true;

/**
 * Optional market context passed by the evaluator as a second argument.
 * Each series is daily candles ending at the last date of `history` — no
 * lookahead. Series may be absent; strategies must work when `market` is
 * undefined or a series is missing.
 *
 * These are LOCAL-market context series only, keyed by generic role so the
 * strategy logic stays portable across markets. Do not rely on any foreign
 * lead market (e.g. an overnight US index) — that is a region-specific
 * artifact that will not transfer to other exchanges.
 *
 * - `index`: local broad-market index (currently ^AXJO for the ASX universe)
 * - `volatility`: local implied-volatility index (currently ^AXVI)
 *
 * Matching training CSVs are provided as training-data/market-<name>.csv.
 */
export interface MarketContext {
  index?: Candle[];
  volatility?: Candle[];
  /** Optional exact-date forecast. Percent units: 2 means +2%, not confidence. */
  timesfm?: { asOf: string; horizonDays: 10; predictedReturnPct: number };
}

/** Live state of an open position, supplied to adjustOpenPosition. */
export interface OpenPosition {
  entry: number;
  entryDate: string;
  stopLoss: number;
  target: number | null;
  daysOpen: number;
  maxHoldDays: number;
}

/**
 * Position management result, evaluated at each close after exits.
 * Updates apply next session. `stopLoss` tightens only (never below the
 * current stop). `target` may be replaced (finite, positive) or cleared
 * (null). `exit` exits at the next session's open. Stopping is optional:
 * return null to leave the position untouched. Entry-day positions are not
 * managed, so entry-day extrema never feed trailing calculations.
 */
export interface PositionAdjustment {
  stopLoss?: number;
  target?: number | null;
  exit?: "exit-triggered";
}

export function proposeTrade(
  _history: Candle[],
  _market?: MarketContext,
): TradeProposal | null {
  return null;
}

export function adjustOpenPosition(
  _history: Candle[],
  _position: OpenPosition,
  _market?: MarketContext,
): PositionAdjustment | null {
  return null;
}
