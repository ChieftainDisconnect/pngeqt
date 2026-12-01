// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { campaignPbo, campaignWalkForward } from "../research/trade-long/campaign-diagnostics.js";

async function fixture(t: TestContext, ids: string[] = []) {
  const dir = await mkdtemp(path.join(tmpdir(), "cscv-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, ".autoresearch/runs"), { recursive: true });
  await mkdir(path.join(dir, ".autoresearch/trade-long"), { recursive: true });
  await writeFile(path.join(dir, ".autoresearch/trade-long/registrations.jsonl"), ids.map(id => JSON.stringify({
    id, registeredAt: "2026-01-01T00:00:00.000Z", strategySha256: id, configSha256: "config", engineVersion: "fixture",
    periods: { historyEnd: "2025-12-31", selection: { start: "2026-01-01", end: "2026-02-01" }, finalTest: { start: "2026-02-02", end: "2026-12-31" } },
  })).join("\n"));
  return dir;
}

function artifact(id: string, scale: number) {
  return {
    trialRegistration: { id },
    summary: { selectionMetric: "mean_return", initialCapital: 100 },
    diagnostics: {
      evaluation: { selectionBlocks: 4 },
      blocks: Array.from({ length: 4 }, (_, b) => ({
        equity: Array.from({ length: 8 }, (_, i) => ({
          date: new Date(Date.UTC(2026, 0, b * 8 + i + 1)).toISOString().slice(0, 10),
          capital: 100 * (1 + scale) ** (i + 1),
        })),
      })),
    },
  };
}

test("campaignPbo reports missing registrations as an explicit unavailable reason", async t => {
  const dir = await fixture(t);
  const report = await campaignPbo(dir);
  assert.equal(report.status, "unavailable");
  assert.match(report.reason!, /No registered trials/);
});

test("campaignPbo reports legacy artifacts as unavailable, never a fake zero", async t => {
  const dir = await fixture(t, ["x"]);
  const artifact = {
    diagnostics: { segments: [] },
    summary: { walkForwardScore: 0.1 },
  };
  await writeFile(path.join(dir, ".autoresearch/trials.jsonl"), `${JSON.stringify({ schemaVersion: 1, timestamp: "2026-01-01T00:00:00.000Z", source: "manual", score: 0.1, accepted: true, artifactFile: ".autoresearch/runs/x.artifact.json" })}\n`);
  await writeFile(path.join(dir, ".autoresearch/runs/x.artifact.json"), JSON.stringify(artifact));
  const report = await campaignPbo(dir);
  assert.equal(report.status, "unavailable");
  assert.match(report.reason!, /predate block equity evidence/);
});

test("campaignPbo reports a failed trial as unavailable", async t => {
  const dir = await fixture(t, ["failed"]);
  await writeFile(path.join(dir, ".autoresearch/trials.jsonl"), `${JSON.stringify({ schemaVersion: 1, timestamp: "2026-01-01T00:00:00.000Z", source: "manual", score: 0, accepted: false, error: "boom" })}\n`);
  const report = await campaignPbo(dir);
  assert.equal(report.status, "unavailable");
  assert.match(report.reason!, /Failed trials cannot be dropped/);
});

test("campaignWalkForward reports unavailable with a reason when no matrix exists", async t => {
  const dir = await fixture(t);
  const result = await campaignWalkForward(dir);
  assert.equal(result.status, "unavailable");
  assert.match(result.reason, /No registered trials/);
});

test("registered candidates without attribution or artifacts cannot be omitted", async t => {
  const dir = await fixture(t, ["a", "b", "interrupted"]);
  for (const [id, scale] of [["a", 0.02], ["b", 0.01]] as const) {
    await writeFile(path.join(dir, `.autoresearch/runs/${id}.artifact.json`), JSON.stringify(artifact(id, scale)));
  }
  await writeFile(path.join(dir, ".autoresearch/trials.jsonl"), ["a", "b"].map(id => JSON.stringify({
    schemaVersion: 1, timestamp: "2026-01-01T00:00:00.000Z", source: "manual", accepted: true,
    artifactFile: `.autoresearch/runs/${id}.artifact.json`,
  })).join("\n"));
  const report = await campaignPbo(dir);
  assert.equal(report.status, "unavailable");
  assert.equal(report.probability, null);
  assert.match(report.reason!, /Registered candidate interrupted lacks block equity evidence/);
  const windows = await campaignWalkForward(dir);
  assert.equal(windows.status, "unavailable");
});

test("campaign diagnostics join direct evaluator artifacts and count reused registrations once", async t => {
  const dir = await fixture(t, ["a", "b"]);
  await writeFile(path.join(dir, ".autoresearch/runs/a.artifact.json"), JSON.stringify(artifact("a", 0.02)));
  await writeFile(path.join(dir, ".autoresearch/runs/a-copy.artifact.json"), JSON.stringify(artifact("a", 0.02)));
  await writeFile(path.join(dir, ".autoresearch/trade-long/latest.json"), JSON.stringify(artifact("b", 0.01)));
  const report = await campaignPbo(dir);
  assert.equal(report.status, "available");
  assert.deepEqual(report.candidateIds, ["a", "b"]);
  assert.equal(report.candidates, 2);
  assert.equal(report.probability, 0);
  const windows = await campaignWalkForward(dir, { trainSessions: 8, testSessions: 8, purgeSessions: 1 });
  assert.equal(windows.status, "available");
  assert.ok(windows.windows.length > 0);
});

test("an artifact for another registration cannot fill a missing candidate", async t => {
  const dir = await fixture(t, ["a", "b"]);
  await writeFile(path.join(dir, ".autoresearch/runs/a.artifact.json"), JSON.stringify(artifact("a", 0.02)));
  await writeFile(path.join(dir, ".autoresearch/trade-long/latest.json"), JSON.stringify(artifact("unregistered", 0.01)));
  const report = await campaignPbo(dir);
  assert.equal(report.status, "unavailable");
  assert.match(report.reason!, /no matching pre-execution registration/);
});
