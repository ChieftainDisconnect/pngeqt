// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  evaluateSelectionBlocks,
  selectionBlockGates,
  weakestBlockByReturn,
  type SelectionBlocksEvidence,
} from "../research/trade-long/selection-blocks.js";
import { resolvePortfolioSettings } from "../research/trade-long/walkforward.js";

test("selection blocks: every block independent, weakest block, pooled gates", async t => {
  const root = mkdtempSync(path.join(tmpdir(), "eval-selection-"));
  const previous = process.cwd();
  symlinkSync(path.join(previous, "node_modules"), path.join(root, "node_modules"));
  writeFileSync(path.join(root, "package.json"), '{"type":"module"}');
  t.after(() => { process.chdir(previous); rmSync(root, { recursive: true, force: true }); });
  mkdirSync(path.join(root, "research/trade-long"), { recursive: true });
  writeFileSync(path.join(root, "research/trade-long/strategy.ts"), `
    export const STRATEGY_BOILERPLATE = false;
    export function proposeTrade(history) {
      const close = history.at(-1).close;
      return { side: 'long', entry: { min: close - 1, max: close + 1 },
        stopLoss: close - 4, target: close + 9, maxHoldDays: 4,
        setup: 'fixture', regime: 'fixture', strategyVersion: 'fixture' };
    }
  `);
  process.chdir(root);
  // Short scored blocks retain the earlier benchmark history for gate warmup.
  const candles = Array.from({ length: 800 }, (_, i) => ({
    date: new Date(Date.UTC(2023, 0, 1) + i * 86_400_000).toISOString().slice(0, 10),
    open: 100 + i * 0.2, high: 101 + i * 0.2, low: 99 + i * 0.2, close: 100 + i * 0.2, volume: 1e6,
  }));
  const symbols = { AAA: candles, BBB: candles };
  const selection = { name: "selection", start: candles[300].date, end: candles[699].date };
  const costs = { brokeragePerSide: 0, slippageBpsPerSide: 0 };
  const portfolio = resolvePortfolioSettings({ initialCapital: 25000, maxPositions: 2, minAvgTradedValue: 0 });
  const evidence = await evaluateSelectionBlocks({
    allCandles: symbols,
    selection,
    config: { selectionBlocks: 8, purgeSessions: 15 },
    costs,
    features: { portfolio, marketFilter: "trend", marketIndex: candles.map(({ date, close }) => ({ date, close })) },
  });

  assert.equal(evidence.blocks.length, 8);
  assert.equal(evidence.selectionBlockScore, evidence.blocks.reduce((s, b) => s + b.returnFraction, 0) / 8);
  assert.ok(evidence.trades.length >= 30);
  for (const block of evidence.blocks) {
    assert.ok(block.equity.length > 0);
    assert.ok(block.equity.every((point) => point.date >= block.range.start && point.date <= block.range.end));
    assert.ok(block.trades > 0);
    const exposure = block.backtest.raw.exposure;
    assert.equal(exposure.marketBlockedDays, 0);
    assert.equal(exposure.cashDays + Math.round(exposure.timeInvestedPct / 100 * block.windowDates.length), block.windowDates.length);
    assert.ok(exposure.yearly.every(year => year.start >= block.range.start && year.end <= block.range.end));
  }
  assert.equal(weakestBlockByReturn(evidence).returnFraction, Math.min(...evidence.blocks.map((b) => b.returnFraction)));
  assert.equal(evidence.worstBlock, weakestBlockByReturn(evidence).range.name);
  assert.deepEqual(selectionBlockGates(evidence, ["AAA", "BBB"]), []);
});

test("per-block drawdown gate fires when one block exceeds 30%", () => {
  const fakeBlock = (name: string, maxDrawdownPct: number) => ({
    range: { name, start: "2023-01-01", end: "2023-03-01", boundaryStart: "2022-12-01", purgeSessions: 15 },
    returnFraction: 0.01, maxDrawdownPct, trades: 40, winRate: 50, windowDates: [], equity: [],
    backtest: null as never, score: null as never,
  });
  const trades = Array.from({ length: 40 }, (_, i) => ({
    symbol: i % 2 === 0 ? "AAA" : "BBB", setup: "x", regime: "x", strategyVersion: "x",
    signalDate: "2023-01-01", entryDate: "2023-01-02", exitDate: "2023-01-06",
    entry: 1, exitPrice: 1.01, stopLoss: 0.9, target: 1.1, shares: 1, profit: 1,
    brokerage: 0, slippage: 0, reason: "x",
  }));
  const evidence: SelectionBlocksEvidence = {
    blocks: [fakeBlock("block-1", 5), fakeBlock("block-2", 45)],
    selectionBlockScore: 0.01,
    worstBlock: "block-2",
    bestBlock: "block-1",
    omittedOldestDates: [],
    purgeSessions: 15,
    trades,
  };
  assert.ok(selectionBlockGates(evidence, ["AAA", "BBB"]).includes("block-drawdown-too-high"));
});

test("insufficient pooled trades and concentration gates fire", () => {
  const trades = Array.from({ length: 40 }, (_, i) => ({
    symbol: i < 38 ? "AAA" : "BBB", setup: "x", regime: "x", strategyVersion: "x",
    signalDate: "2023-01-01", entryDate: "2023-01-02", exitDate: "2023-01-06",
    entry: 1, exitPrice: 1.01, stopLoss: 0.9, target: 1.1, shares: 1,
    profit: i < 38 ? 1 : -50, brokerage: 0, slippage: 0, reason: "x",
  }));
  const block = {
    range: { name: "block-1", start: "2023-01-01", end: "2023-03-01", boundaryStart: "2022-12-01", purgeSessions: 15 },
    returnFraction: 0.01, maxDrawdownPct: 5, trades: 40, winRate: 50, windowDates: [], equity: [],
    backtest: null as never, score: null as never,
  };
  const concentrated: SelectionBlocksEvidence = {
    blocks: [block], selectionBlockScore: 0.01, worstBlock: "block-1", bestBlock: "block-1",
    omittedOldestDates: [], purgeSessions: 15,
    trades: trades.map((trade) => ({ ...trade, profit: trade.symbol === "AAA" ? 10 : 1 })),
  };
  assert.ok(selectionBlockGates(concentrated, ["AAA", "BBB"]).includes("concentrated"));

  const sparse: SelectionBlocksEvidence = {
    blocks: [block], selectionBlockScore: 0.01, worstBlock: "block-1", bestBlock: "block-1",
    omittedOldestDates: [], purgeSessions: 15,
    trades: trades.slice(0, 5),
  };
  assert.ok(selectionBlockGates(sparse, ["AAA", "BBB"]).includes("insufficient-trades"));
});
