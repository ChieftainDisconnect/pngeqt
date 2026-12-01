// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// Selection qualification as purged chronological blocks (ShareAnalysis
// geometry; `validation_campaign.py:284-330`). Each block is an independent
// portfolio: flat start, positions closed at the block end. This differs from
// one continuous backtest's execution path — the artifact discloses it.

import type { Candle } from "./strategy.js";
import type {
  BacktestFeatures,
  BlockRange,
  DateRange,
  EvaluationConfig,
  ExecutionCosts,
  WindowTrade,
} from "./walkforward.js";
import {
  runWindow,
  selectionBlockRanges,
  selectionBlockScore,
  type WindowResult,
} from "./walkforward.js";
import { MIN_TOTAL_TRADES } from "./falsification.js";
import { MAX_DRAWDOWN_PCT, MAX_SYMBOL_CONCENTRATION, symbolConcentration, symbolReturns } from "./robustness.js";

/** Sorted unique session dates inside the selection period. */
export function selectionSessions(allCandles: Record<string, Candle[]>, selection: DateRange): string[] {
  const dates = new Set<string>();
  for (const candles of Object.values(allCandles)) {
    for (const candle of candles) {
      if (candle.date >= selection.start && candle.date <= selection.end) dates.add(candle.date);
    }
  }
  return [...dates].sort();
}

export interface SelectionBlockResult {
  range: BlockRange;
  window: WindowResult;
}

export interface SelectionBlocksEvidence {
  blocks: Array<{
    range: BlockRange;
    returnFraction: number;
    maxDrawdownPct: number;
    trades: number;
    winRate: number;
    windowDates: string[];
    equity: Array<{ date: string; capital: number }>;
    backtest: WindowResult["backtest"];
    score: WindowResult["score"];
  }>;
  /** Mean of per-block return fractions (`selectionBlockScore`). */
  selectionBlockScore: number;
  worstBlock: string;
  bestBlock: string;
  omittedOldestDates: string[];
  purgeSessions: number;
  trades: WindowTrade[];
}

export async function evaluateSelectionBlocks(input: {
  allCandles: Record<string, Candle[]>;
  selection: DateRange;
  config: Pick<EvaluationConfig, "selectionBlocks" | "purgeSessions">;
  costs: ExecutionCosts;
  features: BacktestFeatures;
}): Promise<SelectionBlocksEvidence> {
  const sessions = selectionSessions(input.allCandles, input.selection);
  const { blocks, omittedOldestDates } = selectionBlockRanges(input.selection, sessions, {
    blocks: input.config.selectionBlocks,
    purgeSessions: input.config.purgeSessions,
  });
  const results: SelectionBlockResult[] = [];
  for (const range of blocks) {
    const window = await runWindow(input.allCandles, range, input.costs, input.features);
    results.push({ range, window });
  }
  const trades = results.flatMap((result) => result.window.backtest.trades);
  const returnFractions = results.map((result) => result.window.score.returnFraction);
  const byReturn = [...results].sort((a, b) => a.range.name.localeCompare(b.range.name)).sort(
    (a, b) => a.window.score.returnFraction - b.window.score.returnFraction,
  );
  return {
    blocks: results.map((result) => ({
      range: result.range,
      returnFraction: result.window.score.returnFraction,
      maxDrawdownPct: result.window.score.maxDrawdownPct,
      trades: result.window.score.totalTrades,
      winRate: result.window.score.winRate,
      windowDates: result.window.windowDates,
      equity: result.window.backtest.capitalSeries.filter(
        (point) => point.date >= result.range.start && point.date <= result.range.end,
      ),
      backtest: result.window.backtest,
      score: result.window.score,
    })),
    selectionBlockScore: selectionBlockScore(returnFractions),
    worstBlock: byReturn[0].range.name,
    bestBlock: byReturn.at(-1)!.range.name,
    omittedOldestDates,
    purgeSessions: input.config.purgeSessions,
    trades,
  };
}

/** Weakest block by return fraction — the deterministic robustness target. */
export function weakestBlockByReturn(evidence: SelectionBlocksEvidence): SelectionBlocksEvidence["blocks"][number] {
  return [...evidence.blocks].sort((a, b) => a.returnFraction - b.returnFraction)[0];
}

/** Measured gate failures over the pooled block trades and per-block drawdowns. */
export function selectionBlockGates(evidence: SelectionBlocksEvidence, symbols: string[]): string[] {
  const failures: string[] = [];
  if (evidence.trades.length < MIN_TOTAL_TRADES) failures.push("insufficient-trades");
  for (const block of evidence.blocks) {
    if (block.maxDrawdownPct > MAX_DRAWDOWN_PCT) {
      failures.push("block-drawdown-too-high");
      break;
    }
  }
  const returns = symbolReturns(evidence.trades, symbols);
  const values = Object.values(returns);
  if (values.length >= 2) {
    const concentration = symbolConcentration(returns);
    if (concentration !== null && concentration > MAX_SYMBOL_CONCENTRATION) failures.push("concentrated");
  }
  return failures;
}
