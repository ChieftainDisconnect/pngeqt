// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { digest } from "../../src/evidence.js";
import { evaluationDataSha256, registerTrial, sealSelection, selectionForArtifact, type TrialPeriods } from "../../research/trade-long/campaign.js";
import { loadEvaluationConfig } from "../../research/trade-long/walkforward.js";
import { SCHEMA_VERSION } from "../../research/engine/index.mjs";

export const DEFAULT_PERIODS: TrialPeriods = {
  historyEnd: "2024-12-31",
  selection: { start: "2023-01-01", end: "2024-12-31" },
  finalTest: { start: "2025-01-01", end: "2025-12-31" },
};

// A measured-looking survivor shared by state/release tests. Execution tests
// still use the actual archived strategy and synthetic SQLite price data.
export function scoredChampion(root: string, options: {
  periods?: TrialPeriods; file?: string; score?: number; promotable?: boolean; dbPath?: string;
} = {}) {
  const file = options.file ?? ".autoresearch/champion.json";
  const periods = options.periods ?? DEFAULT_PERIODS;
  const provenance = {
    strategySha256: digest(readFileSync(path.join(root, "research/trade-long/strategy.ts"))),
    configSha256: digest(readFileSync(path.join(root, "autoresearch.config.json"))),
    ...(options.dbPath ? { dataSha256: evaluationDataSha256(loadEvaluationConfig(path.join(root, "autoresearch.config.json"))) } : {}),
  };
  const trialRegistration = registerTrial(root, { ...provenance,
    engineVersion: SCHEMA_VERSION, periods,
  });
  const artifact = {
    provenance, trialRegistration, engineVersion: SCHEMA_VERSION,
    summary: { promotable: options.promotable ?? true, selectionBlockScore: options.score ?? 0.1 },
    diagnostics: { evaluation: { historyEnd: periods.historyEnd, periods },
      segments: Array.from({ length: 4 }, (_, i) => ({ name: `segment-${i}` })) },
    trades: Array.from({ length: 40 }, (_, i) => ({ segment: `segment-${i % 4}`, symbol: i % 2 ? "AAA" : "BBB", profit: 1 })),
  };
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), JSON.stringify(artifact));
  return { artifact, file };
}

export function sealChampion(root: string, file = ".autoresearch/champion.json") {
  return sealSelection(root, selectionForArtifact(root, file));
}
