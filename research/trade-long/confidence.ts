// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// Confidence calibration, aligned with the genetic-trader calibration
// protocol: Beta(1,1) posterior over the selection trades of a candidate,
// bucketed by the supporting fraction of comparable model strategies.
//
// Confidence is never self-reported by a strategy and never affects scoring,
// ranking or execution. It is calibrated from evidence at evaluation time and
// attaches only to export artifacts as metadata (0-100 or null).

export interface ConfidenceObservation {
  /** Fraction of model strategies that also propose entry at the setup bar. */
  support: number;
  success: boolean;
}

export interface ConfidenceBucket {
  support: number;
  /** Beta(1,1) posterior win probability, 0-100. */
  confidence: number;
  samples: number;
}

export interface ConfidenceProfile {
  buckets: ConfidenceBucket[];
  /** Overall posterior when no bucket matches; null with no evidence. */
  fallback: number | null;
  evidenceTrades: number;
  /** Model strategy identifiers that produced the support fractions. */
  models: string[];
}

function bucket(support: number): number {
  return Math.round(Math.max(0, Math.min(1, support)) * 1000) / 1000;
}

function posterior(wins: number, samples: number): number {
  // Uniform Beta(1, 1) prior prevents tiny samples producing false certainty.
  return Math.round(((wins + 1) / (samples + 2)) * 100);
}

export function calibrateConfidence(
  observations: ConfidenceObservation[],
  models: string[] = [],
): ConfidenceProfile {
  const groups = new Map<number, { wins: number; samples: number }>();
  let wins = 0;
  for (const observation of observations) {
    const key = bucket(observation.support);
    const group = groups.get(key) ?? { wins: 0, samples: 0 };
    group.samples++;
    if (observation.success) {
      group.wins++;
      wins++;
    }
    groups.set(key, group);
  }
  return {
    buckets: [...groups.entries()]
      .sort(([a], [b]) => a - b)
      .map(([support, group]) => ({
        support,
        confidence: posterior(group.wins, group.samples),
        samples: group.samples,
      })),
    fallback: observations.length ? posterior(wins, observations.length) : null,
    evidenceTrades: observations.length,
    models,
  };
}

export function confidenceForSupport(
  profile: ConfidenceProfile,
  support: number,
): number | null {
  const key = bucket(support);
  return (
    profile.buckets.find((candidate) => candidate.support === key)
      ?.confidence ?? profile.fallback
  );
}
