// Port of ShareAnalysis analysis/market_regime.py. Volatility is realised
// benchmark volatility, not the optional implied-volatility strategy feature.
export const FILTERS = ["none", "trend", "trend_volatility"];
export const ACTIONS = ["block_entries", "exit_next_open"];

export function validateOptions(marketFilter, riskOffAction) {
  if (!FILTERS.includes(marketFilter) || !ACTIONS.includes(riskOffAction)) {
    throw new Error("Choose none/trend/trend_volatility and block_entries/exit_next_open");
  }
}

export function percentile(values, fraction) {
  const ordered = [...values].sort((a, b) => a - b);
  const offset = (ordered.length - 1) * fraction;
  const lower = Math.floor(offset);
  const upper = Math.ceil(offset);
  return ordered[lower] + (ordered[upper] - ordered[lower]) * (offset - lower);
}

function mean(values) {
  // Center before summation: a constant decimal series must remain exactly
  // constant, as statistics.mean does in the Python reference.
  const anchor = values[0];
  let sum = 0, correction = 0;
  for (const value of values) {
    const term = (value - anchor) / values.length - correction;
    const next = sum + term;
    correction = (next - sum) - term;
    sum = next;
  }
  return anchor + sum;
}

export function regimeStates(series, marketFilter = "none") {
  validateOptions(marketFilter, "block_entries");
  if (marketFilter === "none") return null;
  const closes = [], logReturns = [], volatilities = [];
  const output = new Map();
  let previousDate;
  for (const { date, close } of series ?? []) {
    if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        (previousDate !== undefined && date <= previousDate)) {
      throw new Error("Benchmark dates must be unique and increasing YYYY-MM-DD dates");
    }
    previousDate = date;
    if (!Number.isFinite(close) || close <= 0) {
      throw new Error("Benchmark closes must be finite and positive");
    }
    if (closes.length) logReturns.push(Math.log(close / closes.at(-1)));
    closes.push(close);
    const recentCloses = closes.slice(-200);
    let eligible = closes.length >= 200 && close > mean(recentCloses);
    if (marketFilter === "trend_volatility") {
      const recent = logReturns.slice(-20);
      const average = recent.length ? mean(recent) : 0;
      const current = recent.length === 20
        ? Math.sqrt(recent.reduce((sum, value) => sum + (value - average) ** 2, 0) / 20) * Math.sqrt(252)
        : null;
      // Today's volatility cannot relax its own threshold. Keep the full
      // benchmark history across independently scored windows and blocks.
      eligible = eligible && current !== null && volatilities.length >= 252 &&
        current <= percentile(volatilities.slice(-252), 0.9);
      if (current !== null) volatilities.push(current);
    }
    output.set(date, eligible);
  }
  return output;
}
