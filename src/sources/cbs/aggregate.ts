/**
 * aggregateTo on cbs_query: gemeente rows summed into veiligheidsregio's, GGD-regio's, arbeidsmarktregio's,
 * COROP-gebieden or provincies. Each period is classified by the gemeente-indeling of its own year ("Gebieden in
 * Nederland <year>", the nearest year when there is none), so a gemeente that merged later still counts for the
 * region it belonged to then. Only counts add up (the perInhabitant rule): a %, an average or an index would need
 * a denominator per gemeente to weight by, which a table rarely carries. A region with a member gemeente without a
 * value (secret, missing, not selected) is null and names it: a partial sum would look like a real total.
 */
import { Clock, Effect } from "effect";
import { dayAt } from "../../lib/dates.ts";
import { fromPure, inputError } from "../../core/errors.ts";
import { num, round } from "../../lib/numbers.ts";
import { catalog } from "./catalog.ts";
import type { MetaError, MetaServices } from "./meta.ts";
import { populationOf, type Population } from "./population.ts";
import { planWithin, run, selCodes, type Plan } from "./query.ts";
import { assertCount, type Aggregator, type PopulationLoader } from "./rates.ts";
import { herindelingenMany, type Herindeling } from "./herindeling.ts";
import { gebieden, gebiedenBron, type Gebied } from "./regions.ts";
import { GEBIEDEN, V4_DATA_FROM } from "./tables.ts";
import { isGeo, isTime } from "./select.ts";
import type { Cell, Column, Measure, Query, Result, Row } from "./types.ts";
import { dropPrevious, trendColumns, withTrend } from "./trend.ts";
import { addNote, codeOf, memberColumns, rankOn, withoutKeys } from "./util.ts";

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
/** Each classification year is one Gebieden in Nederland table to load (~440 KB of rows, cached): a bound on a call. */
export const MAX_YEARS = 10;
/** No time dimension and no year in the table: the year key of the current classification. */
const NO_YEAR = 9999;
/**
 * The first Gebieden in Nederland this code can load: 1996 (GIR96, v3 only), checked live 2026-12-19 together with
 * 2002 and 2005. The tables of 2003-2012 answer 404 on v4 Observations and are read through v3 (see regions.ts).
 */
export const MIN_YEAR = 1996;
const YEAR = /(?:19|20)\d{2}/g;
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

/**
 * The classification year for a data year: its own, else the nearest loadable one (MIN_YEAR on; ties to the earlier);
 * no year at all: the current year's.
 */
export function pickYear(avail: readonly number[], y: number, now: number): number {
  const want = y === NO_YEAR ? now : y;
  let best: number | undefined;
  // ~30 classification years: constant work per data year
  for (const a of avail) if (a >= MIN_YEAR && (best === undefined || Math.abs(a - want) < Math.abs(best - want))) best = a;
  return best ?? want;
}

/** A table without a time dimension is about one year: the last year in its period coverage, else in its title. */
export function tableYear(meta: { period?: string | undefined; title: string }): number | undefined {
  for (const s of [meta.period, meta.title]) {
    const ys = s?.match(YEAR);
    if (ys?.length) return Number(ys[ys.length - 1]);
  }
  return undefined;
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
  /** No time dimension: the table's own year (tableYear), else undefined (the current classification). */
  fixedYear?: number | undefined;
  /** Data years the selection asks (before fetching): the classification requests countOnly reports. */
  years: number[];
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
  const fixedYear = time ? undefined : tableYear(q.meta);
  const years = selectedYears(q, time?.id, fixedYear);
  if (years.length > MAX_YEARS) throw inputError(`aggregateTo classifies each year by its own indeling: at most ${MAX_YEARS} years, this selection has ${years.length}`, "Pick fewer periods.");
  const early = years.filter((y) => y < MIN_YEAR);
  if (early.length)
    throw inputError(
      `aggregateTo needs a Gebieden in Nederland for each year; they can be loaded from ${MIN_YEAR} on, this selection has ${early.slice(0, 5).join(", ")}`,
      `Pick periods from ${MIN_YEAR} on, or sum the gemeenten yourself with cbs_region membership.`,
    );
  return { to, geo: geo.id, time: time?.id, measures: q.measures, fixedYear, years };
}

/** The data years of the selection (period codes' years), or the table's own year; [] when unknown. */
function selectedYears(q: Query, time: string | undefined, fixedYear: number | undefined): number[] {
  if (!time) return fixedYear ? [fixedYear] : [];
  const tcl = q.cls?.[time];
  const ys = new Set<number>();
  if (tcl) for (const c of selCodes(q.sel[time] ?? {}, tcl)) ys.add(Number(c.slice(0, 4)));
  return [...ys].filter((y) => Number.isFinite(y) && y > 0);
}

/** The year of a row's period (`2025KW02` → 2025); without a time dimension the table's year, else NO_YEAR. */
export function yearOfRow(r: Row, spec: Pick<AggSpec, "time" | "fixedYear">, vast: Record<string, string>): number {
  const y = Number(codeOf(r, spec.time, vast)?.slice(0, 4));
  return Number.isFinite(y) && y > 0 ? y : (spec.fixedYear ?? NO_YEAR);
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
  const { rest, key } = withoutKeys(r, skip, [region.code]);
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

/** Data year → the classification year used for it. */
export const pickYears = Effect.fn("cbs.pickYears")(function* (years: readonly number[]): Effect.fn.Return<Map<number, number>, MetaError, MetaServices> {
  const avail = yield* gebiedenYears();
  const now = Number(dayAt(yield* Clock.currentTimeMillis).slice(0, 4)); // Amsterdam year, from the Effect clock
  return new Map(years.map((y) => [y, pickYear(avail, y, now)]));
});

/**
 * The requests that load one "Gebieden in Nederland <year>" cold through v4 (metadata and code list of its one region
 * dimension, then the rows). Each year is its own table, so nothing is shared between years; every one is cached.
 */
export const GEBIEDEN_REQUESTS_PER_YEAR = ["Properties", "Dimensions", "MeasureCodes", "MeasureGroups", "RegioS codes", "RegioS groups", "RegioS abolished filter", "Observations"] as const;

/** The same old table read through v3: its metadata, the code list of the dimension with the CategoryGroups, then the rows. */
export const GEBIEDEN_V3_REQUESTS = ["TableInfos", "DataProperties", "RegioS codes", "CategoryGroups", "TypedDataSet"] as const;

/** Requests one classification year makes cold, decided by its title year exactly as `gebieden()` decides the backend. */
function yearRequests(year: number): number {
  return year >= V4_DATA_FROM ? GEBIEDEN_REQUESTS_PER_YEAR.length : GEBIEDEN_V3_REQUESTS.length;
}

/**
 * Gebieden in Nederland requests an aggregation makes cold: the per-year requests for each distinct classification
 * year (a year before 2013 goes straight to v3). An upper bound: a cached year costs none; a 2013+ table whose v4 Observations ever 404s would cost its v4 requests plus the v3 ones (safety net, not seen).
 */
export const classificationRequests = Effect.fn("cbs.classificationRequests")(function* (spec: AggSpec): Effect.fn.Return<number, MetaError, MetaServices> {
  const picked = yield* pickYears(spec.years.length ? spec.years : [NO_YEAR]);
  let total = 0;
  // at most MAX_YEARS distinct years
  for (const year of new Set(picked.values())) total += yearRequests(year);
  return total;
});

/** The indeling per data year in the rows (one Gebieden in Nederland table per distinct classification year). */
const indelingen = Effect.fn("cbs.indelingen")(function* (years: readonly number[], to: AggregateTo): Effect.fn.Return<Map<number, Indeling>, MetaError, MetaServices> {
  const pick = yield* pickYears(years);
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
  /**
   * Members of an aggregated region in a data year's indeling (perInhabitant sums their population). Year 9999 (a
   * row without a period, as rates.ts gives it) is the table's year.
   */
  members: (code: string, year: number) => readonly string[] | undefined;
  /** Data years whose indeling has no regions of the asked type (their rows are left out). */
  lacking: readonly number[];
}

/** Data years whose indeling has no regions of the asked type. */
function lackingYears(byYear: ReadonlyMap<number, Indeling>): number[] {
  return [...byYear].filter(([, ind]) => ind.members.size === 0).map(([y]) => y);
}

function noRegions(to: AggregateTo, byYear: ReadonlyMap<number, Indeling>) {
  const tabellen = [...new Set([...byYear.values()].map((x) => `${x.tabel} (${x.year})`))].join(", ");
  return inputError(
    `The Gebieden in Nederland of the selected years (${tabellen}) has no ${to} regions`,
    "Pick another aggregateTo (provincie and corop exist in every year) or other periods; cbs_region lists the groups of a year.",
  );
}

/** Sum a gemeente result into regions (in place): rows, columns, `aggregatie` and notes. */
export const aggregateResult = Effect.fn("cbs.aggregateResult")(function* (r: Result, spec: AggSpec): Effect.fn.Return<AggregateOut, MetaError, MetaServices> {
  const years = [...new Set(r.rijen.map((x) => yearOfRow(x, spec, r.vast)))];
  const byYear = yield* indelingen(years.length ? years : [yearOfRow({}, spec, r.vast)], spec.to);
  const lacking = lackingYears(byYear);
  if (lacking.length && lacking.length === byYear.size) return yield* Effect.fail(noRegions(spec.to, byYear));
  // Not every classification has every group (the old tables list RPA-gebieden, no arbeidsmarktregio's): sum the years that do
  const lackSet = new Set(lacking);
  if (lackSet.size) r.rijen = r.rijen.filter((x) => !lackSet.has(yearOfRow(x, spec, r.vast)));
  const agg = yield* fromPure(() => aggregateRows(r.rijen, r.vast, spec, byYear));
  shape(r, spec, agg, byYear, lackSet);
  if (lacking.length) addNote(r, `no ${spec.to} regions in the Gebieden in Nederland of ${lacking.join(", ")}: those years are left out`);
  const fixed = spec.fixedYear ?? NO_YEAR;
  return { result: r, members: (code, year) => byYear.get(year === NO_YEAR ? fixed : year)?.members.get(code), lacking };
});

const AANTAL: Column = { id: "berekend", titel: "Gemeenten in de regio (indeling van dat jaar)" };

function shape(r: Result, spec: AggSpec, agg: Aggregated, byYear: ReadonlyMap<number, Indeling>, lacking: ReadonlySet<number>): void {
  r.rijen = agg.rows;
  delete r.vast[spec.geo];
  // run() counted dropped gemeente rows; the missing list below speaks for this answer
  delete r.legeRijenWeggelaten;
  r.kolommen = { aantalGemeenten: AANTAL, ...r.kolommen };
  // only the tables that gave rows: a lacking year's was left out
  const tabellen = [...new Set([...byYear].filter(([y]) => !lacking.has(y)).map(([, x]) => `${x.tabel} (Gebieden in Nederland ${x.year})`))];
  r.aggregatie = { naar: spec.to, indeling: tabellen };
  if (agg.ontbrekend.length) {
    r.aggregatie.ontbrekend = agg.ontbrekend.slice(0, LIST_ENTRIES);
    addNote(r, `${agg.ontbrekend.length} region-period${agg.ontbrekend.length === 1 ? "" : "s"} with a null sum: a member gemeente has no value (secret, missing or not selected), see aggregatie.ontbrekend`);
  }
  if (agg.nietIngedeeld.length) {
    r.aggregatie.nietIngedeeld = agg.nietIngedeeld.slice(0, LIST_ENTRIES);
    addNote(r, `${agg.nietIngedeeld.length} gemeente row${agg.nietIngedeeld.length === 1 ? "" : "s"} not in that year's indeling left out (aggregatie.nietIngedeeld)`);
  }
  const other = substituted(byYear);
  if (other.length) addNote(r, `no usable Gebieden in Nederland for ${other.join(", ")} indeling used`);
}

/** "2027: the 2026" for every data year classified by another year's indeling (beyond the newest table). */
function substituted(byYear: ReadonlyMap<number, Indeling>): string[] {
  const out: string[] = [];
  for (const [y, ind] of byYear) if (y !== NO_YEAR && y !== ind.year) out.push(`${y}: the ${ind.year}`);
  return out;
}

type Links = Map<string, { datum: string; code: string }[]>;

/**
 * Herindelingen both ways, from 03759ned's "ontvangen van": `fwd` predecessor → the gemeenten it went (wholly) into,
 * `back` gemeente → the gemeenten it received; each with the date.
 */
export interface Successors {
  fwd: ReadonlyMap<string, readonly { datum: string; code: string }[]>;
  back: ReadonlyMap<string, readonly { datum: string; code: string }[]>;
}

function link(m: Links, from: string, to: { datum: string; code: string }): void {
  const xs = m.get(from);
  if (xs) xs.push(to);
  else m.set(from, [to]);
}

/** The successor and predecessor maps of herindelingen keyed by the receiving gemeente. */
export function successorMap(her: ReadonlyMap<string, readonly Herindeling[]>): Successors {
  const fwd: Links = new Map();
  const back: Links = new Map();
  for (const [code, hs] of her)
    for (const h of hs)
      for (const p of h.codes) {
        if (p === code) continue;
        link(fwd, p, { datum: h.datum, code });
        link(back, code, { datum: h.datum, code: p });
      }
  return { fwd, back };
}

const NO_LINKS: Successors = { fwd: new Map(), back: new Map() };

/** Chains of mergers deeper than this between two compared periods don't occur (one or two in practice). */
const MAX_CHAIN = 5;

/**
 * Follow `links` (fwd: where `g` went; back: what `g` received) after 1 January `from` up to 1 January `to`, through
 * chains, to the gemeenten at the far end (`g` itself when none).
 */
function follow(g: string, links: Successors["fwd"], from: string, to: string, depth = 0): string[] {
  const xs = (links.get(g) ?? []).filter((x) => x.datum > from && x.datum <= to);
  if (!xs.length || depth >= MAX_CHAIN) return [g];
  return xs.flatMap((x) => follow(x.code, links, from, to, depth + 1));
}

/** One region whose member codes differ between the periods of a row. */
interface Pair {
  code: string;
  cur: string;
  prev: string;
  now: readonly string[] | undefined;
  before: readonly string[] | undefined;
}

/** Regions with other member codes between a row's two periods (`periods`: its own and the previous, null when none). */
function codeChanges(rows: readonly Row[], periods: (r: Row) => [string, string | null], geo: string, members: AggregateOut["members"]): Pair[] {
  const out = new Map<string, Pair>();
  for (const r of rows) {
    const [cur, prev] = periods(r);
    const code = String(r[geo] ?? "");
    if (!prev || out.has(`${code}|${cur}|${prev}`)) continue;
    const now = members(code, Number(cur.slice(0, 4)));
    const before = members(code, Number(prev.slice(0, 4)));
    if (!sameSet(now, before)) out.set(`${code}|${cur}|${prev}`, { code, cur, prev, now, before });
  }
  return [...out.values()];
}

/**
 * The area is the same: the earlier members carried forward through the mergers in between are the later ones, and
 * everything the later members received in between was a member before (Leerdam and Zederik merging into a
 * Vijfheerenlanden in VR Utrecht carry forward fine, but they were not in VR Utrecht).
 */
function sameArea(p: Pair, succ: Successors): boolean {
  if (!p.now || !p.before) return false;
  const from = `${p.prev.slice(0, 4)}-01-01`;
  const to = `${p.cur.slice(0, 4)}-01-01`;
  if (!sameSet([...new Set(p.before.flatMap((g) => follow(g, succ.fwd, from, to)))], p.now)) return false;
  const was = new Set(p.before);
  // a later member that received nothing is its own origin; one that did must have it all from earlier members
  return p.now.every((g) => !succ.back.has(g) || follow(g, succ.back, from, to).every((o) => o === g || was.has(o)));
}

/**
 * Regions whose area differs between the two periods a row compares: other member codes that the herindelingen in
 * between (`succ`) don't explain, i.e. a gemeente moved in or out, or merged across a region border.
 */
export function memberChanges(rows: readonly Row[], periods: (r: Row) => [string, string | null], geo: string, members: AggregateOut["members"], succ: Successors = NO_LINKS): string[] {
  const out = new Set<string>();
  for (const p of codeChanges(rows, periods, geo, members)) if (!sameArea(p, succ)) out.add(p.code);
  return [...out];
}

function sameSet(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (!a || !b || a.length !== b.length) return false;
  const s = new Set(a);
  return b.every((g) => s.has(g));
}

/** Lookup rounds for chains (A into B into C: C's description names B, B's names A). */
const ROUNDS = 3;

/**
 * The herindelingen of the later members of the regions whose codes changed (one batched request per round, cached);
 * a lookup failure leaves every code change flagged.
 */
const successorsFor = Effect.fn("cbs.successorsFor")(function* (pairs: readonly Pair[]): Effect.fn.Return<Successors, never, MetaServices> {
  const her = new Map<string, Herindeling[]>();
  const before = new Set(pairs.flatMap((p) => p.before ?? []));
  let ask = [...new Set(pairs.flatMap((p) => p.now ?? []))];
  for (let i = 0; i < ROUNDS && ask.length; i++) {
    const got = yield* Effect.orElseSucceed(herindelingenMany(ask), () => new Map<string, Herindeling[]>());
    for (const c of ask) her.set(c, got.get(c) ?? []);
    // predecessors that were neither a member before nor looked up: an intermediate gemeente of a chain
    const next = new Set<string>();
    for (const hs of got.values()) for (const h of hs) for (const g of h.codes) if (!before.has(g) && !her.has(g)) next.add(g);
    ask = [...next];
  }
  return successorMap(her);
});

/** Region codes that exist in one side of a compareTo only, and how many exist in both. */
interface Unpaired {
  paired: number;
  cur: string[];
  prev: string[];
}

/**
 * Regions of the rows by whether their code exists in both years' indeling. Numberings change (a veiligheidsregio's
 * code in 2010 is not its code in 2026), and codes are not matched by name: no mapping table exists.
 */
function unpairedRegions(rows: readonly Row[], geo: string, members: AggregateOut["members"], cmp: { cur: string; prev: string }): Unpaired {
  const out: Unpaired = { paired: 0, cur: [], prev: [] };
  const seen = new Set<string>();
  for (const r of rows) {
    const code = String(r[geo] ?? "");
    if (seen.has(code)) continue;
    seen.add(code);
    const now = members(code, Number(cmp.cur.slice(0, 4)));
    const before = members(code, Number(cmp.prev.slice(0, 4)));
    if (now && before) out.paired++;
    else if (now) out.cur.push(code);
    else if (before) out.prev.push(code);
  }
  return out;
}

/** The data years of a compareTo whose indeling has no regions of the asked type (their rows were dropped). */
function lackingOf(cmp: { cur: string; prev: string }, lacking: readonly number[]): string[] {
  const set = new Set(lacking);
  return [cmp.prev, cmp.cur].filter((p) => set.has(Number(p.slice(0, 4))));
}

/** compareTo: refuse when no region code exists in both periods; note the ones that exist in one only. */
function checkPairing(r: Result, spec: AggSpec, u: Unpaired, cmp: { cur: string; prev: string }, lacking: readonly number[]): Effect.Effect<void, MetaError> {
  const lackIn = lackingOf(cmp, lacking);
  if (r.rijen.length && !u.paired && lackIn.length)
    return Effect.fail(
      inputError(
        `The Gebieden in Nederland of ${lackIn.join(", ")} has no ${spec.to} regions, so there is nothing to compare with`,
        `Pick periods from years that both have ${spec.to} regions (cbs_region lists the groups of a year), or compare gemeenten (leave aggregateTo out).`,
      ),
    );
  if (r.rijen.length && !u.paired)
    return Effect.fail(
      inputError(
        `no ${spec.to} region code exists in both ${cmp.prev} and ${cmp.cur}: the numbering changed, so no region can be paired`,
        "Compare gemeenten (leave aggregateTo out), or pick periods on the same side of the renumbering.",
      ),
    );
  const only = [u.cur.length ? `${cmp.cur}: ${u.cur.sort().join(", ")}` : "", u.prev.length ? `${cmp.prev}: ${u.prev.sort().join(", ")}` : ""].filter(Boolean);
  if (only.length) addNote(r, `regions only in one period are not paired (their other side is null; codes are not matched by name): ${only.join("; ")}`);
  return Effect.void;
}

/** Trend rows: regions whose code is missing from some of the periods (their indeling numbers it differently), compact. */
function trendGaps(r: Result, spec: AggSpec, members: AggregateOut["members"]): void {
  const time = spec.time;
  if (!time) return;
  const all = new Set<string>();
  const byCode = new Map<string, Set<string>>();
  for (const x of r.rijen) {
    const p = String(x[time] ?? "");
    const code = String(x[spec.geo] ?? "");
    all.add(p);
    const ps = byCode.get(code);
    if (ps) ps.add(p);
    else byCode.set(code, new Set([p]));
  }
  if (all.size < 2) return;
  // a code is a gap only where that period's indeling does not number it; a region with no data row there is not
  const numbered = (code: string, ps: ReadonlySet<string>): boolean => [...all].every((p) => ps.has(p) || members(code, Number(p.slice(0, 4))));
  const gaps = [...byCode].filter(([code, ps]) => ps.size < all.size && !numbered(code, ps)).map(([code, ps]) => `${code} (${[...ps].sort().join(", ")})`);
  if (gaps.length) addNote(r, `regions not in every period's indeling (no trend across the gap; codes are not matched by name): ${gaps.slice(0, LIST_GEMEENTEN).join("; ")}${gaps.length > LIST_GEMEENTEN ? `; +${gaps.length - LIST_GEMEENTEN}` : ""}`);
}

/** compareTo (cur/prev for every row) or trend rows (their period and vorige_periode): ledenGewijzigd and a note. */
export const markMemberChanges = Effect.fn("cbs.markMemberChanges")(function* (r: Result, spec: AggSpec, members: AggregateOut["members"], cmp?: { cur: string; prev: string }, lacking: readonly number[] = []): Effect.fn.Return<void, MetaError, MetaServices> {
  const time = spec.time;
  if (!time || !r.aggregatie) return;
  const periods = cmp ? (): [string, string | null] => [cmp.cur, cmp.prev] : (x: Row): [string, string | null] => [String(x[time] ?? ""), typeof x.vorige_periode === "string" ? x.vorige_periode : null];
  // a region in one period only is listed by checkPairing, not flagged as a member change as well
  const pairs = codeChanges(r.rijen, periods, spec.geo, members).filter((p) => p.now && p.before);
  if (cmp) yield* checkPairing(r, spec, unpairedRegions(r.rijen, spec.geo, members, cmp), cmp, lacking);
  else trendGaps(r, spec, members);
  if (!pairs.length) return;
  const succ = yield* successorsFor(pairs);
  const changed = [...new Set(pairs.filter((p) => !sameArea(p, succ)).map((p) => p.code))].sort();
  if (!changed.length) return;
  r.aggregatie.ledenGewijzigd = changed;
  addNote(r, `${changed.join(", ")} had other member gemeenten in the earlier period (a gemeente moved in or out, or merged across the region border): part of the change is the boundary, see aggregatie.ledenGewijzigd`);
});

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
  return (r) =>
    Effect.map(aggregateResult(r, spec), (a) => ({
      result: a.result,
      population: memberPopulation(a.members),
      markChanges: (x: Result, cmp?: { cur: string; prev: string }) => markMemberChanges(x, spec, a.members, cmp, a.lacking),
    }));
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
  const extra = (x: Query, y: Plan): number => memberColumns(y.counts, spec.geo) + (o.top === undefined ? trendColumns(x, y) : 0);
  const p = yield* planWithin(q, o.maxRows, { rows: (x) => x.rows, extra });
  const periods = spec.time ? (p.counts[spec.time] ?? 1) : 1;
  if (o.top !== undefined) yield* fromPure(() => checkTop(spec, periods));
  const { result, members } = yield* aggregateResult(yield* run(q, p), spec);
  if (o.top === undefined) {
    withTrend(q, result);
    yield* markMemberChanges(result, spec, members);
    return dropPrevious(result);
  }
  const m = spec.measures[0] as Measure;
  result.rijen = rankOn(result.rijen, m.key, o).rows;
  return result;
});

/** top ranks one summed measure in one period (a region would appear once per period). */
function checkTop(spec: AggSpec, periods: number): void {
  if (spec.measures.length !== 1) throw inputError(`top ranks one measure; the measures matched ${spec.measures.length}`, `Pick one: ${spec.measures.map((x) => `${x.id}=${x.title}`).join("; ").slice(0, 400)}.`);
  if (periods > 1) throw inputError(`top ranks one period; this selection has ${periods}`, "Pick one period, or compareTo for the change between two.");
}
