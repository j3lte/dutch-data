/**
 * perInhabitant on cbs_query: `inwoners` and `per1000` per row, the count divided by the population of the row's
 * region on 1 January of the row's year (src/sources/cbs/population.ts: 03759ned, nearest year as fallback;
 * Kerncijfers wijken en buurten for WK/BU). Only counts are divided: a %, an average, a relative or a
 * per-something measure is refused before any data request.
 */
import { Effect } from "effect";
import { inputError } from "../../core/errors.ts";
import { num, round } from "../../lib/numbers.ts";
import type { MetaError, MetaServices } from "./meta.ts";
import { populationOf, type Population } from "./population.ts";
import { planWithin, run } from "./query.ts";
import { isGeo, isTime } from "./select.ts";
import { withTrend } from "./trend.ts";
import type { Column, Measure, Query, Result, Row } from "./types.ts";
import { addNote, rankOn, vastCode } from "./util.ts";

export const RATE_HINT =
  "perInhabitant divides counts (eenheid aantal, x 1 000, euro, …) by inwoners; %, averages, relative and per-something measures are refused: pick a count measure.";
/** Units that are not counts: a share, an average, a ratio or already a rate. */
const NOT_COUNT_UNIT = /%|procent|promille|gemiddel|relatief|\bper\b|index|ratio|mediaan|aandeel/i;
/** Titles that are not counts, whatever the unit says. */
const NOT_COUNT_TITLE = /gemiddel|relatief|mediaan|percentage|aandeel|index|ratio|\(%\)|\bper\s+(1\s?000|100\b|inwoner|km|hectare|huishouden|woning)/i;
/** `x 1 000 euro`, `mln euro`: the multiplier in front of the unit. */
const UNIT_FACTOR = /^(?:x\s*(\d[\d .]*)|(mln|miljoen)|(mld|miljard))\s*(.*)$/i;
/** Codes with a population; gemeenten below the default floor (Wadden islands) or tiny buurten are noise in a ranking. */
const DEFAULT_MIN: Readonly<Record<string, number>> = { GM: 5000, WK: 500, BU: 500 };
/** Above this many codes of one level, the population is fetched for the whole level (one prefix request). */
const PREFIX_FROM = 200;
const PER_YEAR_CODE = /^\d{4}JJ/;

/** The one count measure a rate is computed on; refused (with the rule) before any data request. */
export function rateMeasure(ms: readonly Measure[]): Measure {
  const m = ms[0];
  if (ms.length !== 1 || !m) throw inputError(`perInhabitant divides one measure; the measures matched ${ms.length}`, `Pick one: ${ms.map((x) => `${x.id}=${x.title}`).join("; ").slice(0, 400)}.`);
  if (m.type === "String") throw inputError(`${m.id} (${m.title}) is text, not a count`, RATE_HINT);
  if ((m.unit && NOT_COUNT_UNIT.test(m.unit)) || NOT_COUNT_TITLE.test(m.title))
    throw inputError(`${m.title}${m.unit ? ` (eenheid ${m.unit})` : ""} is not a count`, RATE_HINT);
  return m;
}

/** The unit's multiplier (`x 1 000` = 1000) and the rate's unit. */
export function rateUnit(unit: string | undefined): { factor: number; eenheid: string } {
  const u = (unit ?? "").trim();
  const x = UNIT_FACTOR.exec(u);
  let factor = 1;
  let rest = u;
  if (x) {
    factor = x[1] ? Number(x[1].replace(/[ .]/g, "")) : x[2] ? 1_000_000 : 1_000_000_000;
    rest = (x[4] ?? "").trim();
  }
  if (/^aantal$/i.test(rest)) rest = "";
  return { factor, eenheid: `${rest ? `${rest} ` : ""}per 1 000 inwoners` };
}

/** Which columns hold the region, the period and the count. */
export interface RateSpec {
  geo: string;
  /** No time dimension: the newest population. */
  time?: string | undefined;
  value: string;
  factor: number;
  /** The result's fixed dimensions: a region or period fixed to one code is not a column. */
  vast: Record<string, string>;
}

function codeOf(r: Row, dim: string | undefined, spec: RateSpec): string | undefined {
  if (!dim) return undefined;
  const v = r[dim];
  return typeof v === "string" ? v : vastCode(spec, dim);
}

/** The year of a period code (`2025KW02` → 2025); no time dimension → the newest population there is. */
function yearOf(r: Row, spec: RateSpec): number {
  const y = Number(codeOf(r, spec.time, spec)?.slice(0, 4));
  return Number.isFinite(y) && y > 0 ? y : 9999;
}

/** The regions and years to look up, in order of first appearance. */
export function rateInputs(rows: readonly Row[], spec: RateSpec): { codes: string[]; years: number[] } {
  const codes = new Set<string>();
  const years = new Set<number>();
  for (const r of rows) {
    const c = codeOf(r, spec.geo, spec);
    if (c) codes.add(c);
    years.add(yearOf(r, spec));
  }
  return { codes: [...codes], years: [...years] };
}

export interface RateStats {
  /** "asked→used" population years, once each. */
  fallback: string[];
  /** Some rows are quarters, months or half years: divided by their year's 1 January population. */
  subYear: boolean;
  /** Rows without a population. */
  missing: number;
}

/** inwoners and per1000 onto each row (in place). */
export function applyRates(rows: Row[], spec: RateSpec, pop: Population): RateStats {
  const fallback = new Set<string>();
  let subYear = false;
  let missing = 0;
  for (const r of rows) {
    const code = codeOf(r, spec.geo, spec) ?? "";
    const year = yearOf(r, spec);
    const n = pop.get(code, year);
    const used = pop.year(code, year);
    if (used !== null && used !== year && year !== 9999) fallback.add(`${year}→${used}`);
    if (spec.time && !PER_YEAR_CODE.test(codeOf(r, spec.time, spec) ?? "")) subYear = true;
    if (n == null) missing++;
    const v = num(r[spec.value]);
    r.inwoners = n;
    r.per1000 = n && v != null ? round((1000 * v * spec.factor) / n, 2) : null;
  }
  return { fallback: [...fallback], subYear, missing };
}

/**
 * Drop (in place) every row of a region whose known inwoners are below `min` in any of its rows (a region leaves
 * the answer whole, both periods of a compareTo included); returns how many regions.
 */
export function dropSmall(rows: Row[], min: number, regionOf: (r: Row) => string): number {
  if (min <= 0) return 0;
  const small = new Set<string>();
  for (const r of rows) {
    const n = num(r.inwoners);
    if (n !== null && n < min) small.add(regionOf(r));
  }
  if (!small.size) return 0;
  let w = 0;
  for (const r of rows) if (!small.has(regionOf(r))) rows[w++] = r;
  rows.length = w;
  return small.size;
}

/** The floor for a ranking: the asked one, else by level (gemeente 5 000, wijk/buurt 500), else none. */
export function defaultMin(codes: readonly string[]): number {
  let min = 0;
  // two or three levels at most: constant work per code
  for (const c of codes) min = Math.max(min, DEFAULT_MIN[c.slice(0, 2)] ?? 0);
  return min;
}

/** The whole level in one prefix request when the rows hold many codes of one level. */
function prefixOf(codes: readonly string[]): string | undefined {
  if (codes.length <= PREFIX_FROM) return undefined;
  const k = codes[0]?.slice(0, 2);
  return k && codes.every((c) => c.startsWith(k)) ? k : undefined;
}

/** The region and period dimensions of a table, checked before any data request. */
export interface RateTarget {
  geo: string;
  time?: string | undefined;
}

/** The count measure and the dimensions a rate needs; refused (with the rule) before any data request. */
export function rateTarget(q: Query): RateTarget & { m: Measure } {
  const m = rateMeasure(q.measures);
  const geo = q.meta.dims.find(isGeo);
  if (!geo) throw inputError(`${q.meta.id} has no region dimension: no inwoners to divide by`, "Drop perInhabitant, or pick a regional table.");
  return { m, geo: geo.id, time: q.meta.dims.find(isTime)?.id };
}

export interface RateOptions {
  minInhabitants?: number | undefined;
  /** Ranked (top / sortBy per1000 / compareTo): the default floor applies. */
  ranked: boolean;
}

/** The rate column's description. */
export function rateColumn(m: Measure): Column {
  return { id: "berekend", titel: `${m.title} per 1 000 inwoners`, eenheid: rateUnit(m.unit).eenheid };
}

/** Notes for the answer: population years, sub-year periods, rows without population, rows dropped. */
function rateNotes(r: Result, s: RateStats, dropped: number, min: number): void {
  if (s.subYear) addNote(r, "quarters/months are divided by the population on 1 January of their year");
  if (s.fallback.length) addNote(r, `no population for that year: the nearest year used (${s.fallback.slice(0, 5).join(", ")})`);
  if (s.missing) addNote(r, `${s.missing} row${s.missing === 1 ? "" : "s"} without inwoners (population exists for gemeente, provincie, landsdeel, COROP, Nederland, wijk and buurt)`);
  if (dropped) addNote(r, `${dropped} region${dropped === 1 ? "" : "s"} under ${min} inwoners left out (minInhabitants)`);
}

/**
 * Rates onto a result's rows (in place), one population request for every region and year in it; with a floor,
 * small areas leave the answer. Returns the result with `inwoners`/`per1000` columns and `inwonersBron`.
 */
export const withRates = Effect.fn("cbs.withRates")(function* (r: Result, m: Measure, spec: RateTarget, o: RateOptions): Effect.fn.Return<Result, MetaError, MetaServices> {
  const full: RateSpec = { geo: spec.geo, time: spec.time, value: m.key, factor: rateUnit(m.unit).factor, vast: r.vast };
  const { codes, years } = rateInputs(r.rijen, full);
  const pop = yield* populationOf(codes, years, prefixOf(codes));
  const stats = applyRates(r.rijen, full, pop);
  const min = o.minInhabitants ?? (o.ranked ? defaultMin(codes) : 0);
  const dropped = dropSmall(r.rijen, min, (x) => codeOf(x, full.geo, full) ?? "");
  r.kolommen.inwoners = { id: "berekend", titel: "Inwoners op 1 januari (bron: inwonersBron)" };
  r.kolommen.per1000 = rateColumn(m);
  r.inwonersBron = pop.bron;
  rateNotes(r, stats, dropped, min);
  return r;
});


export interface RateQuery {
  top?: number | undefined;
  ascending?: boolean | undefined;
  sortBy?: string | undefined;
  minInhabitants?: number | undefined;
  maxRows: number;
}

/**
 * cbs_query with perInhabitant: planned without `top` (it ranks per1000 after the join, so it must not lift the
 * maxRows refusal), fetched, joined, then ranked on per1000 when `top` or sortBy per1000 asks for it.
 */
export const rateQuery = Effect.fn("cbs.rateQuery")(function* (q: Query, t: RateTarget & { m: Measure }, o: RateQuery): Effect.fn.Return<Result, MetaError, MetaServices> {
  const ranked = o.top !== undefined || o.sortBy === "per1000";
  const r = yield* run(q, yield* planWithin(q, o.maxRows, (p) => p.rows));
  // a trend over a ranked list means nothing: only a plain answer gets one
  const out = ranked ? r : withTrend(q, r);
  yield* withRates(out, t.m, t, { minInhabitants: o.minInhabitants, ranked });
  if (!ranked) return out;
  const k = rankOn(out.rijen, "per1000", o);
  out.rijen = k.rows;
  return out;
});
