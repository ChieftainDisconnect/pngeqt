// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import assert from "node:assert/strict";
import test from "node:test";
import { cscv, equityReturns, performance, walkForwardWindows } from "../research/trade-long/cscv.js";

const series = (seed: number[]): number[] => seed;

test("performance: mean_return is the mean", () => {
  assert.equal(performance([0.01, -0.02, 0.03], "mean_return"), (0.01 - 0.02 + 0.03) / 3);
});

test("performance: flat cash is Sharpe 0, constant nonzero returns throw", () => {
  assert.equal(performance([0, 0, 0], "sharpe"), 0);
  assert.throws(() => performance([0.01, 0.01, 0.01], "sharpe"), /undefined/);
  for (const value of [0.05, 0.03, -0.05]) {
    assert.throws(() => performance(Array(16).fill(value), "sharpe"), /undefined/);
  }
});

test("performance: log-excess means allow losses below -1 with finite evidence", () => {
  const returns = [Math.log(0.3), -1, 0.02];
  assert.equal(performance(returns, "mean_return", "log_excess"), returns.reduce((a, b) => a + b, 0) / 3);
  assert.throws(() => performance(returns, "mean_return"), /greater than -1/);
  assert.throws(() => performance(returns, "sharpe", "log_excess"), /require the mean_return metric/);
  for (const value of [NaN, Infinity, -Infinity]) {
    assert.throws(() => performance([0, value], "mean_return", "log_excess"), /finite/);
  }
});

test("cscv: finite log-excess observations preserve simple-return validation", () => {
  const input = { a: Array(32).fill(Math.log(0.3)), b: Array(32).fill(-1) };
  const options = { blocks: 8, metric: "mean_return" as const };
  const report = cscv(input, { ...options, returnDomain: "log_excess" });
  assert.equal(report.status, "available");
  assert.equal(report.returnDomain, "log_excess");
  assert.equal(report.splits, 70);
  assert.equal(report.probability, 0);
  assert.throws(() => cscv(input, options), /finite/);
  for (const value of [NaN, Infinity, -Infinity]) {
    assert.throws(() => cscv({ ...input, b: [value, ...input.b.slice(1)] }, { ...options, returnDomain: "log_excess" }), /finite/);
  }
});

test("performance: guards length, finite, and > -1", () => {
  assert.throws(() => performance([0.01], "sharpe"), /at least two/);
  assert.throws(() => performance([0.01, Number.NaN], "sharpe"), /finite/);
  assert.throws(() => performance([0.01, -1], "sharpe"), /finite/);
  assert.throws(() => performance([0.01, -2], "sharpe"), /greater than -1/);
});

test("equityReturns: canonical, unique, increasing, positive", () => {
  assert.throws(() => equityReturns([{ date: "2024-02-30", capital: 1 }], 100), /canonical/);
  assert.throws(() => equityReturns([{ date: "2024-01-02", capital: 1 }, { date: "2024-01-02", capital: 1 }], 100), /increasing/);
  assert.throws(() => equityReturns([{ date: "2024-01-02", capital: 0 }], 100), /finite and positive/);
  assert.throws(() => equityReturns([], 0), /finite and positive/);
  const ok = equityReturns(
    [{ date: "2024-01-02", capital: 101 }, { date: "2024-01-03", capital: 99 }],
    100,
  );
  assert.deepEqual(ok.dates, ["2024-01-02", "2024-01-03"]);
  assert.ok(Math.abs(ok.returns[0] - 0.01) < 1e-12);
  assert.ok(Math.abs(ok.returns[1] - (99 / 101 - 1)) < 1e-12);
});

test("cscv: even-block validation", () => {
  assert.throws(() => cscv({ a: [0.01, 0.02], b: [0.02, 0.01] }, { blocks: 3, metric: "sharpe" }), /4 to 16/);
  assert.throws(() => cscv({ a: [0.01, 0.02], b: [0.02, 0.01] }, { blocks: 18, metric: "sharpe" }), /4 to 16/);
});

test("cscv: unequal lengths, single series, identical series", () => {
  assert.throws(() => cscv({ a: [0.01, 0.02], b: [0.02, 0.01, 0.03] }, { blocks: 4, metric: "sharpe" }), /same number of rows/);
  const single = cscv({ a: [0.01, 0.02, 0.03, 0.04, 0.05, 0.06, 0.07, 0.08] }, { blocks: 4, metric: "sharpe" });
  assert.equal(single.status, "unavailable");
  assert.equal(single.reason, "Need at least two distinct candidate performance series");
  const identical = cscv(
    { a: Array(8).fill(0.01), b: Array(8).fill(0.01) },
    { blocks: 4, metric: "sharpe" },
  );
  assert.equal(identical.status, "unavailable");
  assert.equal(identical.reason, "Need at least two distinct candidate performance series");
});

test("cscv: identical candidate twice returns unavailable, not zero", () => {
  const row = [0.01, -0.01, 0.02, -0.005, 0.015, -0.02, 0.005, 0.0, 0.01, -0.03, 0.02, 0.0, 0.005, 0.01, -0.01, 0.02];
  const report = cscv({ a: row, b: row }, { blocks: 4, metric: "mean_return" });
  assert.equal(report.status, "unavailable");
  assert.equal(report.probability, null);
});

test("cscv: C(8,4) = 70 splits and zero probability for a dominant strategy", () => {
  const n = 64;
  const strong: number[] = [];
  const weak: number[] = [];
  for (let i = 0; i < n; i += 1) {
    strong.push(i % 2 === 0 ? 0.02 : -0.005);
    weak.push(i % 2 === 0 ? -0.01 : 0.004);
  }
  const report = cscv({ strong, weak }, { blocks: 8, metric: "sharpe" });
  assert.equal(report.status, "available");
  assert.equal(report.splits, 70);
  assert.equal(report.expectedSplits, 70);
  assert.equal(report.probability, 0);
});

test("cscv: tie weighting shares 1/len(winners), OOS ties use average ascending rank", () => {
  // Two candidates always tie on the IS scores -> weight 1/2 each.
  const rowA = [0.1, 0.1, 0.1, 0.1, -0.1, -0.1, -0.1, -0.1];
  const rowB = [0.1, 0.1, 0.1, 0.1, -0.1, -0.1, -0.1, -0.1];
  const rowC = [-0.1, -0.1, -0.1, -0.1, 0.1, 0.1, 0.1, 0.1];
  // Identical series a/b -> dedupe to 2 distinct? Actually keep three, distinct = 2.
  const report = cscv({ a: rowA, b: rowB, c: rowC }, { blocks: 4, metric: "mean_return" });
  assert.equal(report.status, "available");
  assert.equal(report.splits, 6);
  // every split: IS winner tie between a and b (weight 1/2). OOS winner-of-IS a/b has
  // value -0.1 in the OOS half; outside values {-0.1 (a/b), 0.1 (c)}: rank = 0 less + (2+1)/2 = 1.5; relative = 1.5/4.
  const sample = report.samples![0];
  assert.equal(sample.weight, 0.5);
  assert.equal(sample.oosRank, 1.5);
  assert.equal(sample.relativeRank, 1.5 / 4);
  assert.ok(Math.abs(sample.logit - Math.log((1.5 / 4) / (1 - 1.5 / 4))) < 1e-12);
});

test("cscv: rank/logit arithmetic on a single IS winner", () => {
  // 2 candidates, blocks=4, total 8 rows, 2 per block.
  const a = [0.05, 0.06, 0.05, 0.06, 0.05, 0.06, 0.05, 0.06];
  const b = [-0.05, -0.06, -0.05, -0.06, -0.05, -0.06, -0.05, -0.06];
  const report = cscv({ a, b }, { blocks: 4, metric: "mean_return" });
  assert.equal(report.status, "available");
  const sample = report.samples![0];
  assert.equal(sample.inSampleScore, (0.05 + 0.06) / 2);
  assert.equal(sample.outOfSampleScore, (0.05 + 0.06) / 2);
  assert.equal(sample.oosRank, 2); // b less (1) + average self/equals rank (2+1)/2 = 2... actually equals=1 -> rank = 1 + (1+1)/2 = 2
  assert.equal(sample.relativeRank, 2 / 3);
  assert.ok(Math.abs(sample.logit - Math.log(2)) < 1e-9);
});

test("cscv: degradation slope is null when IS variance is zero", () => {
  // Candidate a constant strong, b weak: variance of weighted IS scores?
  const a = Array(16).fill(0.05);
  const b = Array(16).fill(0.04);
  // a constant returns -> Sharpe throws; use mean_return so constant is fine.
  const report = cscv({ a, b }, { blocks: 4, metric: "mean_return" });
  assert.equal(report.status, "available");
  // Every split's IS winner is a with inSampleScore 0.05 -> variance 0 -> slope null.
  assert.equal(report.performanceDegradation!.slope, null);
  assert.equal(report.performanceDegradation!.intercept, null);
});

test("cscv: undefined Sharpe becomes an unavailable reason, not a throw", () => {
  const a = Array(32).fill(0.05);
  const b = Array(32).fill(0.03);
  const report = cscv({ a, b }, { blocks: 8, metric: "sharpe" });
  assert.equal(report.status, "unavailable");
  assert.equal(report.probability, null);
  assert.match(report.reason!, /Sharpe is undefined/);
});

test("cscv: stochastic dominance flags first order for a dominant winner", () => {
  const n = 64;
  const strong: number[] = [];
  const weak: number[] = [];
  for (let i = 0; i < n; i += 1) {
    strong.push(i % 2 === 0 ? 0.02 : -0.005);
    weak.push(i % 2 === 0 ? -0.01 : 0.004);
  }
  const report = cscv({ strong, weak }, { blocks: 8, metric: "sharpe" });
  assert.equal(report.stochasticDominance!.firstOrder, true);
  assert.ok(report.stochasticDominance!.cdf.length > 0);
});

test("cscv: deterministic — identical input twice is byte-identical", () => {
  const n = 32;
  const mk = (seed: number): number[] => {
    let s = seed;
    return Array.from({ length: n }, () => {
      s = (s * 1103515245 + 12345) % 2147483648;
      return ((s / 2147483648) - 0.5) * 0.04;
    });
  };
  const input = { a: mk(1), b: mk(2), c: mk(3) };
  const dates = Array.from({ length: n }, (_, i) => `2024-${String(Math.floor(i / 28) + 1).padStart(2, "0")}-${String((i % 28) + 1).padStart(2, "0")}`);
  const one = cscv(input, { blocks: 8, metric: "sharpe", dates });
  const two = cscv(input, { blocks: 8, metric: "sharpe", dates });
  assert.equal(JSON.stringify(one), JSON.stringify(two));
});

test("walkForwardWindows: completeness and cursor stepping", () => {
  const dates = Array.from({ length: 300 }, (_, i) => `2023-${String(Math.floor(i / 28) + 1).padStart(2, "0")}-${String((i % 28) + 1).padStart(2, "0")}`);
  const windows = walkForwardWindows(dates, { trainSessions: 126, testSessions: 63, purgeSessions: 15 });
  assert.ok(windows.length >= 1);
  for (const w of windows) {
    assert.equal(w.trainStart, dates[0]);
    assert.equal(w.testStart, dates[126 + 15 + windows.indexOf(w) * 78]);
    assert.equal(w.testEnd, dates[126 + 15 + windows.indexOf(w) * 78 + 62]);
    assert.ok(w.testStart > w.trainEnd);
  }
  // expanding: later windows start training at dates[0] too
  assert.ok(windows.every((w) => w.trainStart === dates[0]));
  assert.throws(() => walkForwardWindows(["2024-01-02", "2024-01-01"], { trainSessions: 1, testSessions: 1, purgeSessions: 1 }), /unique and increasing/);
});
