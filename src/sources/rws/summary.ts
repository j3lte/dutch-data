/**
 * rws_water_series summary mode: min/max with their times, mean, p10/p50/p90 and threshold exceedances over a period
 * of up to 366 days, computed from the raw values (never from bucket means). The period is fetched in pieces of at
 * most 93 days; each piece is reduced into the running state as it arrives, so only one DD-API answer is held at a
 * time (plus one number per value for the percentiles: 52 704 for a year of 10-minute values).
 *
 * The DD-API's period is inclusive at both ends, so two adjacent pieces both return the point at their shared
 * boundary: every piece keeps only `from <= t < to`, which makes the whole period half-open and counts each value once.
 *
 * Each value counts for the series' own step: the most common interval between its timestamps (10 minutes for
 * nearly everything, one day for an Etmaalgemiddelde series). Missing values (999 999 999) and absent timestamps are
 * counted in `ontbrekend`, never filled.
 */
import { amsterdamIso } from "../../lib/dates.ts";
import { round } from "../../lib/numbers.ts";
import { type RawWaarneming, waarde } from "./observations.ts";

const DAY_MS = 86_400_000;
const MIN_MS = 60_000;
export const CHUNK_DAYS = 93;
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

export interface Samenvatting {
  min: number | null;
  minTijd: string | null;
  max: number | null;
  maxTijd: string | null;
  gem: number | null;
  p10: number | null;
  p50: number | null;
  p90: number | null;
  n: number;
  ontbrekend: number;
}

export interface SummaryRow {
  procestype: string;
  hoedanigheid: string | null;
  methode?: string;
  bewerking?: string;
  stapMinuten: number | null;
  samenvatting: Samenvatting;
  boven?: Exceedance;
  onder?: Exceedance;
}

interface ExceedAcc {
  drempel: number;
  above: boolean;
  n: number;
  days: Set<string>;
  first?: number;
  last?: number;
}

interface SeriesAcc {
  label: Pick<SummaryRow, "procestype" | "hoedanigheid" | "methode" | "bewerking">;
  values: number[];
  min: number;
  minMs: number;
  max: number;
  maxMs: number;
  sum: number;
  lastMs?: number;
  /** interval (ms) → how often it occurs, for the series' step */
  steps: Map<number, number>;
  exceed: ExceedAcc[];
}

export interface SummaryState {
  thresholds: Thresholds;
  series: Map<string, SeriesAcc>;
}

/** [from, to) pieces of at most 93 days covering [a, b). */
export function summaryChunks(a: number, b: number): [number, number][] {
  const out: [number, number][] = [];
  for (let from = a; from < b; from += CHUNK_DAYS * DAY_MS) out.push([from, Math.min(b, from + CHUNK_DAYS * DAY_MS)]);
  return out;
}

/** Linear interpolation between the closest ranks (the R-7 / Excel PERCENTILE.INC definition) on sorted values. */
export function percentile(sorted: Float64Array, p: number): number {
  const h = (sorted.length - 1) * p;
  const lo = Math.floor(h);
  const a = sorted[lo] ?? Number.NaN;
  const b = sorted[Math.min(lo + 1, sorted.length - 1)] ?? a;
  return a + (h - lo) * (b - a);
}

export function newSummary(thresholds: Thresholds): SummaryState {
  return { thresholds, series: new Map() };
}

function notNvt(c: { Code?: string; Omschrijving?: string } | undefined): string | undefined {
  return c?.Code && c.Code !== "NVT" ? (c.Omschrijving ?? c.Code) : undefined;
}

/** A series is one combination of process, reference and method: Lobith Q has two Q-f relations and a daily mean. */
function seriesKey(w: RawWaarneming): string {
  const m = w.AquoMetadata ?? {};
  return [m.ProcesType, m.Hoedanigheid?.Code, m.WaardeBepalingsMethode?.Code, m.WaardeBewerkingsMethode?.Code].join("|");
}

function newExceed(drempel: number | undefined, above: boolean): ExceedAcc[] {
  return drempel === undefined ? [] : [{ drempel, above, n: 0, days: new Set() }];
}

function newSeries(w: RawWaarneming, t: Thresholds): SeriesAcc {
  const m = w.AquoMetadata ?? {};
  const label: SeriesAcc["label"] = { procestype: m.ProcesType ?? "", hoedanigheid: m.Hoedanigheid?.Code ?? null };
  const methode = notNvt(m.WaardeBepalingsMethode);
  const bewerking = notNvt(m.WaardeBewerkingsMethode);
  if (methode) label.methode = methode;
  if (bewerking) label.bewerking = bewerking;
  return { label, values: [], min: Infinity, minMs: 0, max: -Infinity, maxMs: 0, sum: 0, steps: new Map(), exceed: [...newExceed(t.boven, true), ...newExceed(t.onder, false)] };
}

function countStep(s: SeriesAcc, ms: number): void {
  if (s.lastMs !== undefined && ms > s.lastMs) s.steps.set(ms - s.lastMs, (s.steps.get(ms - s.lastMs) ?? 0) + 1);
  s.lastMs = ms;
}

function addExceed(e: ExceedAcc, ms: number, v: number): void {
  if (e.above ? v <= e.drempel : v >= e.drempel) return;
  e.n++;
  e.days.add(amsterdamIso(ms).slice(0, 10));
  e.first ??= ms;
  e.last = ms;
}

function addValue(s: SeriesAcc, ms: number, v: number): void {
  s.values.push(v);
  s.sum += v;
  // strict comparisons: on a tie the earliest time stays
  if (v < s.min) [s.min, s.minMs] = [v, ms];
  if (v > s.max) [s.max, s.maxMs] = [v, ms];
  for (const e of s.exceed) addExceed(e, ms, v);
}

function addSeries(s: SeriesAcc, w: RawWaarneming, from: number, to: number): void {
  for (const m of w.MetingenLijst ?? []) {
    const ms = Date.parse(m.Tijdstip ?? "");
    if (Number.isNaN(ms) || ms < from || ms >= to) continue;
    countStep(s, ms);
    const v = waarde(m);
    if (v !== null) addValue(s, ms, v);
  }
}

/** Reduce one piece's series into the state; the piece itself can then be dropped. */
export function addChunk(state: SummaryState, list: readonly RawWaarneming[], from: number, to: number): void {
  for (const w of list) {
    const key = seriesKey(w);
    let s = state.series.get(key);
    if (!s) state.series.set(key, (s = newSeries(w, state.thresholds)));
    addSeries(s, w, from, to);
  }
}

/** The most common interval; on a tie the shorter one. */
function stepOf(s: SeriesAcc): number | undefined {
  let best: [number, number] | undefined;
  for (const [step, n] of s.steps) if (!best || n > best[1] || (n === best[1] && step < best[0])) best = [step, n];
  return best?.[0];
}

function iso(ms: number | undefined): string | null {
  return ms === undefined ? null : amsterdamIso(ms);
}

function exceedance(e: ExceedAcc, stepMs: number): Exceedance {
  return { drempel: e.drempel, aantalMetingen: e.n, uren: round((e.n * stepMs) / 3_600_000, 2), dagenMetOverschrijding: e.days.size, eerste: iso(e.first), laatste: iso(e.last) };
}

const EMPTY = { min: null, minTijd: null, max: null, maxTijd: null, gem: null, p10: null, p50: null, p90: null };

function samenvatting(s: SeriesAcc, ontbrekend: number): Samenvatting {
  const n = s.values.length;
  if (n === 0) return { ...EMPTY, n, ontbrekend };
  const sorted = Float64Array.from(s.values).sort();
  const p = (q: number): number => round(percentile(sorted, q), 2);
  return { min: s.min, minTijd: amsterdamIso(s.minMs), max: s.max, maxTijd: amsterdamIso(s.maxMs), gem: round(s.sum / n, 2), p10: p(0.1), p50: p(0.5), p90: p(0.9), n, ontbrekend };
}

function finishSeries(s: SeriesAcc, a: number, b: number): SummaryRow {
  const step = stepOf(s);
  // without a step (fewer than two timestamps) only the explicitly missing values can be counted
  const slots = step === undefined ? (s.lastMs === undefined ? 0 : 1) : Math.ceil((b - a) / step);
  const row: SummaryRow = { ...s.label, stapMinuten: step === undefined ? null : step / MIN_MS, samenvatting: samenvatting(s, Math.max(0, slots - s.values.length)) };
  // an unknown step: each value counts for 10 minutes, the DD-API's usual interval
  for (const e of s.exceed) row[e.above ? "boven" : "onder"] = exceedance(e, step ?? 10 * MIN_MS);
  return row;
}

export function finishSummary(state: SummaryState, a: number, b: number): SummaryRow[] {
  return [...state.series.values()].map((s) => finishSeries(s, a, b));
}
