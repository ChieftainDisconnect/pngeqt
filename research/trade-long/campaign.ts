// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// ShareAnalysis validation_campaign.py:225-256, 361-378, 441-486.
// Registrations precede execution. Selection can improve until the first
// holdout attempt; that attempt permanently closes research in this campaign.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { canonical, digest } from "../../src/evidence.js";
import { auditArtifact, type EvaluationArtifact } from "./falsification.js";
import type { EvaluationConfig } from "./walkforward.js";

export const CAMPAIGN_DIRECTORY = ".autoresearch/trade-long";
export const EXPOSURES_FILE = `${CAMPAIGN_DIRECTORY}/exposures.jsonl`;
const REGISTRATIONS_FILE = `${CAMPAIGN_DIRECTORY}/registrations.jsonl`;
const SEAL_FILE = `${CAMPAIGN_DIRECTORY}/seal.json`;

export interface TrialPeriods {
  historyEnd: string;
  selection: { start: string; end: string };
  finalTest: { start: string; end: string };
}

export interface TrialRegistration {
  id: string;
  registeredAt: string;
  strategySha256: string;
  configSha256: string;
  engineVersion: string;
  periods: TrialPeriods;
  hypothesisId?: string;
  cycleId?: string;
  reused?: boolean;
}

export interface CampaignSeal {
  sealedAt: string;
  strategySha256: string;
  selectionBlockScore: number;
  artifactFile: string;
  periods: TrialPeriods;
  holdoutEvidence: "prospective" | "retrospective";
  // Bind the entire scored artifact and its registered settings, not just source.
  artifactSha256?: string;
  configSha256?: string;
  registrationId?: string;
}

export interface SelectionArtifact extends EvaluationArtifact {
  provenance?: { strategySha256?: string; configSha256?: string; dataSha256?: string };
  engineVersion?: string;
  trialRegistration?: TrialRegistration;
  summary?: { promotable?: unknown; selectionBlockScore?: number };
  diagnostics?: EvaluationArtifact["diagnostics"] & {
    evaluation?: { historyEnd?: string; periods?: Omit<TrialPeriods, "historyEnd"> };
  };
}

export function sydneyToday(now = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-AU", {
    timeZone: "Australia/Sydney", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(now);
  const get = (type: string) => parts.find(part => part.type === type)!.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

// Hash logical price inputs, not SQLite storage bytes: adding an index or
// checkpointing a WAL does not change the evidence, while a revised bar does.
// Unlike ShareAnalysis's proportional price reconciliation, revisions here
// require recomputation and requalification before any holdout is exposed.
export function evaluationDataSha256(config: EvaluationConfig): string {
  const symbols = [...new Set([...config.symbols, ...Object.values(config.marketSymbols ?? {})])].sort();
  const db = new DatabaseSync(config.dbPath, { readOnly: true });
  try {
    const rows = db.prepare(`SELECT symbol, date, open, high, low, close, adj_close, volume
      FROM prices WHERE symbol IN (${symbols.map(() => "?").join(",")}) ORDER BY symbol, date`).all(...symbols);
    return digest(canonical(rows));
  } finally { db.close(); }
}

export function trialPeriods(periods: TrialPeriods): TrialPeriods {
  return {
    historyEnd: periods.historyEnd,
    selection: { start: periods.selection.start, end: periods.selection.end },
    finalTest: { start: periods.finalTest.start, end: periods.finalTest.end },
  };
}

export function readJsonLines<T>(file: string): T[] {
  if (!existsSync(file)) return [];
  // Fail closed: malformed exposure evidence must never reopen research.
  return readFileSync(file, "utf8").split("\n").filter(line => line.trim()).map(line => JSON.parse(line) as T);
}

export function atomicWrite(file: string, contents: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, contents, { flag: "wx" });
    renameSync(temporary, file);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

// Serialize short state mutations across evaluation, promotion and release.
// Release drops this lock before executing: an interrupted backtest remains
// consumed, and --retry can report the recorded attempt without a stale lock.
export function withCampaignLock<T>(cwd: string, action: () => T): T {
  const directory = path.join(cwd, CAMPAIGN_DIRECTORY);
  mkdirSync(directory, { recursive: true });
  const lock = path.join(directory, "campaign.lock");
  try { mkdirSync(lock); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("campaign state is busy; try again after the current state write");
    throw error;
  }
  try { return action(); } finally { rmdirSync(lock); }
}

// Caller holds the campaign lock. Replace the complete journal atomically so
// a crash cannot leave a partial JSONL row; existing rows remain byte-for-byte.
export function appendJsonLine(file: string, value: unknown): void {
  const previous = existsSync(file) ? readFileSync(file, "utf8") : "";
  atomicWrite(file, `${previous}${previous && !previous.endsWith("\n") ? "\n" : ""}${JSON.stringify(value)}\n`);
}

export function assertResearchOpen(cwd: string): void {
  const file = path.join(cwd, EXPOSURES_FILE);
  if (existsSync(file) && readFileSync(file, "utf8").trim()) {
    throw new Error("holdout already consumed; research and champion replacement are closed for this campaign");
  }
}

export function readRegistrations(cwd: string): TrialRegistration[] {
  return readJsonLines<TrialRegistration>(path.join(cwd, REGISTRATIONS_FILE));
}

export function registerTrial(cwd: string,
  input: Omit<TrialRegistration, "id" | "registeredAt" | "reused">): TrialRegistration {
  return withCampaignLock(cwd, () => {
    assertResearchOpen(cwd);
    const periods = trialPeriods(input.periods);
    const id = digest(canonical({ strategySha256: input.strategySha256, configSha256: input.configSha256, periods })).slice(0, 20);
    const registrations = readRegistrations(cwd);
    const existing = registrations.find(entry => entry.id === id);
    if (registrations.some(entry => entry.engineVersion !== input.engineVersion)) {
      throw new Error("registered engine version changed; archive the campaign, start a new campaign and rescore");
    }
    // Frozen source/settings copies also survive an evaluator crash before its
    // artifact is written (the content-addressed candidate archive holds notes).
    const sources = [
      ["strategy.ts", "research/trade-long/strategy.ts", input.strategySha256],
      ["config.json", "autoresearch.config.json", input.configSha256],
    ] as const;
    for (const [name, source, expected] of sources) {
      const bytes = readFileSync(path.join(cwd, source));
      if (digest(bytes) !== expected) throw new Error(`registration ${name} changed while preparing evidence`);
      if (name === "config.json" && registrations.length) {
        const first = registrations[0];
        const frozenConfig = JSON.parse(readFileSync(path.join(cwd, CAMPAIGN_DIRECTORY, "registered", first.id, "config.json"), "utf8"));
        const gateSettings = (config: { evaluation?: { marketFilter?: string; riskOffAction?: string; marketSymbols?: Record<string, string> } }) => ({
          marketFilter: config.evaluation?.marketFilter ?? "none",
          riskOffAction: config.evaluation?.riskOffAction ?? "block_entries",
          index: config.evaluation?.marketSymbols === undefined ? "^AXJO" : config.evaluation.marketSymbols.index ?? null,
        });
        if (canonical(gateSettings(frozenConfig)) !== canonical(gateSettings(JSON.parse(bytes.toString("utf8"))))) {
          throw new Error("registered market gate settings changed; archive the campaign, start a new campaign and rescore");
        }
      }
      const frozen = path.join(cwd, CAMPAIGN_DIRECTORY, "registered", id, name);
      if (existsSync(frozen) && digest(readFileSync(frozen)) !== expected) throw new Error("registered source integrity failure");
      if (!existsSync(frozen)) atomicWrite(frozen, bytes.toString("utf8"));
    }
    // Deliberately differs from ShareAnalysis's duplicate error: pre-loop
    // requalification evaluates unchanged incumbents and must remain usable.
    if (existing) return { ...existing, reused: true };
    const registration = { ...input, periods, id, registeredAt: new Date().toISOString() };
    appendJsonLine(path.join(cwd, REGISTRATIONS_FILE), registration);
    return registration;
  });
}

export function readSeal(cwd: string): CampaignSeal | null {
  const file = path.join(cwd, SEAL_FILE);
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as CampaignSeal : null;
}

function readArtifact(cwd: string, artifactFile: string): SelectionArtifact {
  return JSON.parse(readFileSync(path.resolve(cwd, artifactFile), "utf8")) as SelectionArtifact;
}

export function selectionForArtifact(cwd: string, artifactFile: string): Omit<CampaignSeal, "sealedAt" | "holdoutEvidence"> {
  const artifact = readArtifact(cwd, artifactFile);
  const evaluation = artifact.diagnostics?.evaluation;
  const score = artifact.summary?.selectionBlockScore;
  const strategySha256 = artifact.provenance?.strategySha256;
  if (!strategySha256 || !evaluation?.historyEnd || !evaluation.periods?.selection ||
      !evaluation.periods.finalTest || typeof score !== "number" || !Number.isFinite(score)) {
    throw new Error("champion lacks registered selection evidence; rescore before sealing");
  }
  return { strategySha256, selectionBlockScore: score, artifactFile,
    periods: trialPeriods({ ...evaluation.periods, historyEnd: evaluation.historyEnd }) };
}

export function sealSelection(cwd: string,
  input: Omit<CampaignSeal, "sealedAt" | "holdoutEvidence">): CampaignSeal {
  return withCampaignLock(cwd, () => {
    assertResearchOpen(cwd);
    const artifact = readArtifact(cwd, input.artifactFile);
    const selected = selectionForArtifact(cwd, input.artifactFile);
    if (selected.strategySha256 !== input.strategySha256 ||
        selected.selectionBlockScore !== input.selectionBlockScore ||
        canonical(selected.periods) !== canonical(trialPeriods(input.periods))) {
      throw new Error("seal does not match scored selection evidence");
    }
    if (artifact.summary?.promotable !== true ||
        auditArtifact(input.artifactFile, artifact, new Date().toISOString()).verdict === "killed") {
      throw new Error("only a qualified champion that survives falsification can be sealed");
    }
    const registration = readRegistrations(cwd).find(entry => entry.id === artifact.trialRegistration?.id);
    if (!registration || registration.strategySha256 !== input.strategySha256 ||
        registration.configSha256 !== artifact.provenance?.configSha256 ||
        registration.engineVersion !== artifact.engineVersion ||
        canonical(registration.periods) !== canonical(selected.periods)) {
      throw new Error("champion lacks a matching trial registration; rescore before sealing");
    }
    const configSha256 = digest(readFileSync(path.join(cwd, "autoresearch.config.json")));
    if (configSha256 !== registration.configSha256) throw new Error("configuration changed; rescore and requalify before sealing");
    const artifactSha256 = digest(readFileSync(path.resolve(cwd, input.artifactFile)));
    const previous = readSeal(cwd);
    if (previous?.artifactSha256 === artifactSha256 && previous.artifactFile === input.artifactFile) return previous;
    // User-approved divergence from ShareAnalysis: champion promotions keep
    // improving selection while the holdout is untouched. Exposure, rather
    // than the first promotion, makes the selection immutable.
    const seal: CampaignSeal = { ...selected, configSha256, artifactSha256, registrationId: registration.id,
      sealedAt: new Date().toISOString(),
      holdoutEvidence: selected.periods.finalTest.start <= sydneyToday() ? "retrospective" : "prospective" };
    atomicWrite(path.join(cwd, SEAL_FILE), `${JSON.stringify(seal, null, 2)}\n`);
    return seal;
  });
}

export function verifySealForArtifact(cwd: string, artifactFile: string): CampaignSeal {
  const seal = readSeal(cwd);
  const artifact = readArtifact(cwd, artifactFile);
  if (!seal || seal.strategySha256 !== artifact.provenance?.strategySha256) {
    throw new Error("champion is not the sealed selection");
  }
  if (seal.artifactSha256 !== digest(readFileSync(path.resolve(cwd, artifactFile))) ||
      seal.configSha256 !== artifact.provenance?.configSha256 ||
      seal.registrationId !== artifact.trialRegistration?.id ||
      canonical(seal.periods) !== canonical(selectionForArtifact(cwd, artifactFile).periods)) {
    throw new Error("champion selection evidence changed; rescore and reseal before release");
  }
  const registration = readRegistrations(cwd).find(entry => entry.id === seal.registrationId);
  if (!registration || registration.strategySha256 !== seal.strategySha256 ||
      registration.configSha256 !== seal.configSha256 || registration.engineVersion !== artifact.engineVersion ||
      canonical(registration.periods) !== canonical(seal.periods)) {
    throw new Error("sealed selection lacks its matching trial registration; cannot release");
  }
  return seal;
}

export function sealQualifiedArtifact(cwd: string, artifactFile?: string): CampaignSeal | null {
  assertResearchOpen(cwd);
  if (!artifactFile) return null;
  const artifact = readArtifact(cwd, artifactFile);
  if (artifact.summary?.promotable !== true ||
      auditArtifact(artifactFile, artifact, new Date().toISOString()).verdict === "killed") return null;
  return sealSelection(cwd, selectionForArtifact(cwd, artifactFile));
}
