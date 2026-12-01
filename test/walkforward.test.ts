// free signals: https://194-242-56-10.sslip.io/m/gh
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  parseEvaluationConfig,
  resolvePeriods,
  loadEvaluationPeriods,
  segmentRanges,
  selectionBlockRanges,
  HISTORY_END_SENTINEL,
  SEGMENT_MONTHS,
  type EvaluationConfig,
} from "../research/trade-long/walkforward.js";

function baseConfig(overrides: Partial<EvaluationConfig> = {}): EvaluationConfig {
  return {
    dbPath: "db/market.db",
    symbols: ["CBA.AX"],
    trainingEnd: "2017-12-31",
    executionCosts: { brokeragePerSide: 3, slippageBpsPerSide: 5 },
    maxHoldSessions: 15,
    purgeSessions: 15,
    selectionBlocks: 8,
    metric: "sharpe",
    trainSessions: 126,
    testSessions: 63,
    ...overrides,
  };
}

test("market filters default off, validate options and require a configured benchmark", () => {
  const raw = JSON.parse(readFileSync(new URL("../autoresearch.example.json", import.meta.url), "utf8"));
  delete raw.evaluation.marketFilter;
  delete raw.evaluation.riskOffAction;
  assert.equal(parseEvaluationConfig(raw).marketFilter, "none");
  assert.equal(parseEvaluationConfig(raw).riskOffAction, "block_entries");
  for (const [key, values] of [["marketFilter", [null, false, "invalid"]], ["riskOffAction", [null, 0, "invalid"]]] as const) {
    for (const value of values) {
      const changed = structuredClone(raw);
      changed.evaluation[key] = value;
      assert.throws(() => parseEvaluationConfig(changed), /Choose/);
    }
  }
  raw.evaluation.marketFilter = "trend";
  raw.evaluation.marketSymbols = {};
  assert.throws(() => parseEvaluationConfig(raw), /marketSymbols.index is required/);
  raw.evaluation.marketSymbols = { index: "^INDEX" };
  assert.equal(parseEvaluationConfig(raw).marketFilter, "trend");
});

test("sentinel historyEnd reserves the latest year of data", () => {
  const periods = resolvePeriods(baseConfig(), "2026-09-28");

  assert.equal(periods.reservedHoldout, true);
  assert.equal(periods.historyEnd, "2025-09-28");
  assert.equal(periods.selection.end, "2025-09-28");
  assert.equal(periods.selection.start, "2023-09-29");
  assert.equal(periods.evolution.start, "2018-01-01");
  assert.equal(periods.evolution.end, "2023-09-28");
  assert.equal(periods.finalTest.start, "2025-09-29");
  assert.equal(periods.finalTest.end, "2026-09-28");
});

test("explicit historyEnd requires later price data for the final test", () => {
  const explicit = baseConfig({ historyEnd: "2025-06-30" });
  assert.equal(resolvePeriods(explicit, "2026-09-28").historyEnd, "2025-06-30");
  assert.equal(resolvePeriods(explicit, "2026-09-28").reservedHoldout, false);
  assert.throws(() => resolvePeriods(explicit, "2025-06-30"), /later price data/);
  assert.throws(() => resolvePeriods(explicit, "2025-06-29"), /later price data/);
});

test("selection must follow training with two years of data", () => {
  assert.throws(
    () => resolvePeriods(baseConfig({ trainingEnd: "2024-06-30" }), "2026-09-28"),
    /selection period must follow training/,
  );
});

test("historyEnd and finalTestEnd accept only dates or the sentinel", () => {
  const raw = JSON.parse(readFileSync(new URL("../autoresearch.example.json", import.meta.url), "utf8"));
  assert.equal(parseEvaluationConfig(raw).segmentMonths, SEGMENT_MONTHS);
  for (const field of ["historyEnd", "finalTestEnd"] as const) {
    for (const invalid of ["not-a-date", 20250101, null]) {
      raw.evaluation[field] = invalid;
      assert.throws(() => parseEvaluationConfig(raw), new RegExp(field));
    }
    raw.evaluation[field] = HISTORY_END_SENTINEL;
    parseEvaluationConfig(raw);
    delete raw.evaluation[field];
  }
  for (const invalid of [0, -1, 1.5, NaN, Infinity, null]) {
    raw.evaluation.segmentMonths = invalid;
    assert.throws(() => parseEvaluationConfig(raw), /segmentMonths/);
  }
});

test("parameter probes are optional unless the config demands them", () => {
  const raw = JSON.parse(readFileSync(new URL("../autoresearch.example.json", import.meta.url), "utf8"));
  // The shipped example leaves the requirement off.
  assert.equal(parseEvaluationConfig(raw).requireParameterProbes, false);
  delete raw.evaluation.requireParameterProbes;
  assert.equal(parseEvaluationConfig(raw).requireParameterProbes, false);
  raw.evaluation.requireParameterProbes = true;
  assert.equal(parseEvaluationConfig(raw).requireParameterProbes, true);
  for (const invalid of ["yes", 1, null]) {
    raw.evaluation.requireParameterProbes = invalid;
    assert.throws(() => parseEvaluationConfig(raw), /requireParameterProbes/);
  }
});

test("loadEvaluationPeriods freezes the sentinel boundary on first use", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "periods-freeze-"));
  try {
    const config = baseConfig();
    const first = loadEvaluationPeriods(dir, config, "2026-09-28");
    assert.equal(first.historyEnd, "2025-09-28");

    // New data arrives: the sentinel would move, but the campaign keeps its
    // frozen boundary while the final test extends.
    const second = loadEvaluationPeriods(dir, config, "2026-12-31");
    assert.equal(second.historyEnd, "2025-09-28");
    assert.equal(second.selection.end, "2025-09-28");
    assert.equal(second.finalTest.end, "2026-12-31");

    // A changed symbol set or training boundary invalidates the campaign.
    assert.throws(
      () => loadEvaluationPeriods(dir, baseConfig({ symbols: ["BHP.AX"] }), "2026-12-31"),
      /basis changed/,
    );
    assert.throws(
      () => loadEvaluationPeriods(dir, baseConfig({ trainingEnd: "2018-12-31" }), "2026-12-31"),
      /basis changed/,
    );
    // An explicit historyEnd that disagrees with the frozen boundary is a
    // configuration change and requires a new campaign.
    assert.throws(
      () => loadEvaluationPeriods(dir, baseConfig({ historyEnd: "2025-03-31" }), "2026-12-31"),
      /historyEnd changed/,
    );
    // The same explicit boundary as the frozen one is accepted.
    const replay = loadEvaluationPeriods(dir, baseConfig({ historyEnd: "2025-09-28" }), "2026-12-31");
    assert.equal(replay.historyEnd, "2025-09-28");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("segments tile the evolution period for diagnostics", () => {
  const periods = resolvePeriods(baseConfig(), "2026-09-28");
  const segments = segmentRanges(periods.evolution, 6);

  assert.ok(segments.length >= 11);
  assert.equal(segments[0].start, "2018-01-01");
  assert.equal(segments[0].end, "2018-06-30");
  assert.equal(segments[1].start, "2018-07-01");
  assert.equal(segments.at(-1)!.end, "2023-09-28");
  // Consecutive segments tile without gaps or overlaps.
  for (let i = 1; i < segments.length; i++) {
    const previousEnd = segments[i - 1].end;
    const nextDay = new Date(`${previousEnd}T00:00:00Z`);
    nextDay.setUTCDate(nextDay.getUTCDate() + 1);
    assert.equal(segments[i].start, nextDay.toISOString().slice(0, 10));
  }
});

test("block geometry: even split from session dates, oldest remainder omitted", () => {
  const sessions = Array.from({ length: 100 }, (_, i) =>
    new Date(Date.UTC(2024, 0, i + 1)).toISOString().slice(0, 10));
  const { blocks, omittedOldestDates } = selectionBlockRanges(
    { name: "selection", start: sessions[0], end: sessions[99] },
    sessions,
    { blocks: 4, purgeSessions: 10, minSessions: 0 },
  );
  assert.equal(blocks.length, 4);
  assert.equal(omittedOldestDates.length, 0);
  // size = 25, purge 10 → 15 scored sessions per block.
  assert.equal(blocks[0].boundaryStart, sessions[0]);
  assert.equal(blocks[0].start, sessions[10]);
  assert.equal(blocks[0].end, sessions[24]);
  assert.equal(blocks[1].boundaryStart, sessions[25]);
  assert.equal(blocks[1].start, sessions[35]);
  assert.equal(blocks[1].end, sessions[49]);
  assert.equal(blocks[3].end, sessions[99]);
  assert.equal(blocks[0].purgeSessions, 10);
});

test("block geometry: oldest remainder dates are omitted and disclosed", () => {
  const sessions = Array.from({ length: 102 }, (_, i) =>
    new Date(Date.UTC(2024, 0, i + 1)).toISOString().slice(0, 10));
  const { blocks, omittedOldestDates } = selectionBlockRanges(
    { name: "selection", start: sessions[0], end: sessions[101] },
    sessions,
    { blocks: 4, purgeSessions: 10, minSessions: 0 },
  );
  // 102 % 4 = 2 remainder sessions omitted from the front.
  assert.deepEqual(omittedOldestDates, sessions.slice(0, 2));
  assert.equal(blocks[0].boundaryStart, sessions[2]);
  assert.equal(blocks[0].start, sessions[2 + 10]);
  assert.equal(blocks[0].end, sessions[2 + 24]);
});

test("block geometry refuses fewer than twenty scored sessions after the purge", () => {
  const sessions = Array.from({ length: 80 }, (_, i) =>
    new Date(Date.UTC(2024, 0, i + 1)).toISOString().slice(0, 10));
  assert.throws(
    () => selectionBlockRanges(
      { name: "selection", start: sessions[0], end: sessions[79] },
      sessions,
      { blocks: 4, purgeSessions: 10 },
    ),
    /at least twenty scored sessions per block after purging/,
  );
});

test("selection config defaults and validation", () => {
  const raw = JSON.parse(readFileSync(new URL("../autoresearch.example.json", import.meta.url), "utf8"));
  const parsed = parseEvaluationConfig(raw);
  assert.equal(parsed.maxHoldSessions, 15);
  assert.equal(parsed.purgeSessions, 15);
  assert.equal(parsed.selectionBlocks, 8);
  assert.equal(parsed.metric, "sharpe");
  assert.equal(parsed.trainSessions, 126);
  assert.equal(parsed.testSessions, 63);

  raw.evaluation.selectionBlocks = 5; // odd count
  assert.throws(() => parseEvaluationConfig(raw), /selectionBlocks/);
  raw.evaluation.selectionBlocks = 2;
  assert.throws(() => parseEvaluationConfig(raw), /selectionBlocks/);
  raw.evaluation.selectionBlocks = 18;
  assert.throws(() => parseEvaluationConfig(raw), /selectionBlocks/);
  raw.evaluation.selectionBlocks = 8;

  raw.evaluation.maxHoldSessions = 20;
  assert.throws(() => parseEvaluationConfig(raw), /purgeSessions/);
  raw.evaluation.purgeSessions = 20;
  parseEvaluationConfig(raw);
  raw.evaluation.maxHoldSessions = 0;
  assert.throws(() => parseEvaluationConfig(raw), /maxHoldSessions/);
  raw.evaluation.maxHoldSessions = 15;
  raw.evaluation.purgeSessions = 9; // below max(15,10)
  assert.throws(() => parseEvaluationConfig(raw), /purgeSessions/);
  raw.evaluation.purgeSessions = 15;

  raw.evaluation.metric = "sortino";
  assert.throws(() => parseEvaluationConfig(raw), /metric/);
  raw.evaluation.metric = "mean_return";
  parseEvaluationConfig(raw);
  delete raw.evaluation.metric;

  raw.evaluation.trainSessions = -5;
  assert.throws(() => parseEvaluationConfig(raw), /trainSessions/);
  delete raw.evaluation.trainSessions;
  raw.evaluation.testSessions = 0;
  assert.throws(() => parseEvaluationConfig(raw), /testSessions/);
  delete raw.evaluation.testSessions;
});

test("frozen periods state file is written on first resolution", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "periods-state-"));
  try {
    mkdirSync(path.join(dir, ".autoresearch/trade-long"), { recursive: true });
    loadEvaluationPeriods(dir, baseConfig(), "2026-09-28");
    const state = JSON.parse(
      readFileSync(path.join(dir, ".autoresearch/trade-long/periods.json"), "utf8"),
    );
    assert.equal(state.historyEnd, "2025-09-28");
    assert.equal(state.reservedHoldout, true);
    assert.deepEqual(state.symbols, ["CBA.AX"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
