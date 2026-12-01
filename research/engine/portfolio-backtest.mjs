// Vendored from the trading-strategy-engine project; local execution policy v4.
//
// Upstream shipped this as a CLI that read a JSON context on stdin and printed
// JSON on stdout. The simulation is imported and called directly.
//
// This is the execution boundary shared by every strategy: given candles and a
// strategy module exporting proposeTrade(history) and an optional
// adjustOpenPosition(history, position, market), it simulates a long-only
// multi-symbol portfolio and reports capital, trades, and risk diagnostics.
//
// v3 (aligned with the genetic-trader evaluator):
// - long-only entries; position management via adjustOpenPosition only
// - competing proposals ranked by reward/risk at the worst-case entry
//   (rounded to ten places, half up), then symbol; a null target ranks at 0
// - entry protection (0.25% stop distance, 1.05 reward/risk) validated on both
//   the full proposal and the actual slipped fill
// - fills and exits require positive volume; an entry-day intraday high cannot
//   supply a target exit when the fill itself was intraday
// - overdue deadlines exit at the open, deadlines at the close
// - a final liquidation that cannot execute (absent/suspended final candle)
//   fails the whole evaluation
// - fixed risk per trade; no risk sweep, no profiles, no ensemble
// v4 adds ShareAnalysis market gates and scored-window exposure diagnostics.
// Missing/suspended stock bars carry the last observed portfolio mark.

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { buildAlignedIndex } from "./market-context.mjs";
import { timesfmAsOf } from "./timesfm-context.mjs";
import { regimeStates, validateOptions } from "./market-regime.mjs";
import { exposureDiagnostics } from "./exposure.mjs";

export const SCHEMA_VERSION = "trading-strategy-engine.v4";

// ShareAnalysis's shared proposal contract, independent of strategy rules.
const MIN_STOP_DISTANCE_PCT = 0.0025;
const MIN_REWARD_RISK = 1.05;
const SIGNAL_WARMUP = 90;

/**
 * Run a multi-symbol long-only portfolio backtest.
 *
 * @param {object} context Backtest inputs: symbols, initial_capital,
 *   risk_per_trade, max_positions, min_avg_traded_value, hurdle_rate,
 *   execution_costs and optional forecast records.
 * @param {object} [options]
 * @param {string} [options.engineRoot="."] Root that strategy paths resolve against.
 * @param {string} [options.side="long"] Side used to build the default strategy path.
 * @param {string} [options.strategyPath] Strategy path relative to engineRoot.
 * @returns {Promise<object>} Result tagged with `schemaVersion`.
 */
export async function runPortfolioBacktest(context, options = {}) {
  const engineRoot = options.engineRoot ?? ".";
  const side = options.side ?? "long";
  const relativePath = options.strategyPath ?? `local/${side}/strategy.ts`;
  const strategyPath = resolve(engineRoot, relativePath);
  if (!existsSync(strategyPath)) {
    throw new Error(`Strategy not found at ${strategyPath}`);
  }

  const symbols = context.symbols || {};
  const initialCapital = Number(context.initial_capital || 100000.0);
  const maxRiskLimit = Number(context.risk_per_trade ?? 0.01); // Fixed before observing outcomes
  const maxHoldDaysOverride = context.max_hold_days == null ? null : Number(context.max_hold_days);
  // The mandate is enforced by rejecting entries, never by rewriting them:
  // a proposal whose declared maxHoldDays exceeds the mandate is an invalid
  // entry and is skipped. Clamping would silently change strategy semantics.
  if (maxHoldDaysOverride !== null && (!Number.isInteger(maxHoldDaysOverride) || maxHoldDaysOverride <= 0)) {
    throw new Error("max_hold_days must be a positive integer");
  }
  const maxPositions = Number(context.max_positions || 2);
  const minAvgTradedValue = Number(context.min_avg_traded_value || 0);
  // The walk-forward wrapper only exposes this many bars to the strategy.
  const strategyLookbackDays = Number(context.strategy_lookback_days) || 0;
  const proposalCache = context.cache_strategy_proposals ? new Map() : null;
  const hurdleRate = Number(context.hurdle_rate || 5.0);
  const executionCosts = context.execution_costs || {};
  const brokeragePerSide = Math.max(0, Number(executionCosts.brokerage_per_side ?? executionCosts.brokeragePerSide ?? 3));
  const slippageBpsPerSide = Math.max(0, Number(executionCosts.slippage_bps_per_side ?? executionCosts.slippageBpsPerSide ?? 5));
  const slippageRate = slippageBpsPerSide / 10000;
  const sizingVersion = "whole-share-risk-cap-v2";
  const marketFilter = context.market_filter ?? "none";
  const riskOffAction = context.risk_off_action ?? "block_entries";
  validateOptions(marketFilter, riskOffAction);
  const marketStates = regimeStates(context.market_index, marketFilter);

  if (!(maxRiskLimit > 0 && maxRiskLimit <= 1)) throw new Error("risk_per_trade must be in (0, 1]");

  const strategyModule = await import(pathToFileURL(strategyPath).href);
  if (typeof strategyModule.proposeTrade !== "function") {
    throw new Error("Strategy file must export proposeTrade(history)");
  }
  const proposeTrade = strategyModule.proposeTrade;
  const adjustOpenPosition = typeof strategyModule.adjustOpenPosition === "function"
    ? strategyModule.adjustOpenPosition
    : null;

  function callStrategy(fn, symbol, todayIndex, historySlice, market) {
    const key = `${relativePath}\0${symbol}\0${todayIndex}`;
    if (proposalCache?.has(key)) return proposalCache.get(key);
    const proposal = fn(historySlice.map((c) => ({ ...c })), market);
    proposalCache?.set(key, proposal);
    return proposal;
  }

  // Worst-case entry for a long proposal: the top of the entry range.
  function worstCaseEntry(proposal) {
    return proposal.entry.max;
  }

  // Reward/risk of a long proposal at the worst-case entry, rounded to ten
  // places, half up. A null target has no finite reward/risk and ranks at 0 —
  // uncapped upside cannot be compared against a priced objective.
  function proposalRR(proposal) {
    const entry = worstCaseEntry(proposal);
    const risk = entry - proposal.stopLoss;
    if (!(risk > 0)) return 0;
    if (proposal.target === null || proposal.target === undefined) return 0;
    const rr = (proposal.target - entry) / risk;
    if (!Number.isFinite(rr)) return 0;
    return Math.floor(rr * 1e10 + 0.5) / 1e10;
  }

  // Entry protection measured at `entryPrice` (the full proposal uses the
  // worst-case entry; the fill check uses the actual slipped price).
  function validEntryProtection(entryPrice, stop, target) {
    if (![entryPrice, stop].every(Number.isFinite)) return false;
    if (!(entryPrice > 0) || !(stop < entryPrice)) return false;
    if ((entryPrice - stop) / entryPrice < MIN_STOP_DISTANCE_PCT) return false;
    if (target === null || target === undefined) return true;
    if (!Number.isFinite(target) || !(target > entryPrice)) return false;
    return (target - entryPrice) / (entryPrice - stop) >= MIN_REWARD_RISK;
  }

  function validProposal(proposal) {
    return proposal !== null &&
      typeof proposal === "object" &&
      proposal.side === "long" &&
      Number.isFinite(proposal.entry?.min) && Number.isFinite(proposal.entry?.max) &&
      proposal.entry.min > 0 && proposal.entry.max >= proposal.entry.min &&
      Number.isFinite(proposal.stopLoss) &&
      (proposal.target === null || Number.isFinite(proposal.target)) &&
      Number.isInteger(proposal.maxHoldDays) && proposal.maxHoldDays > 0 &&
      validEntryProtection(worstCaseEntry(proposal), proposal.stopLoss, proposal.target);
  }

  const marketIndex = context.market_index;

  // Build per-symbol candle arrays and date index
  const symbolData = {};
  const indexData = {};
  const allDatesSet = new Set();

  for (const [symbol, history] of Object.entries(symbols)) {
    const candles = history.map((candle) => ({
      date: String(candle.date),
      open: Number(candle.open),
      high: Number(candle.high),
      low: Number(candle.low),
      close: Number(candle.close),
      volume: Number(candle.volume || 0),
    }));
    symbolData[symbol] = candles;
    indexData[symbol] = buildAlignedIndex(candles, marketIndex);
    for (const c of candles) {
      allDatesSet.add(c.date);
    }
  }

  const marketSlice = (symbol, count) => {
    const aligned = indexData[symbol];
    // Data transport only: the strategy owns any use of forecasts in proposals.
    const timesfm = timesfmAsOf(context.timesfm_forecasts, symbol, symbolData[symbol][count - 1]?.date);
    if (!aligned && !timesfm) return undefined;
    return { ...(aligned ? { index: aligned.slice(strategyLookbackDays > 0 ? Math.max(0, count - strategyLookbackDays) : 0, count) } : {}), ...(timesfm ? { timesfm } : {}) };
  };

  const allDates = [...allDatesSet].sort();

  // Build per-symbol date -> candle lookup
  const symbolLookup = {};
  const symbolDateIndex = {};
  const avgTradedValues = {};
  for (const [symbol, candles] of Object.entries(symbolData)) {
    const lookup = new Map();
    const dateIndex = new Map();
    const tradedValues = new Array(candles.length);
    for (let i = 0; i < candles.length; i++) {
      const c = candles[i];
      lookup.set(c.date, c);
      // findIndex previously selected the first duplicate date.
      if (!dateIndex.has(c.date)) dateIndex.set(c.date, i);
      let sum = 0;
      for (let j = Math.max(0, i - 9); j <= i; j++) {
        sum += candles[j].close * candles[j].volume;
      }
      tradedValues[i] = sum / Math.min(10, i + 1);
    }
    symbolLookup[symbol] = lookup;
    symbolDateIndex[symbol] = dateIndex;
    avgTradedValues[symbol] = tradedValues;
  }

  function calculateSortinoRatio(capitalSeries, annualHurdleRate = 5.0) {
    if (!capitalSeries || capitalSeries.length < 2) return 0;

    const dailyHurdle = (annualHurdleRate / 100) / 252;
    const dailyReturns = [];

    for (let i = 1; i < capitalSeries.length; i++) {
      const prev = capitalSeries[i - 1].capital;
      if (prev > 0) {
        const ret = (capitalSeries[i].capital - prev) / prev;
        dailyReturns.push(ret);
      }
    }

    if (dailyReturns.length === 0) return 0;

    const meanDailyReturn = dailyReturns.reduce((sum, r) => sum + r, 0) / dailyReturns.length;

    let sumNegativeSquares = 0;

    for (const r of dailyReturns) {
      const diff = r - dailyHurdle;
      if (diff < 0) {
        sumNegativeSquares += diff * diff;
      }
    }

    const downsideDeviation = Math.sqrt(sumNegativeSquares / dailyReturns.length);

    const annualizedExcessReturn = (meanDailyReturn - dailyHurdle) * 252;
    const annualizedDownsideDeviation = downsideDeviation * Math.sqrt(252);

    return annualizedDownsideDeviation > 0 ? (annualizedExcessReturn / annualizedDownsideDeviation) : 0;
  }

  function entryFillPrice(rawPrice) {
    return rawPrice * (1 + slippageRate);
  }

  function resolveEntryFill(entry, candle) {
    if (candle.high < entry.min || candle.low > entry.max) return null;
    return Math.max(entry.min, Math.min(entry.max, candle.open));
  }

  function closePosition(pos, rawExitPrice) {
    const exitPrice = rawExitPrice * (1 - slippageRate);
    const brokerage = pos.entryBrokerage + brokeragePerSide;
    const slippage = pos.entrySlippage + (rawExitPrice - exitPrice) * pos.qty;
    const pnl = (exitPrice - pos.entry) * pos.qty - brokerage;
    return { exitPrice, pnl, brokerage, slippage };
  }

  // Helper to run a single simulation pass at a fixed risk rate
  function runSimulationPass(riskRate) {
    let capital = initialCapital;
    const activePositions = {};  // symbol -> position
    const plannedEntries = {};   // symbol -> planned entry
    const trades = [];
    const capitalSeries = [];
    const sessionRows = [];
    let grossTraded = 0;

    const recordTrade = (symbol, pos, rawExitPrice, reason, exitDate) => {
      const closed = closePosition(pos, rawExitPrice);
      capital += closed.pnl;
      grossTraded += pos.qty * closed.exitPrice;
      trades.push({
        symbol: symbol,
        signalDate: pos.signalDate,
        entryDate: pos.entryDate,
        exitDate: exitDate,
        entryPrice: pos.entry,
        exitPrice: closed.exitPrice,
        stopLoss: pos.stopLoss,
        target: pos.target,
        qty: pos.qty,
        initialRisk: pos.initialRisk,
        pnl: closed.pnl,
        brokerage: closed.brokerage,
        slippage: closed.slippage,
        returnPct: pos.entry !== 0 ? (closed.pnl / (pos.entry * pos.qty)) * 100 : 0,
        maxHoldDays: pos.maxHoldDays,
        heldSessions: pos.daysOpen,
        setup: pos.setup,
        regime: pos.regime,
        strategyVersion: pos.strategyVersion,
        adjustments: pos.adjustments,
        reason: reason,
      });
    };

    for (let dayIndex = 0; dayIndex < allDates.length; dayIndex++) {
      const date = allDates[dayIndex];
      const isFinalDate = dayIndex === allDates.length - 1;

      // STEP 1: Fill planned entries at the open.
      const plannedSymbols = Object.keys(plannedEntries);
      const dailyPositionUsage = new Set(Object.keys(activePositions));
      const turnoverStart = grossTraded;

      let committedCapital = 0;
      for (const pos of Object.values(activePositions)) {
        committedCapital += pos.qty * pos.entry + pos.entryBrokerage;
      }
      let availableCapital = Math.max(0, capital - committedCapital);
      let fillSlotsRemaining = Math.max(0, maxPositions - dailyPositionUsage.size);

      for (const symbol of plannedSymbols) {
        const planned = plannedEntries[symbol];
        const candle = symbolLookup[symbol].get(date);
        delete plannedEntries[symbol];

        // Orders expire after the next universe session, including absent or
        // suspended symbols.
        if (!candle) continue;
        // An entry requires positive volume and an open above the stop.
        if (!(candle.volume > 0)) continue;
        if (candle.open <= planned.stopLoss) continue;
        // A touched range: the raw fill clamps the open to the range.
        const rawEntry = resolveEntryFill(planned.entryRange, candle);
        if (rawEntry === null) continue;
        if (fillSlotsRemaining <= 0) continue;

        const entry = entryFillPrice(rawEntry);
        // The slipped fill must still meet the stop-distance and reward/risk
        // floors; invalid entries are skipped without moving protection.
        if (!validEntryProtection(entry, planned.stopLoss, planned.target)) continue;

        const risk = entry - planned.stopLoss;
        let qty = risk > 0 ? (capital * riskRate) / risk : 1;

        const positionCapitalBudget = availableCapital / fillSlotsRemaining;
        const maxQtyByCapital = entry > 0 ? Math.floor(Math.max(0, positionCapitalBudget - brokeragePerSide) / entry) : 0;
        qty = Math.floor(Math.min(qty, maxQtyByCapital));

        if (qty > 0) {
          const position = {
            entry: entry,
            stopLoss: planned.stopLoss,
            target: planned.target,
            signalDate: planned.signalDate,
            entryDate: date,
            qty: qty,
            initialRisk: risk,
            entryBrokerage: brokeragePerSide,
            entrySlippage: (entry - rawEntry) * qty,
            lastClose: candle.close,
            daysOpen: 1,
            maxHoldDays: planned.maxHoldDays,
            setup: planned.setup,
            regime: planned.regime,
            strategyVersion: planned.strategyVersion,
            // A fill whose open lies outside the range happened intraday, so
            // the day's high cannot be ordered against the target.
            intradayFill: !(candle.open >= planned.entryRange.min && candle.open <= planned.entryRange.max),
            exitPending: false,
            adjustments: [{ date: planned.signalDate, stopLoss: planned.stopLoss, target: planned.target, label: "entry" }],
          };
          activePositions[symbol] = position;
          grossTraded += qty * entry;
          dailyPositionUsage.add(symbol);

          // Entry-day exit priority: intraday stop may fire; a target may fire
          // only when the fill was at the open. Stops win ties.
          const hitStop = candle.low <= position.stopLoss;
          const hitTarget = position.target !== null && candle.high >= position.target && !position.intradayFill;
          if (hitStop || hitTarget) {
            recordTrade(symbol, position, hitStop ? Math.min(position.stopLoss, candle.open) : position.target, hitStop ? "stop" : "target", date);
            delete activePositions[symbol];
          }

          availableCapital -= qty * entry + brokeragePerSide;
          fillSlotsRemaining = Math.max(0, maxPositions - dailyPositionUsage.size);
        }
      }

      // STEP 2: Exit priority for every open position. Entry day counts as
      // day one; the chain runs top to bottom and the first match wins.
      for (const symbol of Object.keys(activePositions)) {
        const pos = activePositions[symbol];
        const candle = symbolLookup[symbol].get(date);
        const fresh = pos.entryDate === date;
        // Hold days count even across suspensions; a suspended symbol delays
        // execution but never buys an extra day.
        if (!fresh) pos.daysOpen += 1;

        // A suspended symbol delays execution; the position stays open.
        if (!candle || !(candle.volume > 0)) continue;
        pos.lastClose = candle.close;

        let exitPrice = null;
        let reason = null;
        if (pos.daysOpen > pos.maxHoldDays) {
          // Overdue deadline: exit at the open.
          exitPrice = candle.open;
          reason = "deadline_open";
        } else if (!fresh && candle.open <= pos.stopLoss) {
          // Gap stop: exit at the worse opening price.
          exitPrice = Math.min(pos.stopLoss, candle.open);
          reason = "stop";
        } else if (pos.exitPending) {
          // Strategy exit signalled at the prior close.
          exitPrice = candle.open;
          reason = "exit_signal";
        } else if (pos.riskOffExitPending) {
          exitPrice = candle.open;
          reason = "market_risk_off";
        } else if (candle.low <= pos.stopLoss) {
          exitPrice = Math.min(pos.stopLoss, candle.open);
          reason = "stop";
        } else if (pos.target !== null && candle.high >= pos.target && !(fresh && pos.intradayFill)) {
          exitPrice = pos.target;
          reason = "target";
        } else if (pos.daysOpen >= pos.maxHoldDays) {
          // Deadline reached: exit at the close.
          exitPrice = candle.close;
          reason = "deadline_close";
        }

        if (exitPrice !== null) {
          recordTrade(symbol, pos, exitPrice, reason, date);
          delete activePositions[symbol];
        }
      }

      // STEP 3: Explicit management at the close for surviving positions,
      // using the actual entry, current stop/target and original deadline.
      // Entry-day positions are excluded; updates apply next session.
      if (adjustOpenPosition) {
        for (const symbol of Object.keys(activePositions)) {
          const pos = activePositions[symbol];
          if (pos.entryDate === date) continue;
          const candles = symbolData[symbol];
          const todayIdx = symbolDateIndex[symbol].get(date);
          if (todayIdx === undefined || todayIdx + 1 < SIGNAL_WARMUP) continue;

          const historySlice = candles.slice(strategyLookbackDays > 0 ? Math.max(0, todayIdx + 1 - strategyLookbackDays) : 0, todayIdx + 1);
          let adjustment = null;
          try {
            adjustment = adjustOpenPosition(
              historySlice.map((c) => ({ ...c })),
              {
                entry: pos.entry,
                entryDate: pos.entryDate,
                stopLoss: pos.stopLoss,
                target: pos.target,
                daysOpen: pos.daysOpen,
                maxHoldDays: pos.maxHoldDays,
              },
              marketSlice(symbol, todayIdx + 1),
            );
          } catch {
            adjustment = null;
          }
          if (adjustment === null || typeof adjustment !== "object") continue;

          let changed = false;
          if (adjustment.exit === "exit-triggered") {
            pos.exitPending = true;
            changed = true;
          }
          if (Number.isFinite(adjustment.stopLoss) && adjustment.stopLoss >= pos.stopLoss) {
            pos.stopLoss = adjustment.stopLoss;
            changed = true;
          }
          if (adjustment.target === null) {
            if (pos.target !== null) {
              pos.target = null;
              changed = true;
            }
          } else if (Number.isFinite(adjustment.target) && adjustment.target > 0) {
            if (adjustment.target !== pos.target) {
              pos.target = adjustment.target;
              changed = true;
            }
          }
          if (changed) {
            pos.adjustments.push({
              date: date,
              stopLoss: pos.stopLoss,
              target: pos.target,
              label: adjustment.exit === "exit-triggered" ? "exit_signal" : "management",
            });
          }
        }
      }

      // The regime is observed at this close, after today's executions.
      // Missing benchmark dates fail closed; suspended stock bars retain exits.
      const marketEligible = marketStates === null || marketStates.get(date) === true;
      if (!marketEligible && riskOffAction === "exit_next_open") {
        for (const pos of Object.values(activePositions)) pos.riskOffExitPending = true;
      }

      // Final liquidation: every remaining position closes at the last close,
      // and a liquidation that cannot execute fails the whole evaluation.
      if (isFinalDate) {
        for (const symbol of Object.keys(activePositions)) {
          const pos = activePositions[symbol];
          const candle = symbolLookup[symbol].get(date);
          if (!candle) {
            throw new Error(`cannot liquidate ${symbol}: absent final candle on ${date}`);
          }
          if (!(candle.volume > 0)) {
            throw new Error(`cannot liquidate ${symbol}: suspended final candle on ${date}`);
          }
          recordTrade(symbol, pos, candle.close, "liquidation", date);
          delete activePositions[symbol];
        }
      }

      // STEP 4: Record the equity series at the close.
      let unrealized = 0;
      for (const symbol of Object.keys(activePositions)) {
        const pos = activePositions[symbol];
        // Carry the last observed mark through missing/suspended bars, matching
        // ShareAnalysis; an absent candle cannot erase an open position's value.
        unrealized += (pos.lastClose - pos.entry) * pos.qty - pos.entryBrokerage;
      }
      const portfolioValue = capital + unrealized;
      capitalSeries.push({ date: date, capital: Math.round(portfolioValue * 100) / 100 });
      const committedCash = Object.values(activePositions).reduce((sum, pos) => sum + pos.qty * pos.entry + pos.entryBrokerage, 0);
      sessionRows.push({ date, equity: portfolioValue, cash: capital - committedCash,
        hadExposure: dailyPositionUsage.size > 0, marketEligible,
        grossTradedValue: grossTraded - turnoverStart });

      // STEP 5: Generate next-session entry candidates.
      const committed = Object.keys(activePositions).length;
      const available = maxPositions - committed;
      if (available <= 0 || isFinalDate || !marketEligible) continue;

      const candidates = [];

      for (const symbol of Object.keys(symbolData)) {
        if (symbol in activePositions) continue;

        const candle = symbolLookup[symbol].get(date);
        if (!candle) continue;

        const todayIndex = symbolDateIndex[symbol].get(date);
        if (todayIndex === undefined || todayIndex < SIGNAL_WARMUP - 1) continue;

        // 10-day avg traded value
        const avgTradedValue = avgTradedValues[symbol][todayIndex];
        if (minAvgTradedValue > 0 && avgTradedValue < minAvgTradedValue) continue;

        const historySlice = symbolData[symbol].slice(strategyLookbackDays > 0 ? Math.max(0, todayIndex + 1 - strategyLookbackDays) : 0, todayIndex + 1);
        let proposal = callStrategy(proposeTrade, symbol, todayIndex, historySlice, marketSlice(symbol, todayIndex + 1));
        if (!validProposal(proposal)) continue;
        // Invalid entries must not consume a slot when candidates are ranked.
        if (maxHoldDaysOverride !== null && proposal.maxHoldDays > maxHoldDaysOverride) continue;

        const entry = worstCaseEntry(proposal);
        const risk = entry - proposal.stopLoss;
        if (risk <= 0) continue;

        candidates.push({
          symbol: symbol,
          proposal: proposal,
          rr: proposalRR(proposal),
        });
      }

      if (candidates.length === 0) continue;

      // Rank by reward/risk (rounded to ten places, half up), then symbol.
      // Only slots available at that close receive orders.
      candidates.sort((a, b) => b.rr - a.rr || a.symbol.localeCompare(b.symbol));
      const selected = candidates.slice(0, available);

      for (const s of selected) {
        plannedEntries[s.symbol] = {
          entryRange: s.proposal.entry,
          stopLoss: s.proposal.stopLoss,
          target: s.proposal.target,
          maxHoldDays: s.proposal.maxHoldDays,
          setup: s.proposal.setup,
          regime: s.proposal.regime,
          strategyVersion: s.proposal.strategyVersion,
          signalDate: date,
        };
      }
    }

    // Compute drawdown
    let peak = initialCapital;
    let maxDrawdown = 0;
    let maxDrawdownPct = 0;
    for (const point of capitalSeries) {
      if (point.capital > peak) peak = point.capital;
      const dd = peak - point.capital;
      maxDrawdownPct = Math.max(maxDrawdownPct, peak > 0 ? dd / peak * 100 : 0);
      if (dd > maxDrawdown) {
        maxDrawdown = dd;
      }
    }

    const finalCapital = capitalSeries.length > 0 ? capitalSeries[capitalSeries.length - 1].capital : initialCapital;
    const returnPct = initialCapital > 0 ? ((finalCapital - initialCapital) / initialCapital) * 100 : 0;

    return {
      riskRate,
      finalCapital,
      returnPct,
      maxDrawdown: Math.round(maxDrawdown * 100) / 100,
      maxDrawdownPct: Math.round(maxDrawdownPct * 100) / 100,
      trades,
      capitalSeries,
      exposure: exposureDiagnostics(sessionRows, trades, initialCapital, context.reporting_start),
    };
  }

  // Seedable PRNG (mulberry32) — makes the ruin/confidence drawdown estimates
  // fully deterministic for the same trade data.
  function mulberry32(seed) {
    return function () {
      seed |= 0;
      seed = (seed + 0x6D2B79F5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const bestResult = runSimulationPass(maxRiskLimit);

  function tradeRMultiple(t) {
    const risk = Number(t.initialRisk) > 0 ? Number(t.initialRisk) : Math.abs(t.entryPrice - t.stopLoss);
    return risk > 0 ? t.pnl / (t.qty * risk) : 0;
  }

  // Monte Carlo ruin/confidence-drawdown diagnostics over the daily return
  // series (consecutive 20-day blocks, 500 paths). Diagnostics only — they
  // never select risk or gate anything.
  const rMultiples = bestResult.capitalSeries.map((p, i) => p.capital / (i ? bestResult.capitalSeries[i - 1].capital : initialCapital) - 1);

  let ruinCount = 0;
  const dds = [];
  const numSimulations = 500;
  const ruinThreshold = 0.50; // 50% drawdown = ruin

  const rawSeed = rMultiples.reduce((acc, v, i) => acc + Math.round(v * 1e6) * (i + 1), 0);
  const seed = Math.abs(rawSeed) >>> 0 || 42;
  const rand = mulberry32(seed);
  for (let sim = 0; sim < numSimulations; sim++) {
    let cap = initialCapital;
    let peak = cap;
    let maxDD = 0;

    let blockStart = 0;
    const blockLength = Math.min(20, rMultiples.length);
    for (let step = 0; step < rMultiples.length; step++) {
      if (step % blockLength === 0) blockStart = Math.floor(rand() * (rMultiples.length - blockLength + 1));
      const dailyReturn = rMultiples[blockStart + step % blockLength] || 0;
      cap += cap * dailyReturn;

      if (cap > peak) peak = cap;
      const dd = peak > 0 ? (peak - cap) / peak : 0;
      if (dd > maxDD) maxDD = dd;
    }

    if (maxDD >= ruinThreshold) ruinCount++;
    dds.push(maxDD);
  }

  const ruinProbability = rMultiples.length > 0 ? ruinCount / numSimulations : 0;
  const sortedDDs = [...dds].sort((a, b) => a - b);
  const confidenceDrawdown = rMultiples.length > 0 ? sortedDDs[Math.floor(numSimulations * 0.95)] : 0;
  const sortino = calculateSortinoRatio(bestResult.capitalSeries, hurdleRate);

  const wins = bestResult.trades.filter((t) => t.pnl > 0);
  const losses = bestResult.trades.filter((t) => t.pnl <= 0);
  const maxHoldDays = bestResult.trades.reduce((max, trade) => Math.max(max, Number(trade.maxHoldDays || 0)), 0);

  return {
    schemaVersion: SCHEMA_VERSION,
    initialCapital: initialCapital,
    finalCapital: bestResult.finalCapital,
    totalPnL: bestResult.finalCapital - initialCapital,
    returnPct: bestResult.returnPct,
    totalTrades: bestResult.trades.length,
    wins: wins.length,
    losses: losses.length,
    winRate: bestResult.trades.length > 0 ? wins.length / bestResult.trades.length : 0,
    maxDrawdown: bestResult.maxDrawdown,
    maxDrawdownPct: bestResult.maxDrawdownPct,
    maxPositions: maxPositions,
    maxHoldDays: maxHoldDays || null,
    riskPerTrade: maxRiskLimit,
    sizingVersion,
    evidenceStage: "development",
    riskSelection: "fixed-before-evaluation",
    resampling: "consecutive-daily-blocks-20",
    simulationWarning: "Resampled history is not a probability guarantee about future losses.",
    brokeragePerSide,
    slippageBpsPerSide,
    trades: bestResult.trades,
    capitalSeries: bestResult.capitalSeries,
    exposure: bestResult.exposure,
    ruinProbability,
    confidenceDrawdown,
    sortino,
  };
}
