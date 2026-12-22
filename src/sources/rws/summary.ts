/**
 * rws_water_series summary mode: min/max with their times, mean, p10/p50/p90 and threshold exceedances over a period
 * of up to 366 days, computed from the raw values (never from bucket means). The period comes in quarter chunks (see
 * water.ts), each added to the running state (plus one number per value for the percentiles: 52 704 for a year of
 * 10-minute values).
 *
 * The DD-API's period is inclusive at both ends, so two adjacent pieces both return the point at their shared
 * boundary: every piece keeps only `from <= t < to`, which makes the whole period half-open and counts each value once.
 *
 * Each value counts for the series' own step: the most common interval between its timestamps (10 minutes for
 * nearly everything, one day for an Etmaalgemiddelde series). Missing values (999 999 999) and absent timestamps are
 * counted in `ontbrekend`, never filled.
 */
import { amsterdamFormatter, amsterdamIso } from "../../lib/dates.ts";
import { round } from "../../lib/numbers.ts";
import { addDirection, meanDirection, type Vector } from "./series.ts";
import { type CompactEntry, type Distinguishing, distinguishing, entryKey, tellApart, timesOf } from "./compact.ts";

const MIN_MS = 60_000;
export const MAX_SUMMARY_DAYS = 366;

export interface Thresholds {
  boven?: number;
  onder?: number;
}

export interface Exceedance {
  drempel: number;
  aantalMetingen: number;
  uren: number;
  dagenMetOverschrijding: number;
  eerste: string | null;
  laatste: string | null;
}

/** For a direction only gem and the counts: the others have no meaning on a circle. */
export interface Samenvatting {
  min?: number | null;
  minTijd?: string | null;
  max?: number | null;
  maxTijd?: string | null;
  gem: number | null;
  p10?: number | null;
  p50?: number | null;
  p90?: number | null;
  n: number;
  ontbrekend: number;
  twijfelachtig: number;
  nietNormaal: number;
}

export interface SummaryRow {
  procestype: string;
  hoedanigheid: string | null;
  methode?: string;
  bewerking?: string;
  parameter?: string;
  eenheid?: string;
  meetapparaat?: string;
  stapMinuten: number | null;
  eersteTijd: string | null;
  laatsteTijd: string | null;
  samenvatting: Samenvatting;
  boven?: Exceedance;
  onder?: Exceedance;
}

interface ExceedAcc {
  drempel: number;
  above: boolean;
  n: number;
  ms: number;
  days: Set<string>;
  /** Local-time formatter of the pass (own offset memo). */
  iso: (ms: number) => string;
  first?: number;
  last?: number;
}

/** What a measurement is worth: a value (normal or with another quality code), doubtful, or missing. */
const Kind = { Normal: 0, NotNormal: 1, Doubtful: 2, Missing: 3 } as const;
type Kind = (typeof Kind)[keyof typeof Kind];

/** The raw (time, value, kind) triples of one series, in arrival order: growable typed arrays, 17 bytes a value. */
interface SeriesAcc {
  label: Pick<SummaryRow, "procestype" | "hoedanigheid" | "methode" | "bewerking">;
  /** Shown only when another row has the same label. */
  extra: Distinguishing;
  ms: Float64Array;
  v: Float64Array;
  kind: Uint8Array;
  len: number;
}

export interface SummaryState {
  thresholds: Thresholds;
  series: Map<string, SeriesAcc>;
  /** The values are directions in degrees. */
  direction: boolean;
}

/** Linear interpolation between the closest ranks (the R-7 / Excel PERCENTILE.INC definition) on sorted values. */
export function percentile(sorted: Float64Array, p: number): number {
  const h = (sorted.length - 1) * p;
  const lo = Math.floor(h);
  const a = sorted[lo] ?? Number.NaN;
  const b = sorted[Math.min(lo + 1, sorted.length - 1)] ?? a;
  return a + (h - lo) * (b - a);
}

export function newSummary(thresholds: Thresholds, direction = false): SummaryState {
  return { thresholds, series: new Map(), direction };
}

function newSeries(e: CompactEntry): SeriesAcc {
  const label: SeriesAcc["label"] = { procestype: e.procestype, hoedanigheid: e.hoedanigheid };
  if (e.methode) label.methode = e.methode;
  if (e.bewerking) label.bewerking = e.bewerking;
  return { label, extra: distinguishing(e), ms: new Float64Array(1024), v: new Float64Array(1024), kind: new Uint8Array(1024), len: 0 };
}

function grow(s: SeriesAcc): void {
  const size = s.ms.length * 2;
  const ms = new Float64Array(size);
  const v = new Float64Array(size);
  const kind = new Uint8Array(size);
  ms.set(s.ms);
  v.set(s.v);
  kind.set(s.kind);
  Object.assign(s, { ms, v, kind });
}

/**
 * Kwaliteitswaardecode (Aquo): 00 normal; 50 doubtful and 99 missing are left out of every statistic (a doubtful
 * spike must not become the year's maximum). Other codes (Lobith Q carries 25 every few days) are kept but counted.
 */
function kindOf(v: number | null | undefined, code: string | undefined): { kind: Kind; v: number } {
  if (v === null || v === undefined || code === "99") return { kind: Kind.Missing, v: Number.NaN };
  if (code === "50") return { kind: Kind.Doubtful, v };
  return { kind: code === undefined || code === "00" ? Kind.Normal : Kind.NotNormal, v };
}

function addSeries(s: SeriesAcc, e: CompactEntry, from: number, to: number): void {
  const codes = new Map(e.q);
  const times = timesOf(e);
  for (let i = 0; i < times.length; i++) {
    const ms = times[i] ?? 0;
    if (ms < from || ms >= to) continue;
    if (s.len === s.ms.length) grow(s);
    const k = kindOf(e.v[i], codes.get(i));
    s.ms[s.len] = ms;
    s.v[s.len] = k.v;
    s.kind[s.len] = k.kind;
    s.len++;
  }
}

/**
 * Collect one piece's series into the state; the piece itself can then be dropped. Nothing is computed yet: the
 * DD-API can split one series over several overlapping entries, and an entry need not be in time order (Lobith Q,
 * end of 2024), so everything waits for the sorted, de-duplicated series in `finishSummary`.
 */
export function addChunk(state: SummaryState, list: readonly CompactEntry[], from: number, to: number): void {
  for (const e of list) {
    const key = entryKey(e);
    let s = state.series.get(key);
    if (!s) state.series.set(key, (s = newSeries(e)));
    addSeries(s, e, from, to);
  }
}

interface Sorted {
  ms: Float64Array;
  v: Float64Array;
  kind: Uint8Array;
}

/** Sorted by time, one measurement per timestamp: of duplicates the best kind (a value over a missing one) stays. */
function sortedUnique(s: SeriesAcc): Sorted {
  const order = Array.from({ length: s.len }, (_, i) => i).sort((a, b) => (s.ms[a] ?? 0) - (s.ms[b] ?? 0) || (s.kind[a] ?? 0) - (s.kind[b] ?? 0));
  const out: Sorted = { ms: new Float64Array(s.len), v: new Float64Array(s.len), kind: new Uint8Array(s.len) };
  let n = 0;
  for (const i of order) {
    const ms = s.ms[i] ?? 0;
    if (n > 0 && out.ms[n - 1] === ms) continue;
    out.ms[n] = ms;
    out.v[n] = s.v[i] ?? Number.NaN;
    out.kind[n] = s.kind[i] ?? Kind.Missing;
    n++;
  }
  return { ms: out.ms.subarray(0, n), v: out.v.subarray(0, n), kind: out.kind.subarray(0, n) };
}

/** The most common interval; on a tie the shorter one. */
function stepOf(ms: Float64Array): number | undefined {
  const counts = new Map<number, number>();
  for (let i = 1; i < ms.length; i++) {
    const d = (ms[i] ?? 0) - (ms[i - 1] ?? 0);
    counts.set(d, (counts.get(d) ?? 0) + 1);
  }
  let best: [number, number] | undefined;
  for (const [step, n] of counts) if (!best || n > best[1] || (n === best[1] && step < best[0])) best = [step, n];
  return best?.[0];
}

function iso(ms: number | undefined): string | null {
  return ms === undefined ? null : amsterdamIso(ms);
}

function newExceed(drempel: number | undefined, above: boolean, fmt: (ms: number) => string): ExceedAcc[] {
  return drempel === undefined ? [] : [{ drempel, above, n: 0, ms: 0, days: new Set(), iso: fmt }];
}

function addExceed(e: ExceedAcc, ms: number, v: number, weight: number): void {
  if (e.above ? v <= e.drempel : v >= e.drempel) return;
  e.n++;
  e.ms += weight;
  e.days.add(e.iso(ms).slice(0, 10));
  e.first ??= ms;
  e.last = ms;
}

function exceedance(e: ExceedAcc): Exceedance {
  return { drempel: e.drempel, aantalMetingen: e.n, uren: round(e.ms / 3_600_000, 2), dagenMetOverschrijding: e.days.size, eerste: iso(e.first), laatste: iso(e.last) };
}

/** Running statistics over the sorted values. */
interface Pass {
  values: number[];
  wSum: number;
  /** Sum of the values as unit vectors, weighted like wSum; read for a direction only. */
  vector: Vector;
  w: number;
  min: number;
  minMs: number;
  max: number;
  maxMs: number;
  doubtful: number;
  notNormal: number;
  exceed: ExceedAcc[];
}

function newPass(t: Thresholds): Pass {
  const fmt = amsterdamFormatter();
  return { values: [], wSum: 0, vector: { x: 0, y: 0 }, w: 0, min: Infinity, minMs: 0, max: -Infinity, maxMs: 0, doubtful: 0, notNormal: 0, exceed: [...newExceed(t.boven, true, fmt), ...newExceed(t.onder, false, fmt)] };
}

function addValue(p: Pass, ms: number, v: number, weight: number): void {
  p.values.push(v);
  p.wSum += v * weight;
  addDirection(p.vector, v, weight);
  p.w += weight;
  // strict comparisons in time order: on a tie the earliest time stays
  if (v < p.min) [p.min, p.minMs] = [v, ms];
  if (v > p.max) [p.max, p.maxMs] = [v, ms];
  for (const e of p.exceed) addExceed(e, ms, v, weight);
}

/**
 * One ordered pass. Each value counts until the next timestamp, at most one step (the last one at most until `b`),
 * so a stretch at another interval is weighted right and a gap is never bridged.
 */
function runPass(x: Sorted, step: number, b: number, t: Thresholds): Pass {
  const p = newPass(t);
  for (let i = 0; i < x.ms.length; i++) {
    const kind = x.kind[i];
    if (kind === Kind.Missing) continue;
    if (kind === Kind.Doubtful) {
      p.doubtful++;
      continue;
    }
    if (kind === Kind.NotNormal) p.notNormal++;
    const ms = x.ms[i] ?? 0;
    addValue(p, ms, x.v[i] ?? 0, Math.min(step, (x.ms[i + 1] ?? b) - ms));
  }
  return p;
}

/** The vector mean of the pass's values, weighted like `gem` (addValue keeps the sums). */
function directionSummary(p: Pass, counts: Omit<Samenvatting, "gem">): Samenvatting {
  return { gem: meanDirection(p.vector, p.w > 0 ? p.w : counts.n), ...counts };
}

const EMPTY = { min: null, minTijd: null, max: null, maxTijd: null, gem: null, p10: null, p50: null, p90: null };

function samenvatting(p: Pass, ontbrekend: number, direction: boolean): Samenvatting {
  const n = p.values.length;
  const counts = { n, ontbrekend, twijfelachtig: p.doubtful, nietNormaal: p.notNormal };
  if (direction) return directionSummary(p, counts);
  if (n === 0) return { ...EMPTY, ...counts };
  const sorted = Float64Array.from(p.values).sort();
  const q = (f: number): number => round(percentile(sorted, f), 2);
  const gem = p.w > 0 ? p.wSum / p.w : p.values.reduce((a, v) => a + v, 0) / n;
  return { min: p.min, minTijd: amsterdamIso(p.minMs), max: p.max, maxTijd: amsterdamIso(p.maxMs), gem: round(gem, 2), p10: q(0.1), p50: q(0.5), p90: q(0.9), ...counts };
}

/**
 * Missing slots are counted inside the series' own span (first to last timestamp): a method that was retired mid-year
 * (Lobith Q F216 stops 2024-06-18) is not a broken gauge. `eersteTijd`/`laatsteTijd` show that span.
 */
function finishSeries(s: SeriesAcc, b: number, t: Thresholds, direction: boolean): SummaryRow {
  const x = sortedUnique(s);
  const step = stepOf(x.ms);
  const first = x.ms[0];
  const last = x.ms[x.ms.length - 1];
  // an unknown step (one timestamp): it counts for 10 minutes, the DD-API's usual interval
  const p = runPass(x, step ?? 10 * MIN_MS, b, t);
  const slots = step === undefined || first === undefined || last === undefined ? x.ms.length : Math.round((last - first) / step) + 1;
  const row: SummaryRow = {
    ...s.label,
    stapMinuten: step === undefined ? null : step / MIN_MS,
    eersteTijd: iso(first),
    laatsteTijd: iso(last),
    samenvatting: samenvatting(p, Math.max(0, slots - p.values.length - p.doubtful), direction),
  };
  for (const e of p.exceed) row[e.above ? "boven" : "onder"] = exceedance(e);
  return row;
}

export function finishSummary(state: SummaryState, b: number): SummaryRow[] {
  const accs = [...state.series.values()];
  const rows = accs.map((s) => finishSeries(s, b, state.thresholds, state.direction));
  const extras = new Map(rows.map((r, i) => [r, accs[i]?.extra ?? {}]));
  return tellApart(rows, (r) => `${r.procestype}|${r.hoedanigheid}|${r.methode ?? ""}|${r.bewerking ?? ""}`, (r) => extras.get(r) ?? {});
}

/** A series whose span starts or ends more than two steps (at least an hour) inside the period. */
export function coverageNotes(rows: readonly SummaryRow[], a: number, b: number): string[] {
  return rows.flatMap((r) => {
    const tol = Math.max(2 * (r.stapMinuten ?? 10) * MIN_MS, 3_600_000);
    const first = Date.parse(r.eersteTijd ?? "");
    const last = Date.parse(r.laatsteTijd ?? "");
    if (Number.isNaN(first) || (first - a <= tol && b - last <= tol)) return [];
    const name = [r.procestype, r.methode, r.bewerking].filter(Boolean).join(", ");
    return [`Series ${name} covers only ${r.eersteTijd} to ${r.laatsteTijd}; ontbrekend counts gaps inside that span.`];
  });
}
