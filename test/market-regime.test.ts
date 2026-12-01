import assert from "node:assert/strict";
import test from "node:test";
import { percentile, regimeStates, validateOptions } from "../research/engine/market-regime.mjs";

const series = (count: number) => Array.from({ length: count }, (_, i) => ({
  date: new Date(Date.UTC(2020, 0, 1) + i * 86400000).toISOString().slice(0, 10), close: 100 + i,
}));

test("trend requires 200 benchmark observations and a close strictly above their mean", () => {
  const points = series(201);
  const states = regimeStates(points, "trend")!;
  assert.equal(states.get(points[198].date), false);
  assert.equal(states.get(points[199].date), true);
  assert.equal(regimeStates(points.map(p => ({ ...p, close: 100 })), "trend")!.get(points[200].date), false);
  assert.equal(regimeStates(points.map(p => ({ ...p, close: 0.03 })), "trend")!.get(points[200].date), false);
});

test("trend volatility needs 252 prior volatility observations and excludes today's volatility", () => {
  const points = series(274);
  // Declining realised volatility, while the longer trend remains positive.
  for (let i = 250; i < points.length; i++) points[i].close = points[249].close;
  const states = regimeStates(points, "trend_volatility")!;
  assert.equal(states.get(points[271].date), false);
  assert.equal(states.get(points[272].date), true);
  points[273].close *= 2;
  assert.equal(regimeStates(points, "trend_volatility")!.get(points[273].date), false);
});

test("percentile uses linear interpolation; none needs no benchmark", () => {
  assert.equal(percentile([4, 1, 3, 2], 0.9), 3.7);
  assert.equal(percentile([5], 0.9), 5);
  assert.equal(regimeStates([], "none"), null);
  assert.equal(regimeStates([{ date: "invalid", close: NaN }], "none"), null);
});

test("invalid gate options and enabled benchmark observations fail explicitly", () => {
  assert.throws(() => validateOptions("unknown" as never, "block_entries"), /Choose/);
  assert.throws(() => validateOptions("none", "unknown" as never), /Choose/);
  const points = series(3);
  for (const bad of [[points[0], points[0]], [points[1], points[0]]]) {
    assert.throws(() => regimeStates(bad, "trend"), /unique and increasing/);
  }
  for (const close of [0, -1, NaN, Infinity]) {
    assert.throws(() => regimeStates([{ ...points[0], close }], "trend"), /finite and positive/);
  }
  assert.equal(regimeStates([], "trend")!.size, 0);
});
