// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { readRegistrations } from "./campaign.js";
import { readTrials } from "./cycles.js";
import { cscv, equityReturns, walkForwardWindows, type CscvReport, type Metric, type WalkForwardWindow } from "./cscv.js";

interface BlockEvidence {
  equity: Array<{ date: string; capital: number }>;
}

interface ArtifactEvidence {
  registrationId: string;
  metric: Metric;
  initialCapital: number;
  blocks: number;
  blockEquities: BlockEvidence[];
}

// Build the synchronous CSCV matrix from pre-execution registrations: every registered
// trial joined to its artifact's block equity curves. Columns are the
// concatenated block session dates in block order, identical across candidates.
async function selectionMatrix(
  cwd: string,
): Promise<
  | { ok: true; dates: string[]; series: Record<string, number[]>; metric: Metric; blocks: number }
  | { ok: false; reason: string }
> {
  const registrations = readRegistrations(cwd);
  if (registrations.length === 0) return { ok: false, reason: "No registered trials" };
  const trials = await readTrials(cwd);
  const artifactFiles = new Set<string>();
  for (const trial of trials) {
    if (!trial.artifactFile) {
      return { ok: false, reason: "Failed trials cannot be dropped from selection diagnostics" };
    }
    artifactFiles.add(trial.artifactFile);
  }
  // Interrupted attribution and direct evaluator runs still produce artifacts.
  try {
    for (const file of (await readdir(path.join(cwd, ".autoresearch/runs"))).sort()) {
      if (file.endsWith(".artifact.json")) artifactFiles.add(path.posix.join(".autoresearch/runs", file));
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const latestFile = ".autoresearch/trade-long/latest.json";
  artifactFiles.add(latestFile);
  const byRegistration = new Map<string, ArtifactEvidence>();
  for (const artifactFile of artifactFiles) {
    const evidence = await loadTrialEvidence(cwd, artifactFile);
    if (evidence.status === "failed") {
      if (artifactFile === latestFile) continue;
      return { ok: false, reason: "Failed trials cannot be dropped from selection diagnostics" };
    }
    if (evidence.status === "legacy") {
      return { ok: false, reason: "Artifacts predate block equity evidence; re-run evaluation to produce block matrices" };
    }
    if (!registrations.some((r) => r.id === evidence.artifact.registrationId)) {
      return { ok: false, reason: "Candidate artifact has no matching pre-execution registration" };
    }
    if (!byRegistration.has(evidence.artifact.registrationId)) {
      byRegistration.set(evidence.artifact.registrationId, evidence.artifact);
    }
  }
  const entries: Array<{ id: string; evidence: ArtifactEvidence }> = [];
  for (const registration of registrations) {
    const evidence = byRegistration.get(registration.id);
    if (!evidence) {
      return { ok: false, reason: `Registered candidate ${registration.id} lacks block equity evidence; failed or interrupted trials cannot be dropped` };
    }
    entries.push({ id: registration.id, evidence });
  }
  let metric: Metric | null = null;
  let blocks: number | null = null;
  let capital: number | null = null;
  for (const entry of entries) {
    const e = entry.evidence;
    if (metric === null) metric = e.metric;
    else if (metric !== e.metric) return { ok: false, reason: "Candidate artifacts disagree on the frozen selection metric" };
    if (blocks === null) blocks = e.blocks;
    else if (blocks !== e.blocks) return { ok: false, reason: "Candidate artifacts disagree on the block count" };
    if (capital === null) capital = e.initialCapital;
    else if (capital !== e.initialCapital) return { ok: false, reason: "Candidate artifacts disagree on the initial capital" };
  }
  if (metric === null || blocks === null || capital === null) {
    return { ok: false, reason: "No registered trials" };
  }
  if (!Number.isInteger(blocks) || blocks < 4 || blocks > 16 || blocks % 2 !== 0) {
    return { ok: false, reason: "Selection blocks must be even in [4, 16]" };
  }
  const series: Record<string, number[]> = {};
  let referenceDates: string[] | null = null;
  for (const entry of entries) {
    const dates: string[] = [];
    const row: number[] = [];
    for (const block of entry.evidence.blockEquities) {
      const equityDates: string[] = [];
      const returns: number[] = [];
      try {
        const converted = equityReturns(block.equity, capital);
        for (const d of converted.dates) equityDates.push(d);
        for (const r of converted.returns) returns.push(r);
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) };
      }
      dates.push(...equityDates);
      row.push(...returns);
    }
    if (referenceDates === null) referenceDates = dates;
    else if (referenceDates.length !== dates.length || referenceDates.some((d, i) => d !== dates[i])) {
      return { ok: false, reason: "Candidate matrices are not synchronous (block dates differ)" };
    }
    series[entry.id] = row;
  }
  return { ok: true, dates: referenceDates!, series, metric, blocks };
}

export async function campaignPbo(cwd: string): Promise<CscvReport> {
  const matrix = await selectionMatrix(cwd);
  if (!matrix.ok) {
    return {
      method: "Bailey et al. Algorithm 2.3: exact CSCV",
      candidates: 0,
      candidateIds: [],
      distinctSeries: 0,
      blocks: 0,
      metric: "sharpe",
      expectedSplits: 0,
      status: "unavailable",
      probability: null,
      tiePolicy: "Equal weights for IS ties; average ascending OOS ranks",
      definition: "Probability selected IS winner is strictly below median OOS; tie mass reported separately",
      reason: matrix.reason,
    };
  }
  try {
    return cscv(matrix.series, { blocks: matrix.blocks, metric: matrix.metric, dates: matrix.dates });
  } catch (error) {
    return {
      method: "Bailey et al. Algorithm 2.3: exact CSCV",
      candidates: Object.keys(matrix.series).length,
      candidateIds: Object.keys(matrix.series).sort(),
      distinctSeries: 0,
      blocks: matrix.blocks,
      metric: matrix.metric,
      expectedSplits: 0,
      status: "unavailable",
      probability: null,
      tiePolicy: "Equal weights for IS ties; average ascending OOS ranks",
      definition: "Probability selected IS winner is strictly below median OOS; tie mass reported separately",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

// Chronological walk-forward windows over the shared development calendar
// (the same concatenated block session dates used for the CSCV matrix).
export async function campaignWalkForward(
  cwd: string,
  options: { trainSessions: number; testSessions: number; purgeSessions: number } = { trainSessions: 126, testSessions: 63, purgeSessions: 15 },
): Promise<{ status: "available"; windows: WalkForwardWindow[] } | { status: "unavailable"; reason: string }> {
  const matrix = await selectionMatrix(cwd);
  if (!matrix.ok) return { status: "unavailable", reason: matrix.reason };
  try {
    return { status: "available", windows: walkForwardWindows(matrix.dates, options) };
  } catch (error) {
    return { status: "unavailable", reason: error instanceof Error ? error.message : String(error) };
  }
}

async function loadTrialEvidence(
  cwd: string,
  artifactFile: string,
): Promise<
  | { status: "ok"; artifact: ArtifactEvidence }
  | { status: "failed" }
  | { status: "legacy" }
> {
  let artifact: {
    trialRegistration?: { id?: unknown };
    summary?: { selectionMetric?: unknown; initialCapital?: unknown };
    diagnostics?: { evaluation?: { selectionBlocks?: unknown }; blocks?: BlockEvidence[] };
  };
  try {
    artifact = JSON.parse(await readFile(path.join(cwd, artifactFile), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "failed" };
    throw error;
  }
  const metric = artifact.summary?.selectionMetric;
  const registrationId = artifact.trialRegistration?.id;
  const initialCapital = artifact.summary?.initialCapital;
  const blocks = artifact.diagnostics?.evaluation?.selectionBlocks;
  const blockEquities = artifact.diagnostics?.blocks;
  if (metric !== "sharpe" && metric !== "mean_return") return { status: "legacy" };
  if (typeof registrationId !== "string") return { status: "legacy" };
  if (typeof initialCapital !== "number" || !Number.isFinite(initialCapital) || initialCapital <= 0) {
    return { status: "legacy" };
  }
  if (!Number.isInteger(blocks) || !Array.isArray(blockEquities) || blockEquities.length !== blocks) {
    return { status: "legacy" };
  }
  for (const block of blockEquities) {
    if (!Array.isArray(block.equity)) return { status: "legacy" };
  }
  return { status: "ok", artifact: { registrationId, metric, initialCapital, blocks: blocks as number, blockEquities } };
}
