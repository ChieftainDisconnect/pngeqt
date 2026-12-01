// free signals: https://194-242-56-10.sslip.io/m/gh
import assert from "node:assert/strict";
import test from "node:test";
import {
  annualizationPower,
  annualize,
  calculateWindowScore,
  HURDLE_RATE,
} from "../research/trade-long/score-model.js";

test("window score is exactly the return fraction regardless of other diagnostics", () => {
  const score = calculateWindowScore({
    initialCapital: 10_000,
    trades: [{ symbol: "BHP.AX", profit: 1_000, exitDate: "2026-01-02" }],
    capitalSeries: [
      { date: "2026-01-01", capital: 15_000 },
      { date: "2026-01-02", capital: 11_000 },
    ],
    allDates: ["2026-01-01", "2026-01-02"],
    ruinProbability: 1,
    confidenceDrawdown: 1,
  });

  assert.equal(score.earnedProfit, 1_000);
  assert.ok(Math.abs(score.returnFraction - 0.1) < 1e-12);
  assert.ok(Math.abs(score.score - 0.1) < 1e-12);
});

test("a losing window scores its honest negative return", () => {
  const score = calculateWindowScore({
    initialCapital: 10_000,
    trades: [
      { symbol: "BHP.AX", profit: -50, exitDate: "2026-01-10" },
      { symbol: "CBA.AX", profit: -30, exitDate: "2026-04-10" },
    ],
    capitalSeries: [
      { date: "2026-01-10", capital: 9_950 },
      { date: "2026-04-10", capital: 9_920 },
    ],
    allDates: ["2026-01-10", "2026-04-10"],
  });

  assert.ok(Math.abs(score.score - -0.008) < 1e-12);
});

test("annualized return and alpha use 365.2425-day years and the 5% hurdle", () => {
  assert.equal(HURDLE_RATE, 0.05);
  assert.equal(annualizationPower("2024-01-01", "2024-12-31"), 365.2425 / 365);

  // 2024-01-01 to 2025-12-31 spans 730 days.
  const twoYear = annualize(1.0, "2024-01-01", "2025-12-31");
  assert.ok(twoYear !== null && Math.abs(twoYear - (2 ** (365.2425 / 730) - 1)) < 1e-12);
  assert.equal(annualize(1.0, "2024-01-01", "2024-01-01"), null);

  const score = calculateWindowScore({
    initialCapital: 1_000,
    trades: [],
    capitalSeries: [
      { date: "2024-01-01", capital: 1_000 },
      { date: "2025-12-31", capital: 1_500 },
    ],
    allDates: ["2024-01-01", "2025-12-31"],
  });
  assert.equal(score.returnFraction, 0.5);
  const expected = 1.5 ** (365.2425 / 730) - 1;
  assert.ok(Math.abs(score.annualizedReturn! - expected) < 1e-12);
  assert.ok(Math.abs(score.alpha! - (expected - HURDLE_RATE)) < 1e-12);
});

test("drawdown uses the largest percentage drawdown on the path", () => {
  const score = calculateWindowScore({
    initialCapital: 10_000,
    trades: [],
    capitalSeries: [
      { date: "2020-01-01", capital: 10_000 },
      { date: "2020-01-02", capital: 8_000 },
      { date: "2020-01-03", capital: 20_000 },
      { date: "2020-01-04", capital: 17_000 },
    ],
    allDates: ["2020-01-01", "2020-01-02", "2020-01-03", "2020-01-04"],
  });
  assert.equal(score.maxDrawdownPct, 20);
});

test("top-trade contribution reports the three largest wins against gross profit", () => {
  const score = calculateWindowScore({
    initialCapital: 10_000,
    trades: [
      { symbol: "A", profit: 300, exitDate: "2026-01-02" },
      { symbol: "B", profit: 200, exitDate: "2026-01-03" },
      { symbol: "C", profit: 100, exitDate: "2026-01-04" },
      { symbol: "D", profit: 100, exitDate: "2026-01-05" },
      { symbol: "E", profit: -50, exitDate: "2026-01-06" },
    ],
    capitalSeries: [{ date: "2026-01-06", capital: 10_650 }],
    allDates: ["2026-01-06"],
  });
  assert.equal(score.winRate, 80);
  // (300 + 200 + 100) / (300 + 200 + 100 + 100) = 6/7
  assert.ok(Math.abs(score.topTradeContributionPct - 600 / 7) < 1e-9);
});

test("profitable quarter rate covers only quarters the strategy traded", () => {
  const score = calculateWindowScore({
    initialCapital: 10_000,
    trades: [
      { symbol: "A", profit: 100, exitDate: "2025-01-15" },
      { symbol: "B", profit: -20, exitDate: "2025-04-15" },
    ],
    capitalSeries: [{ date: "2025-06-30", capital: 10_080 }],
    allDates: ["2025-01-15", "2025-04-15", "2025-07-15"],
  });
  // 2025-Q1 traded and positive, 2025-Q2 traded and negative; Q3 untraded and
  // excluded from coverage.
  assert.equal(score.profitableQuarterRate, 0.5);
});
