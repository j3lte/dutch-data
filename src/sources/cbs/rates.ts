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
import { isExpanded, planWithin, run, type Plan } from "./query.ts";
import { isGeo, isTime } from "./select.ts";
import { dropPrevious, trendColumns, withTrend } from "./trend.ts";
import type { Cell, Column, Measure, Query, Result, Row } from "./types.ts";
import { addNote, codeOf, memberColumns, rankOn } from "./util.ts";

export const RATE_HINT =
  "perInhabitant divides counts: eenheid aantal, euro or ha (optionally x 1 000, mln, mld) or none. %, averages (gem.), distances, codes, years, relative and per-something measures are refused: pick a count measure.";
/** A count's unit: an optional multiplier (`x 1 000`, `x mln`, `1 000`, `mld`), then one of COUNT_UNITS. */
const UNIT = /^(?:x\s*)?(\d(?:[\d .]*\d)?)?\s*(mln|miljoen|mld|miljard)?\s*(.*)$/i;
/** Units that add up over inhabitants; anything else (%, km, code, jaar, 2015=100, per …) is not a count. */
const COUNT_UNITS: ReadonlySet<string> = new Set(["", "aantal", "euro", "ha", "hectare"]);
/** Titles that are not counts, whatever the unit says (whole words: "aandeelhouders" and "operationele" are counts). */
const NOT_COUNT_TITLE = /\bgemiddel|\bgem\.|\brelatie[fv]|\bmediaan|\bpercentage|\baandeel\b|\bindex|\bratio\b|\(%\)|\bafstand|\bper\s+(1\s?000|100\b|inwoner|km|hectare|huishouden|woning)/i;
const WIJK_BUURT = /^(WK|BU)/;
/** Codes with a population; gemeenten below the default floor (Wadden islands) or tiny buurten are noise in a ranking. */
const DEFAULT_MIN: Readonly<Record<string, number>> = { GM: 5000, WK: 500, BU: 500 };
/** Above this many codes of one level, the population is fetched for the whole level (one prefix request). */
const PREFIX_FROM = 200;
const PER_YEAR_CODE = /^\d{4}JJ/;

/** The one count measure a rate is computed on; refused (with the rule) before any data request. */
export function rateMeasure(ms: readonly Measure[]): Measure {
  const m = ms[0];
  if (ms.length !== 1 || !m) throw inputError(`perInhabitant divides one measure; the measures matched ${ms.length}`, `Pick one: ${ms.map((x) => `${x.id}=${x.title}`).join("; ").slice(0, 400)}.`);
  assertCount(m, RATE_HINT);
  return m;
}

/** A count: adds up over inhabitants and areas (the unit and title rules above). */
export function isCount(m: Measure): boolean {
  // the group too: 70072ned's "Type: Eenoudergezin" is an average only by its group
  return m.type !== "String" && !m.relative && !!parseUnit(m.unit) && !NOT_COUNT_TITLE.test(m.title) && !NOT_COUNT_TITLE.test(m.group ?? "");
}

/** Refuse a measure that is not a count, with `hint` (the rule of the caller). */
export function assertCount(m: Measure, hint: string): void {
  if (m.type === "String") throw inputError(`${m.id} (${m.title}) is text, not a count`, hint);
  if (!isCount(m)) throw inputError(`${m.title}${m.unit ? ` (eenheid ${m.unit})` : ""} is not a count`, hint);
}

/** A count unit's multiplier and its name without the multiplier (`aantal` → ""); undefined when not a count. */
function parseUnit(unit: string | undefined): { factor: number; rest: string } | undefined {
  const x = UNIT.exec((unit ?? "").trim());
  const rest = (x?.[3] ?? "").trim().toLowerCase();
  if (!x || !COUNT_UNITS.has(rest)) return undefined;
  const n = x[1] ? Number(x[1].replace(/[ .]/g, "")) : 1;
  const big = !x[2] ? 1 : /^(mld|miljard)$/i.test(x[2]) ? 1_000_000_000 : 1_000_000;
  return { factor: n * big, rest: rest === "aantal" ? "" : rest };
}

/** The unit's multiplier (`x 1 000` = 1000) and the rate's unit. */
export function rateUnit(unit: string | undefined): { factor: number; eenheid: string } {
  const p = parseUnit(unit) ?? { factor: 1, rest: (unit ?? "").trim() };
  return { factor: p.factor, eenheid: `${p.rest ? `${p.rest} ` : ""}per 1 000 inwoners` };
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

/** The year of a period code (`2025KW02` → 2025); no time dimension → the newest population there is. */
function yearOf(r: Row, spec: RateSpec): number {
  const y = Number(codeOf(r, spec.time, spec.vast)?.slice(0, 4));
  return Number.isFinite(y) && y > 0 ? y : 9999;
}

/** The regions and years to look up, in order of first appearance. */
export function rateInputs(rows: readonly Row[], spec: RateSpec): { codes: string[]; years: number[] } {
  const codes = new Set<string>();
  const years = new Set<number>();
  for (const r of rows) {
    const c = codeOf(r, spec.geo, spec.vast);
    if (c) codes.add(c);
    years.add(yearOf(r, spec));
  }
  return { codes: [...codes], years: [...years] };
}

export interface RateStats {
  /** "asked→used" population years (03759ned), once each. */
  fallback: string[];
  /** "asked→used" for wijken/buurten: the Kerncijfers year whose count stands in for every period. */
  kwb: string[];
  /** Some rows are quarters, months or half years: divided by their year's 1 January population. */
  subYear: boolean;
  /** Rows without a population. */
  missing: number;
}

/** inwoners and per1000 onto each row (in place). */
export function applyRates(rows: Row[], spec: RateSpec, pop: Population): RateStats {
  const fallback = new Set<string>();
  const kwb = new Set<string>();
  let subYear = false;
  let missing = 0;
  for (const r of rows) {
    const code = codeOf(r, spec.geo, spec.vast) ?? "";
    const year = yearOf(r, spec);
    const n = pop.get(code, year);
    const used = pop.year(code, year);
    if (used !== null && used !== year && year !== 9999) (WIJK_BUURT.test(code) ? kwb : fallback).add(`${year}→${used}`);
    if (spec.time && !PER_YEAR_CODE.test(codeOf(r, spec.time, spec.vast) ?? "")) subYear = true;
    if (n == null) missing++;
    const v = num(r[spec.value]);
    r.inwoners = n;
    r.per1000 = n && v != null ? round((1000 * v * spec.factor) / n, 2) : null;
  }
  return { fallback: [...fallback], kwb: [...kwb], subYear, missing };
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

/**
 * One prefix request when the rows hold many codes of one level: their longest common prefix (`BU0363` for the
 * buurten of Amsterdam, `GM` for all gemeenten), so the request covers no more than it needs.
 */
export function prefixOf(codes: readonly string[]): string | undefined {
  if (codes.length <= PREFIX_FROM) return undefined;
  let p = codes[0] ?? "";
  // shrinking a prefix of at most 10 characters: constant work per code
  for (const c of codes) {
    while (!c.startsWith(p)) p = p.slice(0, -1);
    if (p.length < 2) return undefined;
  }
  return p;
}

/** The region and period dimensions of a table, checked before any data request. */
export interface RateTarget {
  geo: string;
  time?: string | undefined;
  /** The regions come from a level, prefix or group, not listed one by one: the default floor may leave some out. */
  expanded?: boolean | undefined;
}

/** The count measure and the dimensions a rate needs; refused (with the rule) before any data request. */
export function rateTarget(q: Query): RateTarget & { m: Measure } {
  const m = rateMeasure(q.measures);
  const geo = q.meta.dims.find(isGeo);
  if (!geo) throw inputError(`${q.meta.id} has no region dimension: no inwoners to divide by`, "Drop perInhabitant, or pick a regional table.");
  return { m, geo: geo.id, time: q.meta.dims.find(isTime)?.id, expanded: isExpanded(q.sel[geo.id]) };
}

/** Loads the population of the rows' regions and years (default: populationOf; aggregateTo: summed members). */
export type PopulationLoader = (codes: readonly string[], years: readonly number[]) => Effect.Effect<Population, MetaError, MetaServices>;

/** aggregateTo: sums the fetched gemeente rows into regions (in place) and says how their population is loaded. */
export type Aggregator = (r: Result) => Effect.Effect<Aggregation, MetaError, MetaServices>;

export interface Aggregation {
  result: Result;
  population: PopulationLoader;
  /** Flags regions whose member gemeenten differ between the periods compared (compareTo, or trend rows). */
  markChanges: (r: Result, cmp?: { cur: string; prev: string }) => Effect.Effect<void, MetaError, MetaServices>;
}

export interface RateOptions {
  population?: PopulationLoader | undefined;
  minInhabitants?: number | undefined;
  /** Ranked (top or sortBy): the default floor applies to regions from a level/prefix/group (never to listed ones). */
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
  if (s.kwb.length) addNote(r, `wijk/buurt inwoners come from the newest Kerncijfers wijken en buurten, not the period's year (${s.kwb.slice(0, 5).join(", ")})`);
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
  const pop = yield* (o.population ? o.population(codes, years) : populationOf(codes, years, prefixOf(codes)));
  const stats = applyRates(r.rijen, full, pop);
  const min = o.minInhabitants ?? (o.ranked && spec.expanded ? defaultMin(codes) : 0);
  const dropped = dropSmall(r.rijen, min, (x) => codeOf(x, full.geo, full.vast) ?? "");
  r.kolommen.inwoners = { id: "berekend", titel: "Inwoners op 1 januari (bron: inwonersBron)" };
  r.kolommen.per1000 = rateColumn(m);
  r.inwonersBron = pop.bron;
  rateNotes(r, stats, dropped, min);
  return r;
});

/** Inwoners per region and period of the raw rows, before compareTo pairs them away. */
export function inwonersByPeriod(r: Result, t: RateTarget): Map<string, Cell> {
  const spec = { vast: r.vast };
  const out = new Map<string, Cell>();
  for (const x of r.rijen) out.set(`${codeOf(x, t.geo, spec.vast)}|${codeOf(x, t.time, spec.vast)}`, x.inwoners ?? null);
  return out;
}

/** inwoners (the period) and vorige_inwoners (compareTo) onto the paired rows, and their columns. */
export function attachInwoners(r: Result, t: RateTarget, inw: ReadonlyMap<string, Cell>, cur: string, prev: string): void {
  const spec = { vast: r.vast };
  for (const x of r.rijen) {
    const g = codeOf(x, t.geo, spec.vast);
    x.inwoners = inw.get(`${g}|${cur}`) ?? null;
    x.vorige_inwoners = inw.get(`${g}|${prev}`) ?? null;
  }
  r.kolommen.inwoners = { id: "berekend", titel: "Inwoners op 1 januari (bron: inwonersBron)" };
  r.kolommen.vorige_inwoners = { id: "berekend", titel: "Inwoners op 1 januari, vorige periode" };
}

export interface RateQuery {
  top?: number | undefined;
  ascending?: boolean | undefined;
  sortBy?: string | undefined;
  minInhabitants?: number | undefined;
  maxRows: number;
  aggregate?: Aggregator | undefined;
}

/**
 * cbs_query with perInhabitant: planned without `top` (it ranks per1000 after the join, so it must not lift the
 * maxRows refusal), fetched, joined, then ranked on per1000 when `top` or sortBy per1000 asks for it.
 */
export const rateQuery = Effect.fn("cbs.rateQuery")(function* (q: Query, t: RateTarget & { m: Measure }, o: RateQuery): Effect.fn.Return<Result, MetaError, MetaServices> {
  const ranked = o.top !== undefined || o.sortBy === "per1000";
  // inwoners and per1000, the trend of an unranked answer, and the columns of summed regions
  const extra = (x: Query, y: Plan): number => 2 + (ranked ? 0 : trendColumns(x, y)) + (o.aggregate ? memberColumns(y.counts, t.geo) : 0);
  const p = yield* planWithin(q, o.maxRows, { rows: (x) => x.rows, extra });
  const periods = t.time ? (p.counts[t.time] ?? 1) : 1;
  // the same region would appear once per period in one ranking
  if (ranked && periods > 1) return yield* inputError(`top and sortBy per1000 rank one period; this selection has ${periods}`, "Pick one period, or compareTo for the change between two.");
  const fetched = yield* run(q, p);
  const agg = o.aggregate ? yield* o.aggregate(fetched) : undefined;
  const r = agg?.result ?? fetched;
  // a trend over a ranked list means nothing: only a plain answer gets one
  const out = ranked ? r : withTrend(q, r);
  yield* withRates(out, t.m, t, { minInhabitants: o.minInhabitants, ranked, population: agg?.population });
  if (!ranked && agg) yield* agg.markChanges(out);
  if (!ranked) return dropPrevious(out);
  const k = rankOn(out.rijen, "per1000", o);
  out.rijen = k.rows;
  return out;
});
