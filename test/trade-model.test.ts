// free signals: https://194-242-56-10.sslip.io/m/gh
import assert from "node:assert/strict";
import test from "node:test";
import {
  calculateRMultiple,
  proposalRewardRisk,
  resolveEntryFill,
  resolveRawExit,
  shouldTimeExit,
  type ProposalLike,
} from "../research/trade-long/trade-model.js";

const longProposal: ProposalLike = {
  side: "long",
  entry: { min: 99, max: 101 },
  stopLoss: 95,
  target: 110,
  maxHoldDays: 3,
  setup: "pullback",
  regime: "uptrend",
};

test("entry ranges fill at the open when acceptable and at the first boundary when crossed", () => {
  assert.equal(resolveEntryFill(longProposal.entry, { open: 100, high: 102, low: 98, close: 101 }), 100);
  assert.equal(resolveEntryFill(longProposal.entry, { open: 103, high: 104, low: 100, close: 101 }), 101);
  assert.equal(resolveEntryFill(longProposal.entry, { open: 97, high: 100, low: 96, close: 99 }), 99);
  assert.equal(resolveEntryFill(longProposal.entry, { open: 103, high: 104, low: 102, close: 103 }), null);
});

test("contract economics use the worst-case (top of range) entry for longs", () => {
  assert.equal(proposalRewardRisk(longProposal), 1.5);
  assert.equal(proposalRewardRisk({ ...longProposal, target: null }), Infinity);
  assert.ok(Math.abs(proposalRewardRisk({ ...longProposal, target: 101.9 }) - 0.15) < 1e-12);
  assert.equal(proposalRewardRisk({ ...longProposal, stopLoss: 101 }), -Infinity);
});

test("same-candle stop and target ambiguity resolves to the stop", () => {
  assert.deepEqual(
    resolveRawExit(95, 110, { open: 100, high: 111, low: 94, close: 105 }),
    { price: 95, reason: "stop" },
  );
  // A null target can never supply a target exit.
  assert.equal(resolveRawExit(95, null, { open: 100, high: 111, low: 96, close: 105 }), null);
  assert.deepEqual(
    resolveRawExit(95, 110, { open: 100, high: 120, low: 96, close: 105 }),
    { price: 110, reason: "target" },
  );
});

test("R multiples and hold periods count from the long entry", () => {
  assert.equal(calculateRMultiple(100, 95, 110), 2);
  assert.equal(calculateRMultiple(100, 95, 90), -2);
  assert.equal(calculateRMultiple(100, 100, 90), -Infinity);
  assert.equal(shouldTimeExit(1, 1), true);
  assert.equal(shouldTimeExit(2, 3), false);
  assert.equal(shouldTimeExit(3, 3), true);
});
