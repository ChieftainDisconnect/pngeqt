// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// Only the sealed champion sees the holdout. Consume before execution, including
// failures; --retry reports recorded evidence and never executes another test.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { canonical, digest } from "../../src/evidence.js";
import { verifiedCandidate } from "./candidate-evidence.js";
import {
  appendJsonLine, assertResearchOpen, evaluationDataSha256, EXPOSURES_FILE, readJsonLines, sydneyToday, trialPeriods,
  verifySealForArtifact, withCampaignLock, type SelectionArtifact,
} from "./campaign.js";
import {
  HISTORY_END_SENTINEL, loadAllCandles, loadEvaluationConfig,
  loadEvaluationFeatures, loadEvaluationPeriods, latestDataDate, runWindow,
  writeMarketContext, resolvePortfolioSettings, windowedStrategyPathFor, executionFeatures,
} from "./walkforward.js";
import { SCHEMA_VERSION } from "../engine/index.mjs";
import type { ExposureDiagnostics } from "../engine/index.mjs";
import type { BestResult } from "../../src/types.js";

interface ExposureEntry {
  id: string;
  timestamp: string;
  status: "attempted" | "succeeded" | "failed";
  championScore: number;
  championArtifact: string;
  strategySha256: string;
  configSha256: string;
  sealedAt: string;
  finalTest: { from: string; to: string };
  scoredStart: string;
  purgedDates: string[];
  holdoutEvidence: "prospective" | "retrospective" | "retrospective-incomplete";
  requestedEnd: string;
  engineVersion: string;
  executionPolicySha256?: string; // Absent on incompatible legacy evidence.
  inputSha256: string;
  error?: string;
  result?: {
    return: number;
    annualizedReturn: number | null;
    alpha: number | null;
    maxDrawdownPct: number;
    trades: number;
    winRate: number;
    exposure: ExposureDiagnostics;
  };
}

const args = process.argv.slice(2).filter(arg => arg !== "--");
for (const arg of args) {
  if (arg !== "--allow-partial" && arg !== "--retry") throw new Error(`unknown release option: ${arg}`);
}
const allowPartial = args.includes("--allow-partial");
const retry = args.includes("--retry");
const cwd = process.cwd();
const exposuresPath = path.join(cwd, EXPOSURES_FILE);
const config = loadEvaluationConfig();
const portfolio = resolvePortfolioSettings(config.portfolio);
const today = sydneyToday();
if (!retry) assertResearchOpen(cwd);

const bestPath = path.join(cwd, ".autoresearch/best.json");
if (!existsSync(bestPath)) throw new Error("no champion found; promote a champion before release");
const best = JSON.parse(readFileSync(bestPath, "utf8")) as BestResult;
if (!best.artifactFile) throw new Error("champion lacks scored evidence; cannot release");
const artifactFile = best.artifactFile;
const championArtifact = JSON.parse(readFileSync(path.join(cwd, artifactFile), "utf8")) as SelectionArtifact;
const seal = verifySealForArtifact(cwd, artifactFile);
const strategySha256 = seal.strategySha256;
const configSha256 = digest(readFileSync(path.join(cwd, "autoresearch.config.json")));
if (seal.configSha256 !== configSha256 || championArtifact.engineVersion !== SCHEMA_VERSION) {
  throw new Error("evaluation basis changed; rescore and requalify before release");
}
if (championArtifact.provenance?.dataSha256 !== evaluationDataSha256(config)) {
  throw new Error("price data changed; rescore and requalify before release");
}
if (championArtifact.summary?.promotable !== true) {
  throw new Error("champion is not promotable; only a promotable champion can be released on the final test");
}
const latest = latestDataDate(config);
const periods = loadEvaluationPeriods(cwd, config, latest);
if (canonical(seal.periods) !== canonical(trialPeriods(periods))) {
  throw new Error("holdout or research periods changed; rescore and reseal before release");
}

// Calculate the required period from the frozen research boundary and current
// data. Unlike ShareAnalysis's explicit holdoutEnd, the default reserves at
// least a historical year; no extra prospective year is imposed.
const anniversary = new Date(`${periods.historyEnd}T00:00:00Z`);
anniversary.setUTCFullYear(anniversary.getUTCFullYear() + 1);
const requestedEnd = config.finalTestEnd && config.finalTestEnd !== HISTORY_END_SENTINEL
  ? config.finalTestEnd : anniversary.toISOString().slice(0, 10);
const elapsedEnd = [periods.finalTest.end, today].sort()[0];
const incomplete = requestedEnd >= today || periods.finalTest.end < requestedEnd || periods.finalTest.end >= today;
if (incomplete && !allowPartial) {
  throw new Error(`holdout is incomplete; requires data through ${requestedEnd} and an end strictly before ${today}; use --allow-partial for retrospective-incomplete evidence`);
}
// The current session is never elapsed, even when prices for it are present.
const yesterday = new Date(`${today}T00:00:00Z`);
yesterday.setUTCDate(yesterday.getUTCDate() - 1);
const end = elapsedEnd === today ? yesterday.toISOString().slice(0, 10) : elapsedEnd;
if (periods.finalTest.start > end) throw new Error(`no elapsed final-test data after historyEnd ${periods.historyEnd}`);

const allCandles = loadAllCandles(config);
const dates = [...new Set(Object.values(allCandles).flatMap(bars => bars
  .filter(bar => bar.date >= periods.finalTest.start && bar.date <= end).map(bar => bar.date)))].sort();
if (dates.length <= config.purgeSessions + 1) throw new Error("holdout source coverage is incomplete after purging; no results exposed");
const finalDate = dates.at(-1)!;
// Stricter than ShareAnalysis's union-date endpoint check: do not silently
// release a book with stale coverage for one of its configured symbols.
for (const [symbol, bars] of Object.entries(allCandles)) {
  if (!bars.some(bar => bar.date === finalDate)) throw new Error(`holdout source coverage is incomplete for ${symbol}; no results exposed`);
}
const purgedDates = dates.slice(0, config.purgeSessions);
const scoredStart = dates[config.purgeSessions];
const finalTest = { from: periods.finalTest.start, to: finalDate };
const scoredRange = { name: "finalTest", start: scoredStart, end: finalDate };
const holdoutEvidence = incomplete ? "retrospective-incomplete" as const : seal.holdoutEvidence;
if (incomplete) console.error("WARNING: HOLDOUT INCOMPLETE. This attempt consumes the holdout and reports retrospective-incomplete evidence.");

// Preserve the execution-policy identity introduced with the holding mandate.
// Purge and release semantics now also define compatibility.
const executionPolicySha256 = createHash("sha256")
  .update(readFileSync(new URL("../engine/portfolio-backtest.mjs", import.meta.url)))
  .update(readFileSync(new URL("../engine/market-regime.mjs", import.meta.url)))
  .update(readFileSync(new URL("../engine/exposure.mjs", import.meta.url)))
  .update(readFileSync(new URL("./release.ts", import.meta.url)))
  .update("\0").update(canonical({ engineVersion: SCHEMA_VERSION,
    maxHoldSessions: config.maxHoldSessions, purgeSessions: config.purgeSessions,
    portfolio, executionCosts: config.executionCosts,
    marketFilter: config.marketFilter, riskOffAction: config.riskOffAction })).digest("hex");

// Features and verified source are preflight inputs. No strategy is invoked
// before the attempt is durably recorded below.
const features = loadEvaluationFeatures(config, [scoredRange]);
const bundle = await verifiedCandidate(cwd, artifactFile);
const marketSeries = writeMarketContext(config);
const backtestFeatures = { ...executionFeatures(config), timesfm: features?.forecasts };
const inputSha256 = digest(canonical({
  candles: Object.fromEntries(Object.entries(allCandles).map(([symbol, bars]) =>
    [symbol, bars.filter(bar => bar.date <= finalDate)])),
  marketContext: readFileSync(path.join(cwd, ".autoresearch/trade-long/market-context.json"), "utf8"),
  marketSeries,
  forecasts: features?.forecasts ?? null,
}));

const identity = { strategySha256, configSha256, finalTest, executionPolicySha256, inputSha256, purgedDates, holdoutEvidence };
const attemptOrRecorded = withCampaignLock(cwd, () => {
  // Check again under the same lock used by promotion: selection cannot change
  // between our preflight and consumption.
  const currentSeal = verifySealForArtifact(cwd, artifactFile);
  if (currentSeal.sealedAt !== seal.sealedAt) throw new Error("selection changed during release; retry preflight");
  const entries = readJsonLines<ExposureEntry>(exposuresPath);
  if (entries.length) {
    if (!retry) throw new Error("holdout already consumed; use --retry to report recorded evidence without re-execution");
    const existing = entries.at(-1)!;
    if (canonical({ strategySha256: existing.strategySha256, configSha256: existing.configSha256,
      finalTest: existing.finalTest, executionPolicySha256: existing.executionPolicySha256,
      inputSha256: existing.inputSha256, purgedDates: existing.purgedDates,
      holdoutEvidence: existing.holdoutEvidence }) !== canonical(identity)) {
      throw new Error("recorded holdout evidence is incompatible with the current inputs or execution policy; it cannot be reused or re-executed");
    }
    return { entry: existing, reused: true };
  }
  const entry: ExposureEntry = { id: randomUUID(), timestamp: new Date().toISOString(), status: "attempted",
    ...identity, championScore: best.score, championArtifact: artifactFile,
    sealedAt: seal.sealedAt, scoredStart, requestedEnd, engineVersion: SCHEMA_VERSION };
  appendJsonLine(exposuresPath, entry);
  return { entry, reused: false };
});

let entry = attemptOrRecorded.entry;
if (attemptOrRecorded.reused) {
  if (entry.status !== "succeeded" || !entry.result) {
    throw new Error(entry.status === "failed" ? `recorded holdout failure: ${entry.error}` :
      "recorded holdout attempt did not complete (interrupted or still running); it will not be re-executed");
  }
  console.log(`release: journaled result reused for ${strategySha256.slice(0, 12)} on ${finalTest.from}..${finalTest.to}`);
} else {
  try {
    const strategyPath = ".autoresearch/trade-long/release-strategy.ts";
    mkdirSync(path.dirname(path.join(cwd, strategyPath)), { recursive: true });
    writeFileSync(path.join(cwd, strategyPath), bundle.strategy);
    const result = await runWindow(allCandles, scoredRange, config.executionCosts, backtestFeatures,
      { strategyPath: windowedStrategyPathFor(strategyPath) });
    const score = result.score;
    entry = { ...entry, timestamp: new Date().toISOString(), status: "succeeded", result: {
      return: score.returnFraction, annualizedReturn: score.annualizedReturn, alpha: score.alpha,
      maxDrawdownPct: score.maxDrawdownPct, trades: score.totalTrades, winRate: score.winRate,
      exposure: result.backtest.raw.exposure,
    } };
  } catch (error) {
    entry = { ...entry, timestamp: new Date().toISOString(), status: "failed", error: (error as Error).message };
    withCampaignLock(cwd, () => appendJsonLine(exposuresPath, entry));
    throw error;
  }
  withCampaignLock(cwd, () => appendJsonLine(exposuresPath, entry));
}

const result = entry.result!;
console.log("--- Final Test (sealed) ---");
console.log(`period:            ${entry.finalTest.from} → ${entry.finalTest.to}`);
console.log(`scoredStart:       ${entry.scoredStart} (${entry.purgedDates.length} sessions purged)`);
console.log(`holdoutEvidence:   ${entry.holdoutEvidence}`);
console.log(`champion:          ${strategySha256.slice(0, 12)} (score ${best.score})`);
console.log(`return:            ${(result.return * 100).toFixed(2)}%`);
console.log(`annualizedReturn: ${result.annualizedReturn === null ? "n/a" : `${(result.annualizedReturn * 100).toFixed(2)}%`}`);
console.log(`alpha:             ${result.alpha === null ? "n/a" : `${(result.alpha * 100).toFixed(2)}%`}`);
console.log(`maxDrawdown:      ${result.maxDrawdownPct.toFixed(2)}%`);
console.log(`trades:            ${result.trades} (win rate ${result.winRate.toFixed(1)}%)`);
console.log("Final-test performance never changes the selected winner or promotion score.");
console.log("Qualification and positive returns do not establish investability.");
console.log(`journal: ${EXPOSURES_FILE}`);
