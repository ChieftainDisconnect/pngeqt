// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// Engine execution semantics: R/R ranking with null targets at zero,
// slipped-fill entry protection, entry-day intraday target refusal, positive
// volume on fills, overdue deadlines at the open, hard-failing final
// liquidation, and adjustOpenPosition management.

import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runPortfolioBacktest } from "../research/engine/index.mjs";

const DAY0 = Date.UTC(2022, 0, 1);

function dateOf(index: number): string {
  return new Date(DAY0 + index * 86_400_000).toISOString().slice(0, 10);
}

type Candle = { date: string; open: number; high: number; low: number; close: number; volume: number };

function baseCandles(
  count: number,
  overrides: Record<number, Partial<Candle>> = {},
  close = 100,
): Candle[] {
  return Array.from({ length: count }, (_, i) => ({
    date: dateOf(i),
    open: close, high: close + 1, low: close - 1, close, volume: 1_000_000,
    ...(overrides[i] ?? {}),
  }));
}

function setup(t: { after: (fn: () => void) => void }, strategy: string) {
  const dir = mkdtempSync(join(tmpdir(), "engine-execution-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "strategy.mjs"), strategy);
  const run = (symbols: Record<string, Candle[]>, overrides: Record<string, unknown> = {}) =>
    runPortfolioBacktest({
      symbols, initial_capital: 10_000, risk_per_trade: 0.01, max_positions: 2,
      strategy_lookback_days: 90, ...overrides,
    }, { engineRoot: dir, strategyPath: "strategy.mjs" });
  return { run };
}

const PROPOSE_AT = (index: number) => `history.at(-1).date !== "${dateOf(index)}"`;

test("competing proposals rank by reward/risk at the worst-case entry; a null target ranks at zero", async t => {
  const priced = await setup(t, `
    export function proposeTrade(history) {
      if (${PROPOSE_AT(93)}) return null;
      const close = history.at(-1).close;
      const target = close < 150 ? close + 8 : null;
      return { side: 'long', entry: { min: close - 1, max: close + 1 },
        stopLoss: close - 4, target, maxHoldDays: 4,
        setup: 'rank', regime: 'test', strategyVersion: 'test' };
    }
  `);
  const cheap = baseCandles(96);
  const pricey = baseCandles(96, {}, 200);
  const single = await priced.run({ AAA: cheap, BBB: pricey }, { max_positions: 1 });
  assert.equal(single.totalTrades, 1);
  assert.equal(single.trades[0].symbol, "AAA");

  // With no priced targets anywhere, every proposal ranks at zero and the
  // symbol breaks the tie.
  const unpriced = await setup(t, `
    export function proposeTrade(history) {
      if (${PROPOSE_AT(93)}) return null;
      const close = history.at(-1).close;
      return { side: 'long', entry: { min: close - 1, max: close + 1 },
        stopLoss: close - 4, target: null, maxHoldDays: 4,
        setup: 'rank', regime: 'test', strategyVersion: 'test' };
    }
  `);
  const tied = await unpriced.run({ AAA: cheap, BBB: baseCandles(96, {}, 200) }, { max_positions: 1 });
  assert.equal(tied.totalTrades, 1);
  assert.equal(tied.trades[0].symbol, "AAA");
});

test("a fill whose slipped price breaks the reward/risk floor is refused", async t => {
  const { run } = setup(t, `
    export function proposeTrade(history) {
      if (${PROPOSE_AT(93)}) return null;
      return { side: 'long', entry: { min: 99, max: 101 }, stopLoss: 95,
        target: 107.35, maxHoldDays: 4,
        setup: 'slip', regime: 'test', strategyVersion: 'test' };
    }
  `);
  // A gap open above the range fills at the top of the range: 101.
  const symbols = { AAA: baseCandles(96, { 94: { open: 110, high: 111, low: 99 } }) };
  const clean = await run(symbols, { execution_costs: { brokerage_per_side: 0, slippage_bps_per_side: 0 } });
  assert.equal(clean.totalTrades, 1);
  // Adverse slippage lifts the fill to ~101.05 and collapses reward/risk below
  // 1.05, so the entry is skipped without moving protection.
  const slipped = await run(symbols, { execution_costs: { brokerage_per_side: 0, slippage_bps_per_side: 5 } });
  assert.equal(slipped.totalTrades, 0);
});

test("an entry-day intraday high cannot supply a target exit when the fill was intraday", async t => {
  const strategy = `
    export function proposeTrade(history) {
      if (${PROPOSE_AT(93)}) return null;
      return { side: 'long', entry: { min: 99, max: 101 }, stopLoss: 95,
        target: 108, maxHoldDays: 5,
        setup: 'intraday', regime: 'test', strategyVersion: 'test' };
    }
  `;
  // Fill at the open: the same day's high supplies the target exit.
  {
    const { run } = setup(t, strategy);
    const atOpen = await run({ AAA: baseCandles(96, { 94: { open: 100, high: 115, low: 99 } }) });
    assert.equal(atOpen.totalTrades, 1);
    assert.equal(atOpen.trades[0].entryDate, dateOf(94));
    assert.equal(atOpen.trades[0].exitDate, dateOf(94));
    assert.equal(atOpen.trades[0].reason, "target");
  }
  // Gap open above the range: the fill is intraday, so the entry-day target
  // is refused and the target exits on the next session instead.
  {
    const { run } = setup(t, strategy);
    const intraday = await run({ AAA: baseCandles(96, {
      94: { open: 110, high: 115, low: 99 },
      95: { open: 100, high: 115, low: 99 },
    }) });
    assert.equal(intraday.totalTrades, 1);
    assert.equal(intraday.trades[0].entryDate, dateOf(94));
    assert.equal(intraday.trades[0].exitDate, dateOf(95));
    assert.equal(intraday.trades[0].reason, "target");
  }
});

test("fills require positive volume", async t => {
  const { run } = setup(t, `
    export function proposeTrade(history) {
      if (${PROPOSE_AT(93)}) return null;
      return { side: 'long', entry: { min: 99, max: 101 }, stopLoss: 95,
        target: 108, maxHoldDays: 4,
        setup: 'volume', regime: 'test', strategyVersion: 'test' };
    }
  `);
  const suspendedFill = await run({ AAA: baseCandles(96, { 94: { volume: 0 } }) });
  assert.equal(suspendedFill.totalTrades, 0);
  const activeFill = await run({ AAA: baseCandles(96) });
  assert.equal(activeFill.totalTrades, 1);
});

test("an overdue deadline exits at the open after a suspended deadline day", async t => {
  const { run } = setup(t, `
    export function proposeTrade(history) {
      if (${PROPOSE_AT(93)}) return null;
      return { side: 'long', entry: { min: 99, max: 101 }, stopLoss: 50,
        target: null, maxHoldDays: 2,
        setup: 'deadline', regime: 'test', strategyVersion: 'test' };
    }
  `);
  // Fill day 94 (daysOpen 1); day 95 is the deadline but is suspended, so the
  // position cannot exit at its close; day 96 is overdue and exits at the open.
  const result = await run({ AAA: baseCandles(97, { 95: { volume: 0 } }) });
  assert.equal(result.totalTrades, 1);
  assert.equal(result.trades[0].exitDate, dateOf(96));
  assert.equal(result.trades[0].reason, "deadline_open");
});

test("a final liquidation of an absent symbol fails the evaluation; a normal one closes at the last close", async t => {
  const strategy = `
    export function proposeTrade(history) {
      if (history.at(-1).close < 150 || ${PROPOSE_AT(92)}) return null;
      return { side: 'long', entry: { min: 199, max: 201 }, stopLoss: 190,
        target: null, maxHoldDays: 20,
        setup: 'liquidation', regime: 'test', strategyVersion: 'test' };
    }
  `;
  const { run } = setup(t, strategy);
  const aaa = baseCandles(96);
  // BBB's data ends before the final calendar date, so its open position has
  // no final candle to liquidate at: the whole evaluation fails.
  const bbbShort = baseCandles(94, {}, 200);
  await assert.rejects(
    () => run({ AAA: aaa, BBB: bbbShort }),
    /cannot liquidate BBB: absent final candle/,
  );
  // With data through the end, the position liquidates at the last close.
  const bbbFull = baseCandles(96, {}, 200);
  const liquidated = await run({ AAA: aaa, BBB: bbbFull });
  const trade = liquidated.trades.find((x: { symbol: string }) => x.symbol === "BBB");
  assert.ok(trade, "BBB must have a liquidated trade");
  assert.equal(trade.reason, "liquidation");
  assert.equal(trade.exitDate, dateOf(95));
});

test("max_hold_days skips proposals that exceed the mandate instead of clamping", async t => {
  const excessive = await setup(t, `
    export function proposeTrade(history) {
      if (${PROPOSE_AT(93)}) return null;
      const close = history.at(-1).close;
      return { side: 'long', entry: { min: close - 1, max: close + 1 },
        stopLoss: close - 4, target: close + 9, maxHoldDays: 20,
        setup: 'mandate', regime: 'test', strategyVersion: 'test' };
    }
  `);
  const skipped = await excessive.run({ AAA: baseCandles(96) }, { max_hold_days: 15 });
  assert.equal(skipped.totalTrades, 0);

  const compliant = await setup(t, `
    export function proposeTrade(history) {
      if (${PROPOSE_AT(93)}) return null;
      const close = history.at(-1).close;
      return { side: 'long', entry: { min: close - 1, max: close + 1 },
        stopLoss: close - 4, target: close + 9, maxHoldDays: 10,
        setup: 'mandate', regime: 'test', strategyVersion: 'test' };
    }
  `);
  const result = await compliant.run({ AAA: baseCandles(96) }, { max_hold_days: 15 });
  assert.equal(result.totalTrades, 1);
  // The proposal's own 10-session hold stands — not clamped to the 15-session mandate.
  assert.equal(result.trades[0].maxHoldDays, 10);
});

test("an over-mandate proposal cannot consume a compliant candidate's slot", async t => {
  const { run } = setup(t, `
    export function proposeTrade(history) {
      if (${PROPOSE_AT(93)}) return null;
      const close = history.at(-1).close;
      const excessive = close < 150;
      return { side: 'long', entry: { min: close - 1, max: close + 1 },
        stopLoss: close - 4, target: close + (excessive ? 20 : 9),
        maxHoldDays: excessive ? 20 : 10,
        setup: 'mandate-ranking', regime: 'test', strategyVersion: 'test' };
    }
  `);
  const symbols = { AAA: baseCandles(96), BBB: baseCandles(96, {}, 200) };
  const uncapped = await run(symbols, { max_positions: 1 });
  assert.equal(uncapped.totalTrades, 1);
  assert.equal(uncapped.trades[0].symbol, "AAA");

  const capped = await run(symbols, { max_positions: 1, max_hold_days: 15 });
  assert.equal(capped.totalTrades, 1);
  assert.equal(capped.trades[0].symbol, "BBB");
  assert.equal(capped.trades[0].maxHoldDays, 10);
});

test("adjustOpenPosition tightens stops, exits at the next open, and ignores loosening", async t => {
  const strategy = (adjustment: string) => `
    export function proposeTrade(history) {
      if (${PROPOSE_AT(93)}) return null;
      return { side: 'long', entry: { min: 99, max: 101 }, stopLoss: 95,
        target: null, maxHoldDays: 8,
        setup: 'manage', regime: 'test', strategyVersion: 'test' };
    }
    export function adjustOpenPosition(history, position) {
      ${adjustment}
    }
  `;
  // A tightened stop above the lows exits the position at the stop.
  {
    const { run } = setup(t, strategy("return position.daysOpen >= 2 ? { stopLoss: 99 } : null;"));
    const result = await run({ AAA: baseCandles(97) });
    assert.equal(result.totalTrades, 1);
    assert.equal(result.trades[0].reason, "stop");
    assert.ok(Math.abs(result.trades[0].exitPrice - 99 * 0.9995) < 1e-9);
    assert.equal(result.trades[0].exitDate, dateOf(96));
  }
  // An exit signal exits at the next session's open.
  {
    const { run } = setup(t, strategy("return position.daysOpen >= 2 ? { exit: 'exit-triggered' } : null;"));
    const result = await run({ AAA: baseCandles(97) });
    assert.equal(result.totalTrades, 1);
    assert.equal(result.trades[0].reason, "exit_signal");
    assert.equal(result.trades[0].exitDate, dateOf(96));
  }
  // A loosening adjustment is ignored; the original protection stands.
  {
    const { run } = setup(t, strategy("return position.daysOpen >= 2 ? { stopLoss: 50 } : null;"));
    const result = await run({ AAA: baseCandles(97) });
    assert.equal(result.totalTrades, 1);
    assert.equal(result.trades[0].stopLoss, 95);
  }
});

function benchmark(count: number, offFrom = Infinity, recoverFrom = Infinity) {
  return Array.from({ length: count + 300 }, (_, n) => {
    const i = n - 300;
    return { date: dateOf(i), close: i >= recoverFrom ? 500 : i >= offFrom ? 50 : 200 + i * 0.1 };
  });
}

const GATE_STRATEGY = (hold = 10) => `
  export function proposeTrade(history) {
    if (${PROPOSE_AT(93)}) return null;
    return { side: 'long', entry: { min: 99, max: 101 }, stopLoss: 95,
      target: null, maxHoldDays: ${hold}, setup: 'gate', regime: 'test', strategyVersion: 'test' };
  }
`;

test("block_entries uses the signal close, leaves positions open and counts only scored sessions", async t => {
  const { run } = setup(t, GATE_STRATEGY());
  const symbols = { AAA: baseCandles(98) };
  const options = { market_filter: "trend", market_index: benchmark(98, 94), reporting_start: dateOf(93) };
  const held = await run(symbols, options);
  assert.equal(held.trades[0].entryDate, dateOf(94)); // Prior close was eligible.
  assert.equal(held.trades[0].exitDate, dateOf(97));
  assert.equal(held.trades[0].reason, "liquidation");
  assert.equal(held.exposure.marketBlockedDays, 4);
  assert.equal(held.exposure.cashDays, 1);
  assert.equal(held.exposure.timeInvestedPct, 80);
  const blocked = await run(symbols, { ...options, market_index: benchmark(98, 93) });
  assert.equal(blocked.totalTrades, 0);
  assert.equal(blocked.exposure.marketBlockedDays, 5);
  const missing = await run(symbols, { ...options, market_index: [] });
  assert.equal(missing.totalTrades, 0);
  assert.equal(missing.exposure.marketBlockedDays, 5);
  const ungated = await run(symbols, { ...options, market_filter: "none", market_index: [] });
  assert.equal(ungated.totalTrades, 1);
  assert.equal(ungated.exposure.marketBlockedDays, 0);
  const fewerSessions = await run({ AAA: symbols.AAA.filter(bar => bar.date !== dateOf(95)) }, options);
  assert.equal(fewerSessions.exposure.marketBlockedDays, 3);
});

test("risk-off exits wait for an observed positive-volume open and survive a regime recovery", async t => {
  const { run } = setup(t, GATE_STRATEGY());
  const result = await run({ AAA: baseCandles(98, { 95: { volume: 0 }, 96: { open: 102 } }) }, {
    market_filter: "trend", risk_off_action: "exit_next_open", market_index: benchmark(98, 94, 96),
  });
  assert.equal(result.trades[0].exitDate, dateOf(96));
  assert.equal(result.trades[0].reason, "market_risk_off");
  assert.equal(result.trades[0].exitPrice, 102 * 0.9995);
  assert.equal(result.exposure.maxHeldSessions, 3);
});

test("overdue deadline, gap stop and strategy exit retain priority over risk-off exits", async t => {
  const options = { market_filter: "trend", risk_off_action: "exit_next_open", market_index: benchmark(98, 94) };
  const deadline = await setup(t, GATE_STRATEGY(2)).run({ AAA: baseCandles(98, {
    95: { volume: 0 }, 96: { open: 90, low: 89 },
  }) }, options);
  assert.equal(deadline.trades[0].reason, "deadline_open");
  const gap = await setup(t, GATE_STRATEGY()).run({ AAA: baseCandles(98, { 95: { open: 90, low: 89 } }) }, options);
  assert.equal(gap.trades[0].reason, "stop");
  assert.equal(gap.trades[0].exitDate, dateOf(95));
  const managed = await setup(t, GATE_STRATEGY() + `
    export function adjustOpenPosition() { return { exit: 'exit-triggered' }; }
  `).run({ AAA: baseCandles(98) }, { ...options, market_index: benchmark(98, 95) });
  assert.equal(managed.trades[0].reason, "exit_signal");
  assert.equal(managed.trades[0].exitDate, dateOf(96));
});

test("exposure includes intraday round trips and turnover counts both slipped fills", async t => {
  const { run } = setup(t, `
    export function proposeTrade(history) {
      if (${PROPOSE_AT(93)}) return null;
      return { side: 'long', entry: { min: 99, max: 101 }, stopLoss: 95,
        target: 108, maxHoldDays: 5 };
    }
  `);
  const result = await run({ AAA: baseCandles(96, { 94: { high: 110 } }) }, {
    reporting_start: dateOf(93), execution_costs: { brokerage_per_side: 0, slippage_bps_per_side: 5 },
  });
  const trade = result.trades[0];
  assert.equal(trade.exitDate, trade.entryDate);
  assert.equal(result.exposure.timeInvestedPct, 100 / 3);
  assert.equal(result.exposure.cashDays, 2);
  assert.equal(result.exposure.averageCashPct, 100);
  assert.equal(result.exposure.turnoverMultiple, trade.qty * (trade.entryPrice + trade.exitPrice) / 10000);
  assert.equal(result.exposure.maxHeldSessions, 1);
  assert.equal(result.exposure.bySymbol.AAA, trade.pnl);
});

test("calendar-year returns compound along continuous equity with trades spanning New Year", async t => {
  const { run } = setup(t, `
    export function proposeTrade(history) {
      if (${PROPOSE_AT(363)}) return null;
      return { side: 'long', entry: { min: 99, max: 101 }, stopLoss: 95,
        target: null, maxHoldDays: 10 };
    }
  `);
  const result = await run({ AAA: baseCandles(367, {
    364: { high: 106, close: 105 }, 365: { open: 105, high: 111, low: 104, close: 110 },
    366: { open: 110, high: 111, low: 109, close: 110 },
  }) }, { reporting_start: dateOf(363), execution_costs: { brokerage_per_side: 0, slippage_bps_per_side: 0 } });
  const [first, second] = result.exposure.yearly;
  assert.equal(first.year, "2022");
  assert.equal(second.year, "2023");
  assert.ok(Math.abs((1 + first.returnPct / 100) * (1 + second.returnPct / 100) - (1 + result.returnPct / 100)) < 1e-12);
  assert.equal(first.totalTrades, 0);
  assert.equal(second.totalTrades, 1);
  assert.equal(second.timeInvestedPct, 100);
  assert.equal(result.exposure.maxHeldSessions, 3);
});

test("missing and suspended bars retain the last observed mark for equity and cash diagnostics", async t => {
  const { run } = setup(t, GATE_STRATEGY());
  const aaa = baseCandles(98, {
    94: { high: 106, close: 105 },
    96: { open: 150, high: 151, low: 149, close: 150, volume: 0 },
    97: { open: 110, high: 111, low: 109, close: 110 },
  }).filter(bar => bar.date !== dateOf(95));
  const result = await run({ AAA: aaa, BBB: baseCandles(98, {}, 200) }, {
    reporting_start: dateOf(93), execution_costs: { brokerage_per_side: 0, slippage_bps_per_side: 0 },
  });
  assert.equal(result.capitalSeries.find(point => point.date === dateOf(95))!.capital, 10100);
  assert.equal(result.capitalSeries.find(point => point.date === dateOf(96))!.capital, 10100);
  assert.ok(Math.abs(result.exposure.averageCashPct - 100 * (2 + 3 * 8000 / 10100) / 5) < 1e-12);
  assert.equal(result.exposure.yearly[0].maxDrawdownPct, 0);
});
