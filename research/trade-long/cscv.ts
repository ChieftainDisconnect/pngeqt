// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// Bailey et al. CSCV / PBO — faithful port of ShareAnalysis's
// `src/shareanalysis/analysis/backtest_validation.py:13-176` (paper section 3,
// Algorithm 2.3 pp. 11–14). No randomized splits, no Date.now(), no Math.random().
// The guards and exact tie/rank arithmetic are the point of the port.

export type Metric = "sharpe" | "mean_return";
export type ReturnDomain = "simple" | "log_excess";

export interface EquityPoint {
  date: string;
  capital: number;
}

export interface WalkForwardWindow {
  trainStart: string;
  trainEnd: string;
  testStart: string;
  testEnd: string;
  purgeSessions: number;
}

export interface CscvSample {
  trainBlocks: number[];
  testBlocks: number[];
  winner: string;
  weight: number;
  inSampleScore: number;
  outOfSampleScore: number;
  oosRank: number;
  relativeRank: number;
  logit: number;
}

export interface DominancePoint {
  score: number;
  selectedCdf: number;
  meanAlternativeCdf: number;
  secondOrderIntegral: number;
}

export interface StochasticDominance {
  reference: string;
  firstOrder: boolean;
  secondOrder: boolean;
  cdf: DominancePoint[];
}

export interface CscvReport {
  method: string;
  candidates: number;
  candidateIds: string[];
  distinctSeries: number;
  blocks: number;
  metric: Metric;
  returnDomain?: ReturnDomain;
  expectedSplits: number;
  status: "available" | "unavailable";
  probability: number | null;
  tiePolicy: string;
  definition: string;
  reason?: string;
  observations?: number;
  omittedOldestRows?: number;
  omittedDates?: string[] | null;
  observationsPerBlock?: number;
  splits?: number;
  medianTieProbability?: number;
  atOrBelowMedianProbability?: number;
  probabilityOfLoss?: number;
  performanceDegradation?: {
    meanInSampleScore: number;
    meanOutOfSampleScore: number;
    meanScoreChange: number;
    slope: number | null;
    intercept: number | null;
  };
  stochasticDominance?: StochasticDominance;
  samples?: CscvSample[];
  limitations?: string[];
}

export function performance(returns: number[], metric: Metric, returnDomain: ReturnDomain = "simple"): number {
  validateReturnDomain(metric, returnDomain);
  if (
    returns.length < 2 ||
    returns.some((r) => typeof r !== "number" || !Number.isFinite(r) || (returnDomain === "simple" && r <= -1))
  ) {
    throw new Error(returnDomain === "simple"
      ? "Need at least two finite simple returns greater than -1"
      : "Need at least two finite log-excess returns");
  }
  if (metric === "mean_return") return mean(returns);
  if (metric !== "sharpe") throw new Error("Metric must be sharpe or mean_return");
  // Test equality before summation can introduce a spurious variance.
  const sigma = returns.every((r) => r === returns[0]) ? 0 : stdev(returns);
  if (sigma === 0) {
    // Flat cash has zero excess return; nonzero constant returns have no
    // finite Sharpe. Do not manufacture an infinite winning score.
    if (returns.every((r) => r === 0)) return 0.0;
    throw new Error("Sharpe is undefined for nonzero constant returns");
  }
  return Math.sqrt(252) * mean(returns) / sigma;
}

export function equityReturns(
  equity: EquityPoint[],
  initialCapital: number,
): { dates: string[]; returns: number[] } {
  if (typeof initialCapital !== "number" || !Number.isFinite(initialCapital) || initialCapital <= 0) {
    throw new Error("Initial capital must be finite and positive");
  }
  const dates: string[] = [];
  const returns: number[] = [];
  let previous = initialCapital;
  for (const point of equity) {
    if (!isCanonicalDate(point.date) || (dates.length > 0 && point.date <= dates[dates.length - 1])) {
      throw new Error("Equity dates must be canonical, unique and increasing");
    }
    if (typeof point.capital !== "number" || !Number.isFinite(point.capital) || point.capital <= 0) {
      throw new Error("Equity must be finite and positive");
    }
    returns.push(point.capital / previous - 1);
    dates.push(point.date);
    previous = point.capital;
  }
  return { dates, returns };
}

export function cscv(
  series: Record<string, number[]>,
  options: { blocks: number; metric: Metric; dates?: string[]; returnDomain?: ReturnDomain },
): CscvReport {
  const { blocks, metric, dates, returnDomain = "simple" } = options;
  validateReturnDomain(metric, returnDomain);
  if (!Number.isInteger(blocks) || blocks < 4 || blocks > 16 || blocks % 2 !== 0) {
    throw new Error("CSCV blocks must be even, from 4 to 16");
  }
  if (metric !== "sharpe" && metric !== "mean_return") {
    throw new Error("Unknown frozen selection metric");
  }
  const names = Object.keys(series).sort();
  const lengths = new Set(names.map((n) => series[n].length));
  if (lengths.size > 1) throw new Error("Candidate series must have the same number of rows");
  const total = lengths.values().next().value ?? 0;
  if (dates !== undefined) {
    if (dates.length !== total || !isSortedUnique(dates)) {
      throw new Error("Dates must match the synchronous return matrix");
    }
    for (const day of dates) {
      if (!isCanonicalDate(day)) throw new Error("Noncanonical matrix date");
    }
  }
  for (const n of names) {
    for (const value of series[n]) {
      if (typeof value !== "number" || !Number.isFinite(value) || (returnDomain === "simple" && value <= -1)) {
        throw new Error("Return matrix must be finite, without missing rows");
      }
    }
  }
  const distinct = new Set(names.map((n) => JSON.stringify(series[n]))).size;
  const report: CscvReport = {
    method: "Bailey et al. Algorithm 2.3: exact CSCV",
    candidates: names.length,
    candidateIds: names,
    distinctSeries: distinct,
    blocks,
    metric,
    returnDomain,
    expectedSplits: binom(blocks, blocks / 2),
    status: "unavailable",
    probability: null,
    tiePolicy: "Equal weights for IS ties; average ascending OOS ranks",
    definition: "Probability selected IS winner is strictly below median OOS; tie mass reported separately",
  };
  if (names.length < 2 || distinct < 2) {
    report.reason = "Need at least two distinct candidate performance series";
    return report;
  }
  const remainder = total % blocks;
  const size = Math.floor(total / blocks);
  if (size < 2) {
    report.reason = "Need at least two observations per equal block";
    return report;
  }
  report.observations = total - remainder;
  report.omittedOldestRows = remainder;
  report.omittedDates = dates !== undefined ? dates.slice(0, remainder) : null;
  report.observationsPerBlock = size;
  const values: Record<string, number[]> = {};
  for (const n of names) values[n] = series[n].slice(remainder);
  const pairs: CscvSample[] = [];
  const baseline: number[] = [];
  let below = 0.0;
  let tied = 0.0;
  let loss = 0.0;
  try {
    for (const train of combinations(range(blocks), blocks / 2)) {
      const test = range(blocks).filter((i) => !train.includes(i));
      const scores = (indices: number[]): Record<string, number> => {
        const out: Record<string, number> = {};
        for (const n of names) {
          const window: number[] = [];
          for (const b of indices) for (let i = b * size; i < (b + 1) * size; i += 1) window.push(values[n][i]);
          out[n] = performance(window, metric, returnDomain);
        }
        return out;
      };
      const inside = scores(train);
      const outside = scores(test);
      const best = Math.max(...names.map((n) => inside[n]));
      const winners = names.filter((n) => isClose(inside[n], best));
      baseline.push(mean(names.map((n) => outside[n])));
      for (const winner of winners) {
        const value = outside[winner];
        const weight = 1 / winners.length;
        const equals = names.filter((n) => isClose(outside[n], value)).length;
        const less = names.filter(
          (n) => outside[n] < value && !isClose(outside[n], value),
        ).length;
        const rank = less + (equals + 1) / 2;
        const relative = rank / (names.length + 1);
        const logit = Math.log(relative / (1 - relative));
        below += weight * (rank < (names.length + 1) / 2 ? 1 : 0);
        tied += weight * (rank === (names.length + 1) / 2 ? 1 : 0);
        loss += weight * (value < 0 ? 1 : 0);
        pairs.push({
          trainBlocks: [...train],
          testBlocks: test,
          winner,
          weight,
          inSampleScore: inside[winner],
          outOfSampleScore: value,
          oosRank: rank,
          relativeRank: relative,
          logit,
        });
      }
    }
  } catch (error) {
    report.reason = error instanceof Error ? error.message : String(error);
    return report;
  }
  const splits = baseline.length;
  const mx = pairs.reduce((s, p) => s + p.weight * p.inSampleScore, 0) / splits;
  const my = pairs.reduce((s, p) => s + p.weight * p.outOfSampleScore, 0) / splits;
  const variance = pairs.reduce((s, p) => s + p.weight * (p.inSampleScore - mx) ** 2, 0);
  const covariance = pairs.reduce(
    (s, p) => s + p.weight * (p.inSampleScore - mx) * (p.outOfSampleScore - my),
    0,
  );
  const slope = variance > 0 ? covariance / variance : null;
  report.status = "available";
  report.splits = splits;
  report.probability = below / splits;
  report.medianTieProbability = tied / splits;
  report.atOrBelowMedianProbability = (below + tied) / splits;
  report.probabilityOfLoss = loss / splits;
  report.performanceDegradation = {
    meanInSampleScore: mx,
    meanOutOfSampleScore: my,
    meanScoreChange: my - mx,
    slope,
    intercept: slope !== null ? my - slope * mx : null,
  };
  report.stochasticDominance = dominance(
    pairs.map((p) => ({ value: p.outOfSampleScore, weight: p.weight })),
    baseline,
  );
  report.samples = pairs;
  report.limitations = [
    "Conditional on the trials supplied; omitted/adaptive trials can bias results",
    "CSCV splits are dependent and are not chronological forward tests",
    "Low PBO does not imply positive returns or validate execution/data",
  ];
  return report;
}

export function walkForwardWindows(
  dates: string[],
  options: { trainSessions: number; testSessions: number; purgeSessions: number },
): WalkForwardWindow[] {
  if (!isSortedUnique(dates)) throw new Error("Session dates must be unique and increasing");
  for (const value of [options.trainSessions, options.testSessions, options.purgeSessions]) {
    if (!Number.isInteger(value) || value < 1) {
      throw new Error("Training, test and purge lengths must be positive integers");
    }
  }
  const windows: WalkForwardWindow[] = [];
  let cursor = options.trainSessions + options.purgeSessions;
  while (cursor + options.testSessions <= dates.length) {
    windows.push({
      trainStart: dates[0],
      trainEnd: dates[cursor - options.purgeSessions - 1],
      testStart: dates[cursor],
      testEnd: dates[cursor + options.testSessions - 1],
      purgeSessions: options.purgeSessions,
    });
    cursor += options.testSessions + options.purgeSessions;
  }
  return windows;
}

function dominance(
  selected: Array<{ value: number; weight: number }>,
  baseline: number[],
): StochasticDominance {
  const grid = [...new Set([...selected.map((s) => s.value), ...baseline])].sort((a, b) => a - b);
  const total = selected.reduce((s, x) => s + x.weight, 0);
  const ordered = [...selected].sort((a, b) => a.value - b.value || a.weight - b.weight);
  const selectedValues = ordered.map((s) => s.value);
  const cumulative: number[] = [0];
  for (const { weight } of ordered) cumulative.push(cumulative[cumulative.length - 1] + weight);
  const sortedBaseline = [...baseline].sort((a, b) => a - b);
  const cdf: DominancePoint[] = [];
  let integral = 0;
  let lastX: number | null = null;
  let lastDifference = 0;
  for (const x of grid) {
    if (lastX !== null) integral += lastDifference * (x - lastX);
    const chosen = cumulative[bisectRight(selectedValues, x)] / total;
    const reference = bisectRight(sortedBaseline, x) / sortedBaseline.length;
    const difference = reference - chosen;
    cdf.push({ score: x, selectedCdf: chosen, meanAlternativeCdf: reference, secondOrderIntegral: integral });
    lastX = x;
    lastDifference = difference;
  }
  return {
    reference: "Mean OOS metric across all alternatives in each split",
    firstOrder:
      cdf.every((p) => p.selectedCdf <= p.meanAlternativeCdf + 1e-12) &&
      cdf.some((p) => p.selectedCdf < p.meanAlternativeCdf - 1e-12),
    secondOrder:
      cdf.every((p) => p.secondOrderIntegral >= -1e-12) &&
      cdf.some((p) => p.secondOrderIntegral > 1e-12),
    cdf,
  };
}

function mean(values: number[]): number {
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

function validateReturnDomain(metric: Metric, returnDomain: ReturnDomain): void {
  if (returnDomain !== "simple" && returnDomain !== "log_excess") {
    throw new Error("Unknown return domain");
  }
  if (returnDomain === "log_excess" && metric !== "mean_return") {
    throw new Error("Log-excess returns require the mean_return metric");
  }
}

function stdev(values: number[]): number {
  const avg = mean(values);
  return Math.sqrt(values.reduce((s, v) => s + (v - avg) ** 2, 0) / (values.length - 1));
}

function isClose(a: number, b: number): boolean {
  return Math.abs(a - b) <= Math.max(1e-12 * Math.max(Math.abs(a), Math.abs(b)), 1e-12);
}

function isCanonicalDate(day: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const parsed = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === day;
}

function isSortedUnique(dates: string[]): boolean {
  for (let i = 1; i < dates.length; i += 1) if (dates[i] <= dates[i - 1]) return false;
  return true;
}

function bisectRight(values: number[], x: number): number {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (values[mid] <= x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function range(n: number): number[] {
  return Array.from({ length: n }, (_, i) => i);
}

function binom(n: number, k: number): number {
  let result = 1;
  for (let i = 0; i < k; i += 1) result = (result * (n - i)) / (i + 1);
  return Math.round(result);
}

function combinations(source: number[], choose: number): number[][] {
  const result: number[][] = [];
  const visit = (start: number, selected: number[]): void => {
    if (selected.length === choose) {
      result.push(selected);
      return;
    }
    for (let index = start; index <= source.length - (choose - selected.length); index += 1) {
      visit(index + 1, [...selected, source[index]]);
    }
  };
  visit(0, []);
  return result;
}
