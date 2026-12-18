/**
 * aggregateTo on cbs_query: gemeente rows summed into veiligheidsregio's, GGD-regio's, arbeidsmarktregio's,
 * COROP-gebieden or provincies. Each period is classified by the gemeente-indeling of its own year ("Gebieden in
 * Nederland <year>", the nearest year when there is none), so a gemeente that merged later still counts for the
 * region it belonged to then. Only counts add up (the perInhabitant rule): a %, an average or an index would need
 * a denominator per gemeente to weight by, which a table rarely carries. A region with a member gemeente without a
 * value (secret, missing, not selected) is null and names it: a partial sum would look like a real total.
 */
import { Effect } from "effect";
import { fromPure, inputError } from "../../core/errors.ts";
import { num, round } from "../../lib/numbers.ts";
import { catalog } from "./catalog.ts";
import type { MetaError, MetaServices } from "./meta.ts";
import { populationOf, type Population } from "./population.ts";
import { planWithin, run, selCodes } from "./query.ts";
import { assertCount, type Aggregator, type PopulationLoader } from "./rates.ts";
import { GEBIEDEN, gebieden, gebiedenBron, type Gebied } from "./regions.ts";
import { isGeo, isTime } from "./select.ts";
import type { Cell, Column, Measure, Query, Result, Row } from "./types.ts";
import { withTrend } from "./trend.ts";
import { addNote, rankOn, vastCode } from "./util.ts";

export const AGGREGATE_TO = ["veiligheidsregio", "ggd", "arbeidsmarktregio", "corop", "provincie"] as const;
export type AggregateTo = (typeof AGGREGATE_TO)[number];

/** The region object's key in a Gebied (`veiligheidsregio_s`, `ggd_regio_s`, …; slugs differ a little across years). */
const REGION_KEY: Readonly<Record<AggregateTo, RegExp>> = {
  veiligheidsregio: /^veiligheidsregio/,
  ggd: /^ggd/,
  // not regioplus_arbeidsmarktregio_s
  arbeidsmarktregio: /^arbeidsmarktregio/,
  corop: /^corop_gebieden$/,
  provincie: /^provincie/,
};

export const AGGREGATE_HINT =
  "aggregateTo sums counts: eenheid aantal, euro or ha (optionally x 1 000, mln) or none. %, averages, indices and per-something measures can't be summed: pick count measures.";
const GM_HINT = "aggregateTo sums gemeenten: leave the region out (all gemeenten), use `within` (a provincie or region) or list GM codes.";
/** Each classification year is one Gebieden in Nederland request (~440 KB, cached): a bound on a call. */
export const MAX_YEARS = 10;
/** No time dimension: the year key of the current classification. */
const NO_YEAR = 9999;
const GM = /^GM/;
const LIST_GEMEENTEN = 10;
const LIST_ENTRIES = 25;

/** One year's gemeente-indeling for one region type. */
export interface Indeling {
  tabel: string;
  year: number;
  regionOf: Map<string, { code: string; naam: string }>;
  /** Region code → member gemeente codes, in table order. */
  members: Map<string, string[]>;
  names: Map<string, string>;
}

/** The region of type `to` of every gemeente in a Gebieden in Nederland table, and every region's members. */
export function indeling(rows: readonly Gebied[], to: AggregateTo, tabel: string, year: number): Indeling {
  const out: Indeling = { tabel, year, regionOf: new Map(), members: new Map(), names: new Map() };
  const re = REGION_KEY[to];
  for (const g of rows) {
    out.names.set(g.code, g.naam);
    const reg = regionObject(g, re);
    if (!reg) continue;
    out.regionOf.set(g.code, reg);
    const ms = out.members.get(reg.code);
    if (ms) ms.push(g.code);
    else out.members.set(reg.code, [g.code]);
  }
  return out;
}

/** The gemeente's region of the type `re` matches (a Gebied has a few dozen keys). */
function regionObject(g: Gebied, re: RegExp): { code: string; naam: string } | undefined {
  for (const k in g) {
    const v = g[k];
    if (re.test(k) && v && typeof v === "object" && typeof v.code === "string") return { code: v.code, naam: typeof v.naam === "string" ? v.naam : v.code };
  }
  return undefined;
}

/** The classification year for a data year: its own, else the nearest (ties to the earlier); no time: the current year's. */
export function pickYear(avail: readonly number[], y: number, now: number): number {
  const want = y === NO_YEAR ? now : y;
  let best = avail[0] ?? want;
  // ~30 classification years: constant work per data year
  for (const a of avail) if (Math.abs(a - want) < Math.abs(best - want)) best = a;
  return best;
}

/** Every measure must add up over gemeenten; refused (naming the measure) before any data request. */
export function aggregateMeasures(ms: readonly Measure[]): void {
  for (const m of ms) assertCount(m, AGGREGATE_HINT);
}

/** What an aggregation needs: the region type, the region and period columns and the measures summed. */
export interface AggSpec {
  to: AggregateTo;
  geo: string;
  time?: string | undefined;
  measures: readonly Measure[];
}

/**
 * The aggregation of a query, checked before any data request: count measures only, gemeenten only, at most
 * MAX_YEARS classification years.
 */
export function aggregateTarget(q: Query, to: AggregateTo): AggSpec {
  const geo = q.meta.dims.find(isGeo);
  if (!geo) throw inputError(`${q.meta.id} has no region dimension to aggregate`, "Drop aggregateTo, or pick a regional table.");
  aggregateMeasures(q.measures);
  const cl = q.cls?.[geo.id];
  const codes = cl ? selCodes(q.sel[geo.id] ?? {}, cl) : [];
  const other = codes.filter((c) => !GM.test(c));
  if (!codes.length || other.length) throw inputError(`aggregateTo sums gemeente rows; the selection has ${other.slice(0, 5).join(", ") || "no gemeenten"}`, GM_HINT);
  const time = q.meta.dims.find(isTime);
  const tcl = time ? q.cls?.[time.id] : undefined;
  const years = new Set(time && tcl ? selCodes(q.sel[time.id] ?? {}, tcl).map((c) => c.slice(0, 4)) : []);
  if (years.size > MAX_YEARS) throw inputError(`aggregateTo classifies each year by its own indeling: at most ${MAX_YEARS} years, this selection has ${years.size}`, "Pick fewer periods.");
  return { to, geo: geo.id, time: time?.id, measures: q.measures };
}

/** A row's code on `dim`: its column, else the code fixed in `vast`. */
function codeOf(r: Row, dim: string | undefined, vast: Record<string, string>): string | undefined {
  if (!dim) return undefined;
  const v = r[dim];
  return typeof v === "string" ? v : vastCode({ vast }, dim);
}

/** The year of a row's period (`2025KW02` → 2025); NO_YEAR without a time dimension. */
export function yearOfRow(r: Row, spec: Pick<AggSpec, "time">, vast: Record<string, string>): number {
  const y = Number(codeOf(r, spec.time, vast)?.slice(0, 4));
  return Number.isFinite(y) && y > 0 ? y : NO_YEAR;
}

/** One region × period (× other dimensions) being summed. */
interface Acc {
  rest: Row;
  region: { code: string; naam: string };
  ind: Indeling;
  period: string;
  sums: Record<string, number | null>;
  seen: Set<string>;
  /** Members that made a sum null. */
  bad: Set<string>;
}

export interface Aggregated {
  rows: Row[];
  /** "VR13 2025JJ00: Amstelveen (GM0362)": regions left null and the gemeenten that did it. */
  ontbrekend: string[];
  /** "Oud (GM0999) 2026": gemeenten the year's indeling doesn't have; left out of every sum. */
  nietIngedeeld: string[];
}

/**
 * Gemeente rows → one row per region and combination of the other columns: the region code and name, the other
 * columns, aantalGemeenten (members in that year's indeling), the summed measures. Sorted on region code. O(n).
 */
export function aggregateRows(rows: readonly Row[], vast: Record<string, string>, spec: AggSpec, byYear: ReadonlyMap<number, Indeling>): Aggregated {
  const skip = new Set([spec.geo, `${spec.geo}_titel`, ...spec.measures.map((m) => m.key)]);
  const accs = new Map<string, Acc>();
  const outside = new Set<string>();
  for (const r of rows) {
    const g = codeOf(r, spec.geo, vast) ?? "";
    const year = yearOfRow(r, spec, vast);
    const ind = byYear.get(year);
    const region = ind?.regionOf.get(g);
    if (!ind || !region) {
      outside.add(`${String(r[`${spec.geo}_titel`] ?? g)} (${g}) ${year === NO_YEAR ? "" : year}`.trim());
      continue;
    }
    add(accFor(accs, r, skip, region, ind, codeOf(r, spec.time, vast) ?? ""), r, g, spec.measures);
  }
  const sorted = [...accs.values()].sort((a, b) => (a.region.code < b.region.code ? -1 : a.region.code > b.region.code ? 1 : 0));
  return { rows: sorted.map((a) => finish(a, spec)), ontbrekend: listMissing(sorted), nietIngedeeld: [...outside] };
}

function accFor(accs: Map<string, Acc>, r: Row, skip: ReadonlySet<string>, region: Acc["region"], ind: Indeling, period: string): Acc {
  const rest: Row = {};
  const parts: Cell[] = [region.code];
  for (const k in r) {
    if (skip.has(k)) continue;
    rest[k] = r[k] as Cell;
    parts.push(r[k] as Cell);
  }
  const key = JSON.stringify(parts);
  let a = accs.get(key);
  if (!a) accs.set(key, (a = { rest, region, ind, period, sums: {}, seen: new Set(), bad: new Set() }));
  return a;
}

/** One gemeente's values into the sums; a null makes that measure's sum null. */
function add(a: Acc, r: Row, g: string, ms: readonly Measure[]): void {
  a.seen.add(g);
  // a handful of measures per row
  for (const m of ms) {
    const v = num(r[m.key]);
    const s = a.sums[m.key];
    if (v === null) {
      a.sums[m.key] = null;
      a.bad.add(g);
    } else if (s !== null) a.sums[m.key] = (s ?? 0) + v;
  }
}

/** The output row; members without a row null every sum. */
function finish(a: Acc, spec: AggSpec): Row {
  const members = a.ind.members.get(a.region.code) ?? [];
  for (const g of members) if (!a.seen.has(g)) a.bad.add(g);
  const unseen = members.some((g) => !a.seen.has(g));
  const out: Row = { [spec.geo]: a.region.code, [`${spec.geo}_titel`]: a.region.naam, ...a.rest, aantalGemeenten: members.length };
  for (const m of spec.measures) {
    const s = a.sums[m.key];
    // summing floats: back to the measure's precision (0.1 + 0.2)
    out[m.key] = unseen || s == null ? null : round(s, m.decimals ?? 6);
  }
  return out;
}

function listMissing(accs: readonly Acc[]): string[] {
  const out: string[] = [];
  for (const a of accs) {
    if (!a.bad.size) continue;
    const gs = [...a.bad];
    const named = gs.slice(0, LIST_GEMEENTEN).map((g) => `${a.ind.names.get(g) ?? g} (${g})`);
    if (gs.length > LIST_GEMEENTEN) named.push(`+${gs.length - LIST_GEMEENTEN}`);
    out.push(`${a.region.code}${a.period ? ` ${a.period}` : ""}: ${named.join(", ")}`);
  }
  return out;
}

/** The years "Gebieden in Nederland" exists for, from the catalog. */
const gebiedenYears = Effect.fn("cbs.gebiedenYears")(function* (): Effect.fn.Return<number[], MetaError, MetaServices> {
  const ys = new Set<number>();
  for (const e of yield* catalog()) if (e.lang === "nl" && GEBIEDEN.test(e.title)) ys.add(Number(e.title.slice(-4)));
  return [...ys].sort((a, b) => a - b);
});

/** The indeling per data year in the rows (one Gebieden in Nederland table per distinct classification year). */
const indelingen = Effect.fn("cbs.indelingen")(function* (years: readonly number[], to: AggregateTo): Effect.fn.Return<Map<number, Indeling>, MetaError, MetaServices> {
  const avail = yield* gebiedenYears();
  const now = new Date().getFullYear();
  const pick = new Map(years.map((y) => [y, pickYear(avail, y, now)]));
  const tableYears = [...new Set(pick.values())];
  const loaded = yield* Effect.forEach(tableYears, (ty) => Effect.map(gebiedenTable(ty), (t) => indeling(t.rows, to, t.tabel, ty)), { concurrency: 2 });
  const byTable = new Map(loaded.map((x) => [x.year, x]));
  const out = new Map<number, Indeling>();
  for (const [y, ty] of pick) out.set(y, byTable.get(ty) as Indeling);
  return out;
});

function gebiedenTable(year: number): Effect.Effect<{ rows: Gebied[]; tabel: string }, MetaError, MetaServices> {
  return Effect.map(Effect.all([gebieden(String(year)), gebiedenBron(String(year))], { concurrency: "unbounded" }), ([rows, b]) => ({ rows, tabel: b.tabel }));
}

export interface AggregateOut {
  result: Result;
  /** Members of an aggregated region in a data year's indeling (perInhabitant sums their population). */
  members: (code: string, year: number) => readonly string[] | undefined;
}

/** Sum a gemeente result into regions (in place): rows, columns, `aggregatie` and notes. */
export const aggregateResult = Effect.fn("cbs.aggregateResult")(function* (r: Result, spec: AggSpec): Effect.fn.Return<AggregateOut, MetaError, MetaServices> {
  const years = [...new Set(r.rijen.map((x) => yearOfRow(x, spec, r.vast)))];
  const byYear = yield* indelingen(years.length ? years : [yearOfRow({}, spec, r.vast)], spec.to);
  const agg = yield* fromPure(() => aggregateRows(r.rijen, r.vast, spec, byYear));
  shape(r, spec, agg, byYear);
  return { result: r, members: (code, year) => byYear.get(year)?.members.get(code) };
});

const AANTAL: Column = { id: "berekend", titel: "Gemeenten in de regio (indeling van dat jaar)" };

function shape(r: Result, spec: AggSpec, agg: Aggregated, byYear: ReadonlyMap<number, Indeling>): void {
  r.rijen = agg.rows;
  delete r.vast[spec.geo];
  // run() counted dropped gemeente rows; the missing list below speaks for this answer
  delete r.legeRijenWeggelaten;
  r.kolommen = { aantalGemeenten: AANTAL, ...r.kolommen };
  const tabellen = [...new Set([...byYear.values()].map((x) => `${x.tabel} (Gebieden in Nederland ${x.year})`))];
  r.aggregatie = { naar: spec.to, indeling: tabellen };
  if (agg.ontbrekend.length) {
    r.aggregatie.ontbrekend = agg.ontbrekend.slice(0, LIST_ENTRIES);
    addNote(r, `${agg.ontbrekend.length} region${agg.ontbrekend.length === 1 ? "" : "s"} null: a member gemeente has no value (secret, missing or not selected), see aggregatie.ontbrekend`);
  }
  if (agg.nietIngedeeld.length) {
    r.aggregatie.nietIngedeeld = agg.nietIngedeeld.slice(0, LIST_ENTRIES);
    addNote(r, `${agg.nietIngedeeld.length} gemeente row${agg.nietIngedeeld.length === 1 ? "" : "s"} not in that year's indeling left out (aggregatie.nietIngedeeld)`);
  }
}

/** perInhabitant on aggregated rows: each region's inwoners are the sum of its member gemeenten in that year. */
export function memberPopulation(members: AggregateOut["members"]): PopulationLoader {
  return (codes, years) => {
    const gms = new Set<string>();
    // a few regions × a few years
    for (const c of codes) for (const y of years) for (const g of members(c, y) ?? []) gms.add(g);
    const list = [...gms];
    return Effect.map(populationOf(list, years, list.length > 200 ? "GM" : undefined), (pop) => summed(pop, members));
  };
}

function summed(pop: Population, members: AggregateOut["members"]): Population {
  function get(code: string, year: number): number | null {
    const ms = members(code, year);
    if (!ms?.length) return null;
    let sum = 0;
    for (const g of ms) {
      const v = pop.get(g, year);
      if (v == null) return null;
      sum += v;
    }
    return sum;
  }
  // the population year of the first member stands for the region (all members come from one 03759ned request)
  return { get, year: (code, year) => pop.year(members(code, year)?.[0] ?? "", year), bron: pop.bron };
}

/** The aggregation as a hook for perInhabitant and compareTo: rows summed, population summed over the same members. */
export function aggregator(spec: AggSpec): Aggregator {
  return (r) => Effect.map(aggregateResult(r, spec), (a) => ({ result: a.result, population: memberPopulation(a.members) }));
}

export interface AggregateQuery {
  top?: number | undefined;
  ascending?: boolean | undefined;
  maxRows: number;
}

/**
 * cbs_query with aggregateTo alone: planned on the gemeente rows (what is fetched), summed, then ranked on the sum
 * (`top`: one measure, one period) or given trend columns.
 */
export const aggregateQuery = Effect.fn("cbs.aggregateQuery")(function* (q: Query, spec: AggSpec, o: AggregateQuery): Effect.fn.Return<Result, MetaError, MetaServices> {
  const p = yield* planWithin(q, o.maxRows, (x) => x.rows);
  const periods = spec.time ? (p.counts[spec.time] ?? 1) : 1;
  if (o.top !== undefined) yield* fromPure(() => checkTop(spec, periods));
  const { result } = yield* aggregateResult(yield* run(q, p), spec);
  if (o.top === undefined) return withTrend(q, result);
  const m = spec.measures[0] as Measure;
  result.rijen = rankOn(result.rijen, m.key, o).rows;
  return result;
});

/** top ranks one summed measure in one period (a region would appear once per period). */
function checkTop(spec: AggSpec, periods: number): void {
  if (spec.measures.length !== 1) throw inputError(`top ranks one measure; the measures matched ${spec.measures.length}`, `Pick one: ${spec.measures.map((x) => `${x.id}=${x.title}`).join("; ").slice(0, 400)}.`);
  if (periods > 1) throw inputError(`top ranks one period; this selection has ${periods}`, "Pick one period, or compareTo for the change between two.");
}
