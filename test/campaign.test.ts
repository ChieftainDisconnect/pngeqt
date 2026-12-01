import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { digest } from "../src/evidence.js";
import {
  assertResearchOpen, readRegistrations, readSeal, registerTrial, sealQualifiedArtifact,
  sydneyToday, verifySealForArtifact, type TrialRegistration,
} from "../research/trade-long/campaign.js";
import { DEFAULT_PERIODS, scoredChampion, sealChampion } from "./helpers/campaign.js";
import { SCHEMA_VERSION } from "../research/engine/index.mjs";

function workspace(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(path.join(tmpdir(), "campaign-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, "research/trade-long"), { recursive: true });
  writeFileSync(path.join(root, "research/trade-long/strategy.ts"), "export function proposeTrade() { return null; }\n");
  writeFileSync(path.join(root, "autoresearch.config.json"), "{}\n");
  return root;
}

function registration(root: string): Omit<TrialRegistration, "id" | "registeredAt" | "reused"> {
  return { strategySha256: digest(readFileSync(path.join(root, "research/trade-long/strategy.ts"))),
    configSha256: digest(readFileSync(path.join(root, "autoresearch.config.json"))),
    engineVersion: SCHEMA_VERSION, periods: DEFAULT_PERIODS };
}

test("trial registration dedupes independent of hypothesis and key order, freezing source/settings", t => {
  const root = workspace(t);
  const input = registration(root);
  const first = registerTrial(root, { ...input, hypothesisId: "first", cycleId: "cycle-1" });
  const journal = path.join(root, ".autoresearch/trade-long/registrations.jsonl");
  const before = readFileSync(journal, "utf8");
  const reused = registerTrial(root, { ...input, hypothesisId: "second", periods: {
    finalTest: { end: DEFAULT_PERIODS.finalTest.end, start: DEFAULT_PERIODS.finalTest.start },
    selection: DEFAULT_PERIODS.selection, historyEnd: DEFAULT_PERIODS.historyEnd,
  } });
  assert.equal(reused.id, first.id);
  assert.equal(reused.registeredAt, first.registeredAt);
  assert.equal(reused.reused, true);
  assert.equal(readFileSync(journal, "utf8"), before);
  assert.equal(readRegistrations(root).length, 1);
  for (const [file, expected] of [["strategy.ts", input.strategySha256], ["config.json", input.configSha256]]) {
    assert.equal(digest(readFileSync(path.join(root, ".autoresearch/trade-long/registered", first.id, file))), expected);
  }
  const changed = registerTrial(root, { ...input, periods: { ...DEFAULT_PERIODS,
    finalTest: { ...DEFAULT_PERIODS.finalTest, end: "2026-01-01" } } });
  assert.notEqual(changed.id, first.id);
  assert.equal(readRegistrations(root).length, 2);
});

test("a qualified replacement reseals before exposure; consumed campaigns refuse registration and replacement", t => {
  const root = workspace(t);
  scoredChampion(root);
  const first = sealChampion(root);
  assert.deepEqual(verifySealForArtifact(root, first.artifactFile), first);
  writeFileSync(path.join(root, "research/trade-long/strategy.ts"), "export function proposeTrade() { return { improved: true }; }\n");
  const better = scoredChampion(root, { file: ".autoresearch/better.json", score: 0.2 });
  const second = sealChampion(root, better.file);
  assert.notEqual(second.strategySha256, first.strategySha256);
  assert.equal(second.selectionBlockScore, 0.2);
  assert.throws(() => verifySealForArtifact(root, first.artifactFile), /champion is not the sealed selection/);
  assert.deepEqual(readSeal(root), second);
  writeFileSync(path.join(root, ".autoresearch/trade-long/exposures.jsonl"), '{"status":"attempted"}\n');
  assert.throws(() => sealChampion(root, better.file), /holdout already consumed/);
  assert.throws(() => registerTrial(root, registration(root)), /holdout already consumed/);
  assert.throws(() => assertResearchOpen(root), /holdout already consumed/);
  assert.deepEqual(readSeal(root), second);
});

test("unqualified and falsified artifacts cannot replace a seal", t => {
  const root = workspace(t);
  scoredChampion(root);
  const first = sealChampion(root);
  const unqualified = scoredChampion(root, { file: ".autoresearch/unqualified.json", promotable: false });
  assert.equal(sealQualifiedArtifact(root, unqualified.file), null);
  assert.throws(() => sealChampion(root, unqualified.file), /only a qualified champion/);
  const killed = scoredChampion(root, { file: ".autoresearch/killed.json" });
  killed.artifact.trades = [];
  writeFileSync(path.join(root, killed.file), JSON.stringify(killed.artifact));
  assert.equal(sealQualifiedArtifact(root, killed.file), null);
  assert.deepEqual(readSeal(root), first);
});

test("seal binds registration, configuration and the complete artifact", t => {
  const root = workspace(t);
  assert.equal(readSeal(root), null);
  const { artifact, file } = scoredChampion(root);
  assert.throws(() => verifySealForArtifact(root, file), /champion is not the sealed selection/);
  const seal = sealChampion(root, file);
  artifact.summary.selectionBlockScore = 0.9;
  writeFileSync(path.join(root, file), JSON.stringify(artifact));
  assert.throws(() => verifySealForArtifact(root, file), /selection evidence changed/);
  artifact.summary.selectionBlockScore = seal.selectionBlockScore;
  writeFileSync(path.join(root, file), JSON.stringify(artifact));
  writeFileSync(path.join(root, "autoresearch.config.json"), '{"changed":true}');
  assert.throws(() => sealChampion(root, file), /configuration changed/);
  assert.equal(existsSync(path.join(root, ".autoresearch/trade-long/campaign.lock")), false);
});

test("sealing evidence uses the Sydney date, including the UTC date boundary", t => {
  const now = new Date("2026-10-06T14:00:00Z");
  assert.equal(sydneyToday(now), "2026-10-07");
  const root = workspace(t);
  const today = sydneyToday();
  const next = new Date(`${today}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  const tomorrow = next.toISOString().slice(0, 10);
  scoredChampion(root, { periods: { ...DEFAULT_PERIODS, finalTest: { start: today, end: tomorrow } } });
  assert.equal(sealChampion(root).holdoutEvidence, "retrospective");
  const future = scoredChampion(root, { file: ".autoresearch/future.json",
    periods: { ...DEFAULT_PERIODS, finalTest: { start: tomorrow, end: tomorrow } } });
  assert.equal(sealChampion(root, future.file).holdoutEvidence, "prospective");
});

test("malformed exposure evidence also keeps research closed", t => {
  const root = workspace(t);
  registerTrial(root, registration(root));
  writeFileSync(path.join(root, ".autoresearch/trade-long/exposures.jsonl"), '{broken');
  assert.throws(() => registerTrial(root, registration(root)), /holdout already consumed/);
});

test("registration reuse still verifies current and frozen source bytes", t => {
  const root = workspace(t);
  const input = registration(root);
  const first = registerTrial(root, input);
  const source = path.join(root, "research/trade-long/strategy.ts");
  const bytes = readFileSync(source);
  writeFileSync(source, "changed after provenance was prepared");
  assert.throws(() => registerTrial(root, input), /registration strategy.ts changed/);
  writeFileSync(source, bytes);
  writeFileSync(path.join(root, ".autoresearch/trade-long/registered", first.id, "strategy.ts"), "corrupted snapshot");
  assert.throws(() => registerTrial(root, input), /registered source integrity failure/);
  assert.equal(readRegistrations(root).length, 1);
});

test("a campaign freezes the engine and market gates across different strategies", t => {
  const root = workspace(t);
  registerTrial(root, registration(root));
  const journal = path.join(root, ".autoresearch/trade-long/registrations.jsonl");
  const before = readFileSync(journal, "utf8");
  writeFileSync(path.join(root, "research/trade-long/strategy.ts"), "export function proposeTrade() { return null; } // new candidate\n");
  assert.throws(() => registerTrial(root, { ...registration(root), engineVersion: "trading-strategy-engine.v3" }), /engine version changed/);
  for (const evaluation of [
    { marketFilter: "trend" }, { riskOffAction: "exit_next_open" }, { marketSymbols: { index: "^OTHER" } },
  ]) {
    writeFileSync(path.join(root, "autoresearch.config.json"), JSON.stringify({ evaluation }));
    assert.throws(() => registerTrial(root, registration(root)), /market gate settings changed/);
    assert.equal(readFileSync(journal, "utf8"), before);
  }
  writeFileSync(path.join(root, "autoresearch.config.json"), JSON.stringify({
    evaluation: { marketFilter: "none", riskOffAction: "block_entries" }, agent: { timeoutSeconds: 900 },
  }));
  assert.doesNotThrow(() => registerTrial(root, registration(root)));
  assert.equal(readRegistrations(root).length, 2);
});
