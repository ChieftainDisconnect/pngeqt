// free signals: https://194-242-56-10.sslip.io/m/gh
import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { digest, putManifest, putObject } from "../src/evidence.js";
import { loadEvaluationConfig, loadEvaluationPeriods, latestDataDate } from "../research/trade-long/walkforward.js";
import { assertResearchOpen, readSeal, registerTrial } from "../research/trade-long/campaign.js";
import { scoredChampion, sealChampion } from "./helpers/campaign.js";

const RELEASE_SCRIPT = new URL("../research/trade-long/release.ts", import.meta.url).pathname;
const EVAL_SCRIPT = new URL("../research/trade-long/eval.ts", import.meta.url).pathname;
const STRATEGY = `export const STRATEGY_BOILERPLATE = false;
export function proposeTrade(history) {
  const last = history.at(-1);
  if (history.length !== 90 || Number(last.date.slice(-2)) % 5 !== 0) return null;
  const close = last.close;
  return { side: 'long', entry: { min: close - 1, max: close + 1 },
    stopLoss: close - 4, target: close + 8, maxHoldDays: 4,
    setup: 'release-fixture', regime: 'test', strategyVersion: 'fixture' };
}
`;
const NOTES = "Release fixture notes.\n";

function rescore(root: string, candidateArchive?: string) {
  const config = loadEvaluationConfig(path.join(root, "autoresearch.config.json"));
  const periods = loadEvaluationPeriods(root, config, latestDataDate(config));
  const { artifact, file } = scoredChampion(root, { periods, dbPath: config.dbPath });
  if (candidateArchive) writeFileSync(path.join(root, file), JSON.stringify({ ...artifact, candidateArchive }));
  return sealChampion(root, file);
}

async function workspace(t: { after: (fn: () => void) => void }, options: {
  sealed?: boolean; strategy?: string; evaluation?: Record<string, unknown>;
} = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "release-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  symlinkSync(path.join(process.cwd(), "node_modules"), path.join(root, "node_modules"));
  writeFileSync(path.join(root, "package.json"), '{"type":"module"}');
  mkdirSync(path.join(root, "research/trade-long"), { recursive: true });
  mkdirSync(path.join(root, "db"), { recursive: true });
  const strategy = options.strategy ?? STRATEGY;
  writeFileSync(path.join(root, "research/trade-long/strategy.ts"), strategy);
  writeFileSync(path.join(root, "research/trade-long/strategy.md"), NOTES);
  const dbPath = path.join(root, "db/market.db");
  const market = new DatabaseSync(dbPath);
  market.exec(`CREATE TABLE prices (symbol TEXT, date TEXT, open REAL, high REAL, low REAL,
    close REAL, adj_close REAL, volume INTEGER, PRIMARY KEY(symbol, date));`);
  const insert = market.prepare("INSERT INTO prices VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  for (let day = 0; day < 1900; day++) {
    const date = new Date(Date.UTC(2021, 0, 1) + day * 86_400_000).toISOString().slice(0, 10);
    for (const [symbol, drift] of [["AAA", 0.06], ["BBB", 0.05]] as const) {
      const close = 100 + day * drift;
      insert.run(symbol, date, close, close + 1, close - 1, close, close, 1_000_000);
    }
  }
  market.close();
  writeFileSync(path.join(root, "autoresearch.config.json"), JSON.stringify({
    evaluation: { dbPath, symbols: ["AAA", "BBB"], trainingStart: "2021-01-01",
      trainingEnd: "2021-06-30", segmentMonths: 6, ...options.evaluation },
    executionCosts: { brokeragePerSide: 0, slippageBpsPerSide: 0 },
  }));
  const store = path.join(root, ".validation");
  const candidateArchive = await putManifest(store, {
    strategy: await putObject(store, strategy), notes: await putObject(store, NOTES), provenance: null,
  });
  rescore(root, candidateArchive);
  writeFileSync(path.join(root, ".autoresearch/best.json"), JSON.stringify({
    timestamp: new Date().toISOString(), command: "fixture", metricName: "walkForwardScore",
    score: 0.5, logFile: ".autoresearch/run.log", artifactFile: ".autoresearch/champion.json",
  }));
  if (options.sealed === false) rmSync(path.join(root, ".autoresearch/trade-long/seal.json"));
  return root;
}

function release(root: string, ...args: string[]) {
  return spawnSync(process.execPath, ["--import", "tsx", RELEASE_SCRIPT, ...args],
    { cwd: root, encoding: "utf8", timeout: 120_000 });
}

test("evaluation and sealed release both apply the configured market gate", async t => {
  // An explicitly configured benchmark without observations means cash,
  // including during holdout execution, rather than silently disabling gates.
  const root = await workspace(t, { evaluation: { marketFilter: "trend", marketSymbols: { index: "^MISSING" } } });
  const evaluated = spawnSync(process.execPath, ["--import", "tsx", EVAL_SCRIPT], {
    cwd: root, encoding: "utf8", timeout: 120000,
  });
  assert.equal(evaluated.status, 0, evaluated.stderr);
  const artifact = JSON.parse(readFileSync(path.join(root, ".autoresearch/trade-long/latest.json"), "utf8"));
  assert.equal(artifact.summary.totalEvolutionTrades, 0);
  assert.equal(artifact.diagnostics.exposure.evolution.timeInvestedPct, 0);
  assert.ok(artifact.diagnostics.exposure.evolution.marketBlockedDays > 0);
  assert.ok(artifact.diagnostics.exposure.blocks.every((block: { marketBlockedDays: number }) => block.marketBlockedDays > 0));
  const released = release(root);
  assert.equal(released.status, 0, released.stderr);
  const entry = readFileSync(path.join(root, ".autoresearch/trade-long/exposures.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line)).at(-1);
  assert.equal(entry.result.trades, 0);
  assert.equal(entry.result.return, 0);
  assert.equal(entry.result.exposure.timeInvestedPct, 0);
  assert.ok(entry.result.exposure.marketBlockedDays > 0);
});
function exposures(root: string) {
  return readFileSync(path.join(root, ".autoresearch/trade-long/exposures.jsonl"), "utf8")
    .trim().split("\n").map(line => JSON.parse(line));
}
function noExposure(root: string) {
  assert.equal(existsSync(path.join(root, ".autoresearch/trade-long/exposures.jsonl")), false);
}

test("release refuses an unsealed champion and a seal naming another strategy", async t => {
  const root = await workspace(t, { sealed: false });
  const first = release(root);
  assert.notEqual(first.status, 0);
  assert.match(first.stderr, /champion is not the sealed selection/);
  noExposure(root);
  const seal = sealChampion(root);
  writeFileSync(path.join(root, ".autoresearch/trade-long/seal.json"), JSON.stringify({ ...seal, strategySha256: "0".repeat(64) }));
  const mismatch = release(root);
  assert.notEqual(mismatch.status, 0);
  assert.match(mismatch.stderr, /champion is not the sealed selection/);
  noExposure(root);
});

test("release retains the promotability gate even for a crafted seal", async t => {
  const root = await workspace(t);
  const file = path.join(root, ".autoresearch/champion.json");
  const artifact = JSON.parse(readFileSync(file, "utf8"));
  artifact.summary.promotable = false;
  writeFileSync(file, JSON.stringify(artifact));
  const seal = readSeal(root)!;
  writeFileSync(path.join(root, ".autoresearch/trade-long/seal.json"), JSON.stringify({ ...seal, artifactSha256: digest(readFileSync(file)) }));
  const result = release(root);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /not promotable/);
  noExposure(root);
});

test("release purges, consumes once, and --retry reports the successful result", async t => {
  const root = await workspace(t);
  const first = release(root);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.match(first.stdout, /--- Final Test \(sealed\) ---/);
  const rows = exposures(root);
  assert.equal(rows.length, 2);
  const [attempt, entry] = rows;
  assert.equal(attempt.status, "attempted");
  assert.equal(entry.status, "succeeded");
  assert.equal(attempt.id, entry.id);
  assert.deepEqual(entry.finalTest, { from: "2025-03-16", to: "2026-03-15" });
  assert.equal(entry.scoredStart, "2025-03-31");
  assert.equal(entry.purgedDates.length, 15);
  assert.equal(entry.purgedDates[0], "2025-03-16");
  assert.equal(entry.purgedDates.at(-1), "2025-03-30");
  assert.equal(entry.strategySha256, digest(STRATEGY));
  assert.equal(entry.engineVersion, "trading-strategy-engine.v4");
  assert.equal(entry.holdoutEvidence, "retrospective");
  assert.match(entry.executionPolicySha256, /^[a-f0-9]{64}$/);
  assert.ok(Number.isFinite(entry.result.return));
  assert.ok(entry.result.trades > 0);
  assert.equal(readFileSync(path.join(root, "research/trade-long/strategy.ts"), "utf8"), STRATEGY);
  const second = release(root);
  assert.notEqual(second.status, 0);
  assert.match(second.stderr, /holdout already consumed/);
  const reported = release(root, "--retry");
  assert.equal(reported.status, 0, reported.stdout + reported.stderr);
  assert.match(reported.stdout, /journaled result reused/);
  assert.deepEqual(exposures(root), rows);
  assert.throws(() => assertResearchOpen(root), /holdout already consumed/);
});

test("release refuses incomplete explicit holdouts; partial execution is labelled and consumed", async t => {
  const root = await workspace(t, { evaluation: { finalTestEnd: "2099-01-01" } });
  const refused = release(root);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /holdout is incomplete/);
  noExposure(root);
  const partial = release(root, "--allow-partial");
  assert.equal(partial.status, 0, partial.stdout + partial.stderr);
  assert.match(partial.stderr, /WARNING: HOLDOUT INCOMPLETE/);
  assert.equal(exposures(root).at(-1).holdoutEvidence, "retrospective-incomplete");
  assert.equal(exposures(root).at(-1).requestedEnd, "2099-01-01");
  assert.equal(exposures(root).at(-1).finalTest.to, "2026-03-15");
  assert.notEqual(release(root, "--allow-partial").status, 0);
});

test("latest data before today still fails when the reserved year is too short", async t => {
  const root = await workspace(t, { evaluation: { historyEnd: "2025-12-31" } });
  const result = release(root);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /holdout is incomplete/);
  noExposure(root);
});

test("release refuses stale endpoint coverage for a configured symbol", async t => {
  const root = await workspace(t);
  const db = new DatabaseSync(path.join(root, "db/market.db"));
  db.prepare("DELETE FROM prices WHERE symbol = ? AND date = ?").run("BBB", "2026-03-15");
  db.close();
  rescore(root);
  const result = release(root);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /holdout source coverage is incomplete for BBB/);
  noExposure(root);
});

test("holdout attempt is recorded before strategy execution and failures cannot be rerun", async t => {
  const strategy = `import { readFileSync } from 'node:fs';
    export const STRATEGY_BOILERPLATE = false;
    export function proposeTrade() {
      const entry = JSON.parse(readFileSync('.autoresearch/trade-long/exposures.jsonl','utf8').trim());
      if (entry.status !== 'attempted') throw new Error('consumption missing');
      throw new Error('fixture failure AFTER consumption');
    }`;
  const root = await workspace(t, { strategy });
  const first = release(root);
  assert.notEqual(first.status, 0);
  assert.match(first.stderr, /fixture failure AFTER consumption/);
  const rows = exposures(root);
  assert.deepEqual(rows.map(row => row.status), ["attempted", "failed"]);
  assert.match(rows[1].error, /fixture failure AFTER consumption/);
  const second = release(root);
  assert.notEqual(second.status, 0);
  assert.match(second.stderr, /holdout already consumed/);
  const reported = release(root, "--retry");
  assert.notEqual(reported.status, 0);
  assert.match(reported.stderr, /recorded holdout failure:.*fixture failure AFTER consumption/);
  assert.deepEqual(exposures(root), rows);
  const evaluation = spawnSync(process.execPath, ["--import", "tsx", EVAL_SCRIPT], { cwd: root, encoding: "utf8" });
  assert.notEqual(evaluation.status, 0);
  assert.match(evaluation.stderr, /holdout already consumed/);
});

test("interrupted attempts remain consumed and --retry reports interruption", async t => {
  const root = await workspace(t);
  assert.equal(release(root).status, 0);
  const attempted = exposures(root)[0];
  writeFileSync(path.join(root, ".autoresearch/trade-long/exposures.jsonl"), `${JSON.stringify(attempted)}\n`);
  const result = release(root, "--retry");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /recorded holdout attempt did not complete/);
  assert.deepEqual(exposures(root), [attempted]);
});

test("legacy and incompatible execution-policy results cannot be reused or reopen the holdout", async t => {
  const root = await workspace(t);
  assert.equal(release(root).status, 0);
  const existing = exposures(root).at(-1);
  const legacy = { ...existing };
  delete legacy.executionPolicySha256;
  const exposuresPath = path.join(root, ".autoresearch/trade-long/exposures.jsonl");
  for (const entry of [legacy, { ...existing, executionPolicySha256: "0".repeat(64) }]) {
    writeFileSync(exposuresPath, `${JSON.stringify(entry)}\n`);
    const retry = release(root, "--retry");
    assert.notEqual(retry.status, 0);
    assert.match(retry.stderr, /incompatible.*execution policy/);
    assert.notEqual(release(root).status, 0);
    assert.deepEqual(exposures(root), [entry]);
  }
});

test("the holding mandate is still enforced after purging", async t => {
  const root = await workspace(t, { strategy: STRATEGY.replace("maxHoldDays: 4", "maxHoldDays: 20") });
  const first = release(root);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.equal(exposures(root).at(-1).result.trades, 0);
});

test("changing data or holdout bounds requires recomputation and resealing before exposure", async t => {
  const root = await workspace(t);
  const db = new DatabaseSync(path.join(root, "db/market.db"));
  db.prepare("UPDATE prices SET volume = volume + 1 WHERE date = ?").run("2026-03-15");
  db.close();
  const stale = release(root);
  assert.notEqual(stale.status, 0);
  assert.match(stale.stderr, /price data changed; rescore/);
  noExposure(root);
  rescore(root);
  const cfgFile = path.join(root, "autoresearch.config.json");
  const cfg = JSON.parse(readFileSync(cfgFile, "utf8"));
  cfg.evaluation.finalTestEnd = "2026-03-10";
  writeFileSync(cfgFile, JSON.stringify(cfg));
  const changed = release(root);
  assert.notEqual(changed.status, 0);
  assert.match(changed.stderr, /evaluation basis changed; rescore/);
  noExposure(root);
  rescore(root);
  const released = release(root);
  assert.equal(released.status, 0, released.stdout + released.stderr);
  assert.equal(exposures(root).at(-1).finalTest.to, "2026-03-10");
  assert.throws(() => registerTrial(root, JSON.parse(readFileSync(path.join(root, ".autoresearch/champion.json"), "utf8")).trialRegistration), /holdout already consumed/);
});

test("failed research execution still leaves its trial registered", async t => {
  const strategy = "export const STRATEGY_BOILERPLATE = false; export function proposeTrade() { throw new Error('registered research failure'); }";
  const root = await workspace(t, { strategy, sealed: false });
  rmSync(path.join(root, ".autoresearch/trade-long/registrations.jsonl"));
  const result = spawnSync(process.execPath, ["--import", "tsx", EVAL_SCRIPT], { cwd: root, encoding: "utf8", timeout: 120_000,
    env: { ...process.env, AR_HYPOTHESIS_ID: "failed-hypothesis", AR_CYCLE_ID: "failed-cycle" } });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /registered research failure/);
  const registrations = readFileSync(path.join(root, ".autoresearch/trade-long/registrations.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(registrations.length, 1);
  assert.equal(registrations[0].strategySha256, digest(strategy));
  assert.equal(registrations[0].hypothesisId, "failed-hypothesis");
  assert.equal(registrations[0].cycleId, "failed-cycle");
});
