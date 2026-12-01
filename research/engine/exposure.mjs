// ShareAnalysis validation_execution.py diagnostics. Yearly rows follow one
// continuous equity path, never a compounded sequence of independent blocks.
export function exposureDiagnostics(rows, trades, initialCapital, reportingStart) {
  const inside = rows.filter(row => !reportingStart || row.date >= reportingStart);
  const previous = rows.filter(row => reportingStart && row.date < reportingStart).at(-1);
  const startingEquity = previous?.equity ?? initialCapital;
  const closed = trades.filter(trade => !reportingStart || trade.exitDate >= reportingStart);
  const gains = closed.reduce((sum, trade) => sum + Math.max(0, trade.pnl), 0);
  const losses = closed.reduce((sum, trade) => sum + Math.max(0, -trade.pnl), 0);
  const bySymbol = Object.fromEntries([...new Set(closed.map(trade => trade.symbol))].sort()
    .map(symbol => [symbol, closed.filter(trade => trade.symbol === symbol).reduce((sum, trade) => sum + trade.pnl, 0)]));
  let previousEquity = startingEquity;
  const yearly = [...new Set(inside.map(row => row.date.slice(0, 4)))].sort().map(year => {
    const points = inside.filter(row => row.date.startsWith(year));
    const firstEquity = previousEquity;
    let peak = firstEquity, drawdown = 0;
    for (const point of points) {
      peak = Math.max(peak, point.equity);
      drawdown = Math.max(drawdown, peak > 0 ? 1 - point.equity / peak : 0);
    }
    previousEquity = points.at(-1).equity;
    return { year, start: points[0].date, end: points.at(-1).date,
      returnPct: 100 * (previousEquity / firstEquity - 1), maxDrawdownPct: 100 * drawdown,
      totalTrades: closed.filter(trade => trade.exitDate.startsWith(year)).length,
      timeInvestedPct: 100 * points.filter(point => point.hadExposure).length / points.length,
      cashDays: points.filter(point => !point.hadExposure).length,
      turnoverMultiple: points.reduce((sum, point) => sum + point.grossTradedValue, 0) / firstEquity };
  });
  return {
    timeInvestedPct: inside.length ? 100 * inside.filter(row => row.hadExposure).length / inside.length : 0,
    cashDays: inside.filter(row => !row.hadExposure).length,
    averageCashPct: inside.length ? 100 * inside.reduce((sum, row) => sum + row.cash / row.equity, 0) / inside.length : 100,
    turnoverMultiple: inside.reduce((sum, row) => sum + row.grossTradedValue, 0) / startingEquity,
    marketBlockedDays: inside.filter(row => !row.marketEligible).length,
    profitFactor: losses > 0 ? gains / losses : null,
    maxHeldSessions: closed.reduce((max, trade) => Math.max(max, trade.heldSessions), 0),
    bySymbol, yearly,
  };
}
