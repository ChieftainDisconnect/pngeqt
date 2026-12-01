export const VERSION = 'research-validation.v1';
export type Family = 'asx-support' | 'etf-trend' | 'etf-momentum' | 'timesfm';
export interface Bar {
  date: string; open: number; high: number; low: number; close: number; volume: number;
  /** Total-return index, exclusively for return signals, never an executable price. */
  totalReturn: number;
  /** Split multiplier and cash distribution per post-split share on ex-date. */
  split: number; distribution: number; distributionPayDate?: string; terminal?: boolean;
}
export interface Dataset {
  schema: 'validation-data.v1'; source: string; retrievedAt: string;
  actionsComplete: boolean; membershipComplete: boolean;
  sessions: string[];
  symbols: Record<string, Bar[]>;
  membership: Record<string, Array<{ from: string; to: string }>>;
  /** Daily investable cash return by session, supplied rather than assumed. */
  cashReturns: Record<string, number>;
  /** Content hashes refer to source snapshots retained by preparation. */
  evidence?: Array<{ kind: 'prices' | 'actions' | 'membership' | 'sessions' | 'cash' | 'forecasts'; source: string; retrievedAt: string; sha256: string; complete?: boolean; from?: string; to?: string; symbols?: string[] }>;
  preparationIssues?: string[];
  forecasts?: Record<string, Record<string, { asOf: string; horizonDays: 10; predictedReturnPct: number }>>;
  model?: { name: string; revision: string; context: number; stride: number; inference?: Record<string,unknown>; inputFingerprint?: string; license: string; productionPermitted: boolean };
}
export interface CampaignConfig {
  schema: typeof VERSION; name: string; etfs: string[]; stocks: string[];
  benchmark: 'equal-weight' | 'vas'; assessmentYears: number[];
  initialCapital: number; brokerage: number; slippageBps: number; minTradedValue: number;
  riskFraction: number; maxPositions: number; maxDrawdown: number;
  targetVolatility: number; volatilityLookback: number;
  independentSearches: number; variantsPerSearch: number; bootstrapSamples: number; blockLength: number;
  minimumAdvantage: number; reviewMonths: number[]; maximumFinalists: number;
  hypotheses: Record<Exclude<Family,'timesfm'>, string>;
  robustness: string[];
  agent?: { kind: 'pi'; model: string; timeoutMs: number } | { kind: 'isolated'; command: string[]; files: Record<string,string>; timeoutMs: number };
}
export const defaults: CampaignConfig = {
  schema: VERSION, name: 'asx-and-etfs', etfs: ['VAS.AX','VGS.AX','VAF.AX'], stocks: [],
  benchmark: 'equal-weight', assessmentYears: [], initialCapital: 10000,
  brokerage: 3, slippageBps: 5, minTradedValue: 2_000_000, riskFraction: .01,
  maxPositions: 2, maxDrawdown: .30, targetVolatility: .10, volatilityLookback: 252,
  independentSearches: 2, variantsPerSearch: 8, bootstrapSamples: 10000, blockLength: 20,
  minimumAdvantage: .01, reviewMonths: [12,24,36], maximumFinalists: 4,
  hypotheses: {
    'asx-support': 'Saved rising-support baseline, then bounded structural variants.',
    'etf-trend': 'Monthly 1/N allocation above ten-month total-return average; balance cash.',
    'etf-momentum': 'Monthly top two twelve-month total returns above cash; max half each.'
  },
  robustness: ['double-cost','parameter-neighbors','remove-best-stock','remove-best-year','regime']
};
export interface Candidate {
  family: Family; search: number; cutoff: number; variant: number;
  /** Standalone TypeScript proposeTrade or targetWeights source; no imports. */
  source?: string; parameters?: Record<string, number>;
  /** Declare neighboring implementations before assessment; these never enter selection. */
  auditNeighbors?: Array<{ label: string; source: string }>;
  /** Optional documented comparator ablation: baseline source is otherwise unchanged. */
  forecastMode?: 'configured' | 'absent';
  reason: string; origin: 'baseline' | 'agent' | 'manual' | 'parameter';
}
export interface Campaign {
  config: CampaignConfig; dataHash: string; softwareHash: string; createdAt: string;
  limitations: string[]; stage: 'retrospective';
}
export interface ReturnPoint { date: string; value: number }
