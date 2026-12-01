import assert from "node:assert/strict";
import test from "node:test";
import {
  calibrateConfidence,
  confidenceForSupport,
  type ConfidenceObservation,
} from "../research/trade-long/confidence.js";

test("confidence is a Beta(1,1) posterior over selection trades, 0-100", () => {
  const observations: ConfidenceObservation[] = [
    ...Array.from({ length: 8 }, () => ({ support: 1, success: true })),
  ];
  const profile = calibrateConfidence(observations, ["h1"]);
  // (8 + 1) / (8 + 2) * 100
  assert.equal(profile.buckets[0].confidence, 90);
  assert.equal(profile.buckets[0].samples, 8);
  assert.equal(profile.fallback, 90);
  assert.equal(profile.evidenceTrades, 8);
  assert.deepEqual(profile.models, ["h1"]);
});

test("buckets group support at three decimal places", () => {
  const observations: ConfidenceObservation[] = [
    { support: 0.3333, success: true },
    { support: 0.3334, success: false },
    { support: 0.33345, success: true },
    { support: 1.0001, success: true },
  ];
  const profile = calibrateConfidence(observations);
  // 1/3 support rounds to 0.333 for the first three trades.
  assert.deepEqual(profile.buckets.map(bucket => bucket.support), [0.333, 1]);
  assert.equal(profile.buckets[0].samples, 3);
  // (2 + 1) / (3 + 2) * 100 = 60
  assert.equal(profile.buckets[0].confidence, 60);
  // A single fully-supported win: (1 + 1) / (1 + 2) * 100 = 67
  assert.equal(profile.buckets[1].confidence, 67);
  // Overall: (3 + 1) / (4 + 2) * 100 = 66.67 -> 67
  assert.equal(profile.fallback, 67);
});

test("empty evidence calibrates to no fallback", () => {
  const profile = calibrateConfidence([], []);
  assert.deepEqual(profile.buckets, []);
  assert.equal(profile.fallback, null);
  assert.equal(profile.evidenceTrades, 0);
  assert.equal(confidenceForSupport(profile, 0.5), null);
});

test("support lookup falls back to the overall posterior", () => {
  const profile = calibrateConfidence([
    { support: 1, success: true },
    { support: 1, success: true },
    { support: 1, success: false },
  ]);
  // 2 wins of 3: (2 + 1) / (3 + 2) * 100 = 60
  assert.equal(profile.buckets[0].confidence, 60);
  assert.equal(profile.fallback, 60);
  assert.equal(confidenceForSupport(profile, 0.25), 60);
  // The support-1 bucket matches, so it wins over the fallback.
  assert.equal(confidenceForSupport(profile, 1), 60);
});
