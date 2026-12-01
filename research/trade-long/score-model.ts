// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// Window scoring: return-only, annualization-aware. The score is the window's
// portfolio return fraction — it may be negative, and every robustness rule is
// evaluated separately by the promotion gates (see robustness.ts).

export interface ScoreTrade {
  symbol: string;
  profit: number;
  exitDate: string;
}

export interface ScoreEquityPoint {
  date: string;
  capital: number;
}

export interface WindowScoreInput {
  initialCapital: number;
  trades: ScoreTrade[];
  /** In-window equity path only; warmup days precede the window. */
  capitalSeries: ScoreEquityPoint[];
  /** In-window trading dates (for quarter diagnostics). */
  allDates: string[];
  ruinProbability?: number;
  confidenceDrawdown?: number;
}

export interface WindowScore {
  /** Portfolio return fraction over the window. May be negative. */
  score: number;
  returnFraction: number;
  earnedProfit: number;
  finalCapital: number;
  totalTrades: number;
  winRate: number;
  maxDrawdownPct: number;
  annualizedReturn: number | null;
  alpha: number | null;
  topTradeContributionPct: number;
  profitableQuarterRate: number;
  ruinProbability: number | null;
  confidenceDrawdown: number | null;
}

/** Annual hurdle subtracted from the annualized return for alpha. */
export const HURDLE_RATE = 0.05;

export function annualizationPower(from: string, to: string): number {
  const days = (Date.parse(to) - Date.parse(from)) / 86_400_000;
  return Number.isFinite(days) && days > 0 ? 365.2425 / days : Number.NaN;
}

export function annualize(totalReturn: number, from: string, to: string): number | null {
  const power = annualizationPower(from, to);
  const value = totalReturn > -1 ? (1 + totalReturn) ** power - 1 : Number.NaN;
  return Number.isFinite(value) ? value : null;
}

export function calculateWindowScore(input: WindowScoreInput): WindowScore {
  const trades = input.trades;
  const finalCapital = input.capitalSeries.length > 0
    ? input.capitalSeries[input.capitalSeries.length - 1].capital
    : input.initialCapital;
  const returnFraction = input.initialCapital > 0
    ? finalCapital / input.initialCapital - 1
    : 0;
  const earnedProfit = finalCapital - input.initialCapital;
  const wins = trades.filter((trade) => trade.profit > 0);
  const winRate = trades.length > 0 ? (wins.length / trades.length) * 100 : 0;

  let peakCapital = input.initialCapital;
  let maxDrawdownPct = 0;
  for (const point of input.capitalSeries) {
    if (point.capital > peakCapital) peakCapital = point.capital;
    const drawdownPct = peakCapital > 0 ? ((peakCapital - point.capital) / peakCapital) * 100 : 0;
    maxDrawdownPct = Math.max(maxDrawdownPct, drawdownPct);
  }

  const from = input.capitalSeries[0]?.date;
  const to = input.capitalSeries.at(-1)?.date;
  const annualizedReturn = from && to ? annualize(returnFraction, from, to) : null;
  const alpha = annualizedReturn === null ? null : annualizedReturn - HURDLE_RATE;

  const grossWinningProfit = wins.reduce((sum, trade) => sum + trade.profit, 0);
  const topThreeWinningProfit = wins
    .map((trade) => trade.profit)
    .sort((a, b) => b - a)
    .slice(0, 3)
    .reduce((sum, profit) => sum + profit, 0);
  const topTradeContributionPct = grossWinningProfit > 0
    ? (topThreeWinningProfit / grossWinningProfit) * 100
    : 0;

  const quarterSegments = profitSegments(completeQuarterKeys(input.allDates), trades, (trade) => quarterKey(trade.exitDate));
  // Coverage is judged only over quarters the strategy actually traded.
  // Sitting out a quarter (e.g. a long-only strategy in a falling market) is
  // neutral, not a failure — an untraded quarter is no evidence either way.
  const tradedQuarterKeys = new Set(trades.map((trade) => quarterKey(trade.exitDate)));
  const activeQuarterSegments = quarterSegments.filter((segment) => tradedQuarterKeys.has(segment.name));
  const profitableQuarterRate = activeQuarterSegments.length > 0
    ? activeQuarterSegments.filter((segment) => segment.passed).length / activeQuarterSegments.length
    : 1;

  return {
    score: returnFraction,
    returnFraction,
    earnedProfit,
    finalCapital,
    totalTrades: trades.length,
    winRate,
    maxDrawdownPct,
    annualizedReturn,
    alpha,
    topTradeContributionPct,
    profitableQuarterRate,
    ruinProbability: Number.isFinite(input.ruinProbability) ? Number(input.ruinProbability) : null,
    confidenceDrawdown: Number.isFinite(input.confidenceDrawdown) ? Number(input.confidenceDrawdown) : null,
  };
}

function profitSegments(
  keys: string[],
  sourceTrades: ScoreTrade[],
  keyFn: (trade: ScoreTrade) => string,
): Array<{ name: string; value: number; passed: boolean }> {
  const profitByKey: Record<string, number> = {};
  for (const key of keys) profitByKey[key] = 0;
  for (const trade of sourceTrades) {
    const key = keyFn(trade);
    profitByKey[key] = (profitByKey[key] ?? 0) + trade.profit;
  }
  return Object.entries(profitByKey).map(([name, profit]) => ({
    name,
    value: profit,
    passed: profit > 0,
  }));
}

function completeQuarterKeys(dates: string[]): string[] {
  return [...new Set(dates.map(quarterKey))].sort();
}

function quarterKey(date: string): string {
  const year = date.slice(0, 4);
  const month = Number(date.slice(5, 7));
  const quarter = Math.floor((month - 1) / 3) + 1;
  return `${year}-Q${quarter}`;
}
