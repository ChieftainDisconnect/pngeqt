// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseCsv } from '../../scripts/market-db.js';
import { canonical, digest } from '../../src/evidence.js';
import { validateData, isDay, invalidBar } from './data.js';
import type { Bar, CampaignConfig, Dataset } from './types.js';

type Kind = NonNullable<Dataset['evidence']>[number]['kind'];
export interface InputFile {
  file: string; source: string; retrievedAt: string;
  /** Completeness is a supplier/user attestation, never inferred from row count. */
  complete?: boolean; from?: string; to?: string; symbols?: string[];
}
export interface InputManifest {
  schema: 'validation-inputs.v1';
  config?: Partial<CampaignConfig>;
  /** Local databases fill missing dates or replace malformed rows only. */
  priceDatabases?: Array<{ file: string; source: string; retrievedAt: string }>;
  /** CSV prices explicitly replace matching rows and must use unadjusted OHLC. */
  prices?: InputFile[];
  actions?: InputFile; membership?: InputFile; sessions?: InputFile; cash?: InputFile;
  forecasts?: InputFile;
}
export interface ImportReport {
  changes: Array<{ symbol: string; date: string; source: string; before: Bar | null; after: Bar }>;
  rejected: Array<{ source: string; row: { symbol: string; date: string }; reason: string; resolved?: boolean }>;
  coverage: Array<{ symbol: string; rows: number; first?: string; last?: string; invalid: number; missingMemberSessions: number }>;
  limitations: string[];
  ready: boolean;
  forecastInputHash: string;
}
export const requiredSymbols = (c: CampaignConfig) => [...new Set([...c.stocks, ...c.etfs, 'VAS.AX'])];

export function readPriceDatabase(file: string, wanted: string[]): Record<string, Bar[]> {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const q = db.prepare('SELECT date, open, high, low, close, adj_close, volume FROM prices WHERE symbol=? ORDER BY date');
    return Object.fromEntries(wanted.map(s => [s, q.all(s).map((r: any) => ({ date: r.date, open: r.open, high: r.high, low: r.low, close: r.close, volume: r.volume, totalReturn: r.adj_close, split: 1, distribution: 0 }))]));
  } finally { db.close(); }
}
function metadata(input: InputFile, kind: Kind, sha256: string): NonNullable<Dataset['evidence']>[number] {
  if (!input.source?.trim() || !Number.isFinite(Date.parse(input.retrievedAt))) throw new Error(`${kind}: source and retrieval timestamp required`);
  if (input.complete && (!isDay(input.from ?? '') || !isDay(input.to ?? '') || input.from! > input.to!)) throw new Error(`${kind}: completeness needs explicit from/to dates`);
  if (input.complete && (kind === 'actions' || kind === 'membership') && !input.symbols?.length) throw new Error(`${kind}: completeness needs covered symbols`);
  return { kind, source: input.source, retrievedAt: input.retrievedAt, sha256, complete: input.complete, from: input.from, to: input.to, symbols: input.symbols };
}
function csv(contents: string, required: string[]): Record<string, string>[] {
  const rows = parseCsv(contents), header = rows.shift() ?? [];
  if (new Set(header).size !== header.length || required.some(k => !header.includes(k))) throw new Error(`CSV needs unique columns: ${required.join(',')}`);
  return rows.map((r, i) => {
    if (r.length !== header.length) throw new Error(`CSV row ${i + 2}: wrong column count`);
    return Object.fromEntries(header.map((k, j) => [k, r[j].trim()]));
  });
}
const number = (row: Record<string, string>, key: string) => row[key]?.trim() ? Number(row[key]) : NaN;
function unique(rows: Record<string, string>[], keys: string[]): void {
  const seen = new Set<string>();
  for (const r of rows) { const k = keys.map(key => r[key]).join('\0'); if (seen.has(k)) throw new Error(`Duplicate CSV record: ${keys.map(key => r[key]).join(' ')}`); seen.add(k); }
}

/** Builds a fresh snapshot; never mutates a database, old draft or caller data. */
export async function importInputs(original: Dataset, config: CampaignConfig, manifest: InputManifest, base: string) {
  if (manifest.schema !== 'validation-inputs.v1') throw new Error('Unsupported validation input manifest');
  const data: Dataset = structuredClone(original);
  data.evidence ??= [];
  const snapshots: Record<string, string> = {};
  const report: ImportReport = { changes: [], rejected: [], coverage: [], limitations: [], ready: false, forecastInputHash: '' };
  const wanted = requiredSymbols(config);
  const maps = Object.fromEntries(wanted.map(s => [s, new Map((data.symbols[s] ?? []).map(b => [b.date, b]))]));
  const acceptPrice = (symbol: string, b: Bar, source: string, override: boolean) => {
    if (!maps[symbol]) throw new Error(`Price symbol outside configured universe: ${symbol}`);
    const before = maps[symbol].get(b.date);
    if (invalidBar(b)) { report.rejected.push({ source, row: { symbol, ...b }, reason: 'Invalid OHLC/action/return data' }); return; }
    if (before && !override && !invalidBar(before)) return;
    if (before && canonical(before) === canonical(b)) return;
    report.changes.push({ symbol, date: b.date, source, before: before ?? null, after: b });
    maps[symbol].set(b.date, b);
  };
  for (const input of manifest.priceDatabases ?? []) {
    const rows = readPriceDatabase(path.resolve(base, input.file), wanted);
    const contents = canonical(rows), sha = digest(contents);
    data.evidence.push(metadata(input, 'prices', sha)); snapshots[sha] = contents;
    for (const [s, bs] of Object.entries(rows)) for (const b of bs) acceptPrice(s, b, input.source, false);
  }
  const read = async (input: InputFile, kind: Kind, columns: string[]) => {
    const contents = await readFile(path.resolve(base, input.file), 'utf8'), sha = digest(contents);
    data.evidence!.push(metadata(input, kind, sha)); snapshots[sha] = contents;
    return csv(contents, columns);
  };
  for (const input of manifest.prices ?? []) {
    const rows = await read(input, 'prices', ['symbol', 'date', 'open', 'high', 'low', 'close', 'volume', 'totalReturn']);
    unique(rows, ['symbol', 'date']);
    for (const r of rows) {
      if (r.terminal && !['true', 'false'].includes(r.terminal)) throw new Error('terminal must be true or false');
      acceptPrice(r.symbol, { date: r.date, open: number(r, 'open'), high: number(r, 'high'), low: number(r, 'low'), close: number(r, 'close'), volume: number(r, 'volume'), totalReturn: number(r, 'totalReturn'), split: 1, distribution: 0, ...(r.terminal === 'true' ? { terminal: true } : {}) }, input.source, true);
    }
  }
  data.symbols = Object.fromEntries(Object.entries(maps).map(([s, bs]) => [s, [...bs.values()].sort((a, b) => a.date.localeCompare(b.date))]));
  for (const rejected of report.rejected) {
    const final = maps[rejected.row.symbol]?.get(rejected.row.date);
    rejected.resolved = !!final && !invalidBar(final);
  }
  const unresolved = new Set(report.rejected.filter(r => !r.resolved).map(r => `${r.row.symbol}/${r.row.date}`)).size;
  data.preparationIssues = unresolved ? [`${unresolved} price dates have rejected records without a valid replacement; see report.json and correct the source.`] : [];
  if (manifest.actions) {
    const rows = await read(manifest.actions, 'actions', ['symbol', 'date', 'split', 'distribution', 'distributionPayDate']);
    unique(rows, ['symbol', 'date']);
    for (const r of rows) {
      const b = maps[r.symbol]?.get(r.date);
      if (!b) throw new Error(`Action has no price: ${r.symbol} ${r.date}`);
      b.split = number(r, 'split'); b.distribution = number(r, 'distribution');
      if (r.distributionPayDate) b.distributionPayDate = r.distributionPayDate;
      if (invalidBar(b) || (b.distribution > 0 && (!isDay(b.distributionPayDate ?? '') || b.distributionPayDate! < b.date))) throw new Error(`Invalid action: ${r.symbol} ${r.date}`);
    }
    data.actionsComplete = manifest.actions.complete === true;
  }
  if (manifest.membership) {
    const rows = await read(manifest.membership, 'membership', ['symbol', 'from', 'to']);
    unique(rows, ['symbol', 'from']); data.membership = {};
    for (const r of rows) {
      if (!wanted.includes(r.symbol)) throw new Error(`Membership symbol ${r.symbol} is absent from the configured universe; include historical departures in config.stocks`);
      if (!isDay(r.from) || !isDay(r.to) || r.from > r.to) throw new Error(`Invalid membership: ${r.symbol}`);
      (data.membership[r.symbol] ??= []).push({ from: r.from, to: r.to });
    }
    for (const ms of Object.values(data.membership)) ms.sort((a, b) => a.from.localeCompare(b.from));
    data.membershipComplete = manifest.membership.complete === true;
  }
  if (manifest.sessions) {
    const rows = await read(manifest.sessions, 'sessions', ['date']); unique(rows, ['date']);
    if (rows.some(r => !isDay(r.date))) throw new Error('Invalid exchange session date');
    data.sessions = rows.map(r => r.date).sort();
  } else data.sessions = [...new Set(Object.values(data.symbols).flatMap(bs => bs.map(b => b.date)))].sort();
  if (manifest.cash) {
    const rows = await read(manifest.cash, 'cash', ['date', 'return']); unique(rows, ['date']); data.cashReturns = {};
    for (const r of rows) {
      const value = number(r, 'return');
      if (!isDay(r.date) || !Number.isFinite(value) || value <= -1) throw new Error(`Invalid cash return: ${r.date}`);
      data.cashReturns[r.date] = value;
    }
  }
  // Existing forecasts were made using the old price snapshot. Conservatively
  // discard them after any historical change at/before a forecast origin.
  report.forecastInputHash = digest(canonical(Object.fromEntries(config.stocks.map(s => [s, data.symbols[s]]))));
  if (manifest.forecasts) {
    const contents = await readFile(path.resolve(base, manifest.forecasts.file), 'utf8');
    const supplied = JSON.parse(contents), sha = digest(contents);
    if (supplied.schema !== 'validation-forecasts.v1' || supplied.model?.inputFingerprint !== report.forecastInputHash || !supplied.forecasts) throw new Error('Forecasts must match the corrected stock snapshot fingerprint');
    data.evidence.push(metadata(manifest.forecasts, 'forecasts', sha)); snapshots[sha] = contents;
    data.forecasts = supplied.forecasts; data.model = supplied.model;
  } else if (data.forecasts && config.stocks.some(s => {
    const lastOrigin = Object.keys(data.forecasts?.[s] ?? {}).sort().at(-1);
    return lastOrigin && canonical((original.symbols[s] ?? []).filter(b => b.date <= lastOrigin)) !== canonical((data.symbols[s] ?? []).filter(b => b.date <= lastOrigin));
  })) {
    delete data.forecasts; delete data.model;
    data.preparationIssues.push('Historical price inputs changed; regenerate pinned TimesFM forecasts before comparing TimesFM.');
  }
  report.limitations = validateData(data, config);
  report.ready = report.limitations.length === 0;
  for (const s of wanted) {
    const bs = data.symbols[s] ?? [], available = new Set(bs.map(b => b.date));
    report.coverage.push({ symbol: s, rows: bs.length, first: bs[0]?.date, last: bs.at(-1)?.date, invalid: bs.filter(invalidBar).length,
      missingMemberSessions: data.sessions.filter(d => data.membership[s]?.some(m => d >= m.from && d <= m.to) && !available.has(d)).length });
  }
  return { data, report, snapshots };
}
