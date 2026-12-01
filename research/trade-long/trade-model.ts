// Pure proposal/execution math shared by the strategy contract checks and
// diagnostics. Long-only; a null target means no profit target.

export interface EntryRange {
  min: number;
  max: number;
}

export interface ProposalLike {
  side: "long";
  entry: EntryRange;
  stopLoss: number;
  target: number | null;
  maxHoldDays: number;
  setup: string;
  regime: string;
}

export interface CandleLike {
  open: number;
  high: number;
  low: number;
  close: number;
}

export function worstCaseEntry(proposal: ProposalLike): number {
  return proposal.entry.max;
}

export function proposalRewardRisk(proposal: ProposalLike): number {
  const entry = worstCaseEntry(proposal);
  const risk = entry - proposal.stopLoss;
  if (risk <= 0) return -Infinity;
  // No profit target means uncapped upside, so there is no finite
  // reward/risk to test against the minimum.
  if (proposal.target === null) return Infinity;
  return (proposal.target - entry) / risk;
}

export function resolveEntryFill(entry: EntryRange, candle: CandleLike): number | null {
  if (candle.high < entry.min || candle.low > entry.max) return null;
  return Math.max(entry.min, Math.min(entry.max, candle.open));
}

export function resolveRawExit(
  stopLoss: number,
  target: number | null,
  candle: CandleLike,
): { price: number; reason: "stop" | "target" } | null {
  if (candle.low <= stopLoss) return { price: Math.min(stopLoss, candle.open), reason: "stop" };
  if (target !== null && candle.high >= target) return { price: target, reason: "target" };
  return null;
}

export function calculateRMultiple(
  entry: number,
  stopLoss: number,
  exitPrice: number,
): number {
  const risk = entry - stopLoss;
  if (risk <= 0) return -Infinity;
  return (exitPrice - entry) / risk;
}

export function shouldTimeExit(daysOpen: number, maxHoldDays: number): boolean {
  return daysOpen >= maxHoldDays;
}
