/**
 * Analyses on top of query(): data tables, trend, year-to-date, breakdown by category, rankings, choropleth GeoJSON
 * and the address safety profile. Every pass over cells is a single loop with Map joins.
 */
import { Clock, Effect } from "effect";
import { fromPure, inputError } from "../../core/errors.ts";
import { portal, type PolFn } from "./client.ts";
import { planSides } from "./compare.ts";
import { agentsNear, responsible } from "./live.ts";
import { catKey, dim, topics, type DimItem, type Prop } from "./meta.ts";
import { boundaries, locate, type Boundary } from "./pdok.ts";
import type { Geometry } from "../../lib/geo.ts";
import { pctFrom, pctParts, pickTopic, query, type Cell, type PctParts, type QueryResult } from "./query.ts";
import {
  DATASETS,
  geoTitles,
  isWijkBuurt,
  levelPrefix,
  membersOf,
  plainName,
  regioNames,
  resolveGeo,
  resolveGeos,
  tableFor,
  type DatasetName,
  type Geo,
  type Level,
} from "./regions.ts";
import { fromIdx, label, latestMonth, monthIdx, oneCategory, periods, resolvePeriodGroups } from "./selection.ts";
import { pushTo } from "../../lib/multimap.ts";
import { num, pctChange, round } from "../../lib/numbers.ts";
import { slug } from "../../lib/text.ts";

const JUNK = /niet in te delen|onbekend|buitenland/i;
const SOORT_CODE = /^\d+(\.\d+)*\s+/;
const VR_CODE = /^VR\d\d$/i;
const RE_HINT = /\(RE\)|^RE\d/i;

function src(t: string): { tabel: string; bron: string } {
  return { tabel: t, bron: portal(t) };
}

/** Partial month sums of a query, if any, onto an output object. */
function flagPartial(out: Record<string, unknown>, r: QueryResult): void {
  if (r.onvolledig) out.onvolledig = r.onvolledig;
}

/** Sort key for data rows: region, category, period. */
function cellOrder(a: Cell, b: Cell): number {
  return a.code.localeCompare(b.code) || (a.soortCode ?? "").localeCompare(b.soortCode ?? "") || a.periode.localeCompare(b.periode);
}

export interface DataInput {
  regions?: string | undefined;
  level?: Level | undefined;
  category?: string | undefined;
  period?: string | undefined;
  perInhabitant?: boolean | undefined;
  maxRows?: number | undefined;
}

/** misdrijven | overlast | opheldering | reactietijd for regions × categories × periods (one server call). */
export const dataTable = Effect.fn("politie.dataTable")(function* (ds: DatasetName, o: DataInput): PolFn<Record<string, unknown>> {
  const geos = yield* resolveGeos(o.regions, ds, o.level);
  const r = yield* query({ ds, geos, soort: o.category, periode: o.period, rates: !!o.perInhabitant, maxRows: o.maxRows });
  const out: Record<string, unknown> = src(r.table);
  if (r.bevolking) out.bevolking = r.bevolking;
  flagPartial(out, r);
  out.rijen = r.cells.sort(cellOrder);
  return out;
});

export interface SeriesInput {
  regions?: string | undefined;
  level?: Level | undefined;
  category?: string | undefined;
  perInhabitant?: boolean | undefined;
  dataset: DatasetName;
  topic?: string | undefined;
  maxRows?: number | undefined;
}

/** Yearly series (default the last 10 years) with % change per year; an incomplete current year is labelled. */
export const trend = Effect.fn("politie.trend")(function* (o: SeriesInput & { from?: string | undefined; to?: string | undefined }): PolFn<Record<string, unknown>> {
  const ds = o.dataset;
  const geos = yield* resolveGeos(o.regions, ds, o.level);
  const table = yield* fromPure(() => tableFor(ds, (geos[0] as Geo).kind, false));
  const [last, keys] = yield* Effect.all([latestMonth(table), periods(table)], { concurrency: "unbounded" });
  const ly = Number(last.slice(0, 4));
  // ten years by default, but never before the table's first year
  const first = Number((keys[0] ?? last).slice(0, 4));
  const van = o.from ?? String(Math.max(ly - 9, first));
  const tot = o.to ?? String(ly);
  const rates = !!o.perInhabitant;
  const r = yield* query({ ds, geos, soort: o.category, periode: `${van}..${tot}`, one: true, topic: o.topic, rates, maxRows: o.maxRows });
  const k = slug((yield* fromPure(() => pickTopic(r.topics, o.topic))).Title);
  const rk = `${k}_per_1000`;
  const series = new Map<string, Cell[]>();
  for (const c of r.cells) {
    // by code: two wijken can share a name ("Centrum" in Amsterdam and in Alkmaar)
    pushTo(series, `${c.code}|${c.soortCode ?? ""}`, c);
  }
  const reeksen = [...series.values()].map((cs) => {
    cs.sort((a, b) => a.periode.localeCompare(b.periode));
    const first = cs[0] as Cell;
    return {
      regio: first.regio,
      code: first.code,
      soort: first.soort,
      jaren: cs.map((c, i) => {
        const prev = cs[i - 1];
        const cur = num(rates ? c[rk] : c[k]);
        const before = prev ? num(rates ? prev[rk] : prev[k]) : null;
        return {
          jaar: c.periode,
          waarde: num(c[k]),
          ...(rates ? { inwoners: num(c.inwoners), per1000: num(c[rk]) } : {}),
          verschilPct: prev && !c.periode.includes("t/m") ? pctChange(cur, before) : null,
        };
      }),
    };
  });
  const out: Record<string, unknown> = { ...src(r.table), onderwerp: k };
  if (r.bevolking) out.bevolking = r.bevolking;
  flagPartial(out, r);
  out.reeksen = reeksen;
  out.let = "Een lopend jaar (t/m maand) is niet vergelijkbaar met hele jaren; gebruik politie_year_to_date.";
  return out;
});

/** One region × category of a year-to-date: the months summed now and a year earlier, and how many are known. */
interface YtdAgg {
  regio: string;
  code: string;
  soort?: string | undefined;
  soortCode?: string | undefined;
  nu: number | null;
  vorig: number | null;
  nuMonths: number;
  vorigMonths: number;
  inwoners: number | null;
}

/** Monthly cells → one aggregate per region × category (one pass). */
function ytdAggregate(cells: readonly Cell[], k: string, curSet: ReadonlySet<string>, rates: boolean): Map<string, YtdAgg> {
  const agg = new Map<string, YtdAgg>();
  for (const c of cells) {
    const id = `${c.code}|${c.soortCode ?? ""}`;
    let a = agg.get(id);
    if (!a) {
      a = { regio: c.regio, code: c.code, soort: c.soort, soortCode: c.soortCode, nu: null, vorig: null, nuMonths: 0, vorigMonths: 0, inwoners: null };
      agg.set(id, a);
    }
    const isCur = curSet.has(c.periode);
    if (rates && isCur) a.inwoners = num(c.inwoners);
    // a month without a value is unknown, not 0 (a merged gemeente has no months after the merger)
    const v = num(c[k]);
    if (v == null) continue;
    if (isCur) {
      a.nu = (a.nu ?? 0) + v;
      a.nuMonths++;
    } else {
      a.vorig = (a.vorig ?? 0) + v;
      a.vorigMonths++;
    }
  }
  return agg;
}

/** The output row: a change only when both sides have every month (2 months against 3 is no change). */
function ytdRow(a: YtdAgg, n: number, rates: boolean): Record<string, unknown> {
  const whole = a.nuMonths === n && a.vorigMonths === n;
  return {
    regio: a.regio,
    code: a.code,
    soort: a.soort,
    nu: a.nu,
    vorig: a.vorig,
    ...(rates ? { inwoners: a.inwoners, per1000: a.nu != null && a.inwoners ? round((1000 * a.nu) / a.inwoners, 2) : null } : {}),
    verschil: whole ? (a.nu as number) - (a.vorig as number) : null,
    verschilPct: whole ? pctChange(a.nu, a.vorig) : null,
  };
}

/** Sides known in some but not all months (unknown in every month is null, not partial). */
function ytdPartials(aggs: Iterable<YtdAgg>, n: number): string[] {
  const out: string[] = [];
  for (const a of aggs) {
    const what = `${a.regio} (${a.code})${a.soortCode ? ` ${a.soortCode}` : ""}`;
    if (a.nuMonths > 0 && a.nuMonths < n) out.push(`${what} nu: ${a.nuMonths} of ${n} months`);
    if (a.vorigMonths > 0 && a.vorigMonths < n) out.push(`${what} vorig: ${a.vorigMonths} of ${n} months`);
  }
  return out;
}

/** 2025MM03 → 2025-03 (period spec syntax). */
function dash(k: string): string {
  return k.replace("MM", "-");
}

/** Year-to-date (or rolling 12 months) vs the same months a year earlier. */
export const yearToDate = Effect.fn("politie.yearToDate")(function* (o: SeriesInput & { rolling?: boolean | undefined }): PolFn<Record<string, unknown>> {
  const ds = o.dataset;
  const geos = yield* resolveGeos(o.regions, ds, o.level);
  const last = yield* latestMonth(yield* fromPure(() => tableFor(ds, (geos[0] as Geo).kind, false)));
  const li = monthIdx(last);
  const n = o.rolling ? 12 : Number(last.slice(6));
  const cur = `${dash(fromIdx(li - n + 1))}..${dash(last)}`;
  const prev = `${dash(fromIdx(li - n - 11))}..${dash(fromIdx(li - 12))}`;
  const rates = !!o.perInhabitant;
  const r = yield* query({ ds, geos, soort: o.category, periode: `${prev},${cur}`, one: true, topic: o.topic, rates, maxRows: o.maxRows, collapsePeriods: true, fixed: ["periods"] });
  const main = yield* fromPure(() => pickTopic(r.topics, o.topic));
  if (main.Unit === "%") return yield* inputError("year_to_date sums months; pick a count topic, not a percentage", "Use topic 'totaal' (meldingen) or leave topic empty.");
  const curSet = new Set<string>();
  for (let i = 0; i < n; i++) curSet.add(label(fromIdx(li - n + 1 + i)));
  const k = slug(main.Title);
  const agg = ytdAggregate(r.cells, k, curSet, rates);
  const out: Record<string, unknown> = { ...src(r.table), onderwerp: k, periode: { nu: cur, vorig: prev, soort: o.rolling ? "rollend 12 maanden" : "jaar tot nu toe" } };
  const partial = ytdPartials(agg.values(), n);
  if (partial.length) out.onvolledig = partial;
  out.rijen = [...agg.values()].map((a) => ytdRow(a, n, rates));
  return out;
});

/** Categories of one region ranked, with their share of the total, per period. */
export const breakdown = Effect.fn("politie.breakdown")(function* (o: { region?: string | undefined; level?: Level | undefined; period?: string | undefined; top: number; dataset: DatasetName; topic?: string | undefined }): PolFn<Record<string, unknown>> {
  const ds = o.dataset;
  const D = DATASETS[ds];
  if (!D.totaal) return yield* inputError(`dataset ${ds} has no categories`, "Use dataset misdrijven, overlast or opheldering.");
  const geos = yield* resolveGeos(o.region, ds, o.level);
  if (geos.length > 1) return yield* inputError("breakdown takes one region", "Call it once per region.");
  const r = yield* query({ ds, geos, soort: "alle", periode: o.period, one: true, topic: o.topic, fixed: ["categories"] });
  const k = slug((yield* fromPure(() => pickTopic(r.topics, o.topic))).Title);
  const byPer = new Map<string, Cell[]>();
  for (const c of r.cells) pushTo(byPer, c.periode, c);
  const perioden = [...byPer].map(([periode, cs]) => {
    let tot: number | null = null;
    const items: Cell[] = [];
    for (const c of cs) {
      if (c.soortCode === D.totaal) tot = num(c[k]);
      else items.push(c);
    }
    items.sort((a, b) => (num(b[k]) ?? -1) - (num(a[k]) ?? -1));
    return {
      periode,
      totaal: tot,
      soorten: items.slice(0, o.top).map((c) => {
        const v = num(c[k]);
        return { code: c.soortCode ?? null, soort: c.soort ?? null, waarde: v, aandeelPct: tot && v != null ? round((100 * v) / tot, 1) : null };
      }),
    };
  });
  return { ...src(r.table), regio: plainName((geos[0] as Geo).naam), onderwerp: k, perioden };
});

export interface AreaInput {
  dataset: DatasetName;
  level: Level;
  within?: string | undefined;
  category?: string | undefined;
  period?: string | undefined;
  compareTo?: string | undefined;
  perInhabitant?: boolean | undefined;
  minInhabitants?: number | undefined;
  minBase: number;
  topic?: string | undefined;
}

/** One period side of an area: summed counts, or for a % its summed counts (num/den). */
interface Side {
  sum: number;
  cells: number;
  num: number;
  den: number;
  missing: boolean;
  /** Period groups with a complete number. */
  known: number;
  /** Any number at all. */
  valued: boolean;
  inw: number | null;
}

interface Area {
  regio: string;
  code: string;
  nu?: Side;
  vorig?: Side;
}

export interface AreaRow {
  regio: string;
  code: string;
  nu: number;
  /** For a %: the summed base (meldingen, misdrijven) it is a share of. */
  basis?: number | null;
  vorig?: number | null;
  inwoners?: number | null;
  per1000?: number | null;
  per1000Vorig?: number | null;
  verschil?: number | null;
  verschilPct?: number | null;
  gemeente?: string | null;
}

/** Default minimum inhabitants for a per-1000 rate by level (wijk/buurt 500, gemeente 5000); others 0. Same values as cbs/rates.ts DEFAULT_MIN, which is not exported (cbs is off limits here), so kept separate. */
const MIN_INHABITANTS: Readonly<Record<string, number>> = { WK: 500, BU: 500, GM: 5000 };

/** The areas to compare: every area of the level, or those inside `within`. */
interface AreaScope {
  niveau: string;
  wb: boolean;
  /** Geo code prefix: the level, or a gemeente's wijken/buurten (WK0363). */
  prefix: string | undefined;
  /** Member gemeenten of a provincie/eenheid/landsdeel/VR, instead of a prefix. */
  geos: Geo[] | undefined;
}

/** Gemeenten (with names) of a provincie, eenheid or landsdeel by name or code, or of a VRxx code. */
const memberGemeenten = Effect.fn("politie.memberGemeenten")(function* (inArg: string): PolFn<Geo[]> {
  const parent = VR_CODE.test(inArg) ? inArg.toUpperCase() : (yield* resolveGeo(inArg, "misdrijven", RE_HINT.test(inArg) ? "RE" : undefined)).code;
  const [ms, names] = yield* Effect.all([membersOf(parent), regioNames()], { concurrency: "unbounded" });
  return ms.map((gm) => ({ code: gm, naam: names.get(gm) ?? gm, kind: "GM" }));
});

const areaScope = Effect.fn("politie.areaScope")(function* (o: AreaInput): PolFn<AreaScope> {
  const niveau = levelPrefix(o.level) as string;
  const wb = isWijkBuurt(niveau);
  const inArg = o.within?.trim();
  if (!inArg) return { niveau, wb, prefix: niveau, geos: undefined };
  if (wb) return { niveau, wb, prefix: niveau + (yield* resolveGeo(inArg, "misdrijven", "GM")).code.slice(2), geos: undefined };
  if (niveau === "GM") return { niveau, wb, prefix: undefined, geos: yield* memberGemeenten(inArg) };
  return yield* inputError("within works with level gemeente (in a provincie, eenheid, landsdeel or VRxx) or wijk/buurt (in a gemeente)", "Drop within, or change the level.");
});

/** The topic, the category, how it combines over periods, and the periods asked for. */
interface AreaPlan {
  /** The one category compared (null: the table has no categories, as reactietijd). */
  cat: DimItem | null;
  isPct: boolean;
  /** The counts behind a % (combined as 100·Σnum/Σden); undefined for counts and for % without known counts. */
  parts: PctParts | undefined;
  rates: boolean;
  per: string;
  vs: string | undefined;
}

/** A % without known counts can only be ranked per single period: refuse a period or compareTo spanning several. */
const assertSinglePeriods = Effect.fn("politie.assertSinglePeriods")(function* (t0: string, main: Prop, per: string, vs: string | undefined): PolFn<void> {
  const [a, b] = yield* Effect.all([resolvePeriodGroups(t0, per), vs ? resolvePeriodGroups(t0, vs) : Effect.succeed(undefined)], { concurrency: "unbounded" });
  if (a.size > 1 || (b && b.size > 1))
    return yield* inputError(`${slug(main.Title)} is a percentage that can't be combined over several periods`, "Give one period (e.g. 2025 or 2025-03) for period and for compareTo.");
});

/**
 * Areas are compared on one number: one category, resolved before fetching. Several (a prefix, a fragment, a list,
 * or the total with its sub-types for 'alle') would be summed per area into a count of nothing in particular.
 */
const areaCategory = Effect.fn("politie.areaCategory")(function* (t: string, ds: DatasetName, spec: string | undefined): PolFn<DimItem | null> {
  const ck = yield* catKey(t);
  if (!ck) return null;
  const items = yield* dim(t, ck);
  return yield* fromPure(() => oneCategory(items, spec, DATASETS[ds].totaal ?? "0.0.0"));
});

const areaPlan = Effect.fn("politie.areaPlan")(function* (o: AreaInput, niveau: string): PolFn<AreaPlan> {
  const t0 = yield* fromPure(() => tableFor(o.dataset, niveau, false));
  const mainTopic = Effect.flatMap(topics(t0), (tps) => fromPure(() => pickTopic(tps, o.topic)));
  const [main, cat] = yield* Effect.all([mainTopic, areaCategory(t0, o.dataset, o.category)], { concurrency: "unbounded" });
  const isPct = main.Unit === "%";
  // a % over several periods is the share of the summed counts (100·Σnum/Σden); a % without known counts can only
  // be ranked per single period
  const parts: PctParts | undefined = isPct ? pctParts(slug(main.Title)) : undefined;
  const rates = !!o.perInhabitant && !isPct;
  if (rates && niveau === "WP") return yield* inputError("no population for woonplaatsen", "Use level gemeente, wijk or buurt for per-inwoner rates.");
  const vs = o.compareTo?.trim() || undefined;
  const per = o.period?.trim() || "laatste";
  if (isPct && !parts) yield* assertSinglePeriods(t0, main, per, vs);
  return { cat, isPct, parts, rates, per, vs };
});

/** Distinct period labels of the cells, sorted. */
function sortedPeriods(cells: readonly Cell[]): string[] {
  const s = new Set<string>();
  for (const c of cells) s.add(c.periode);
  return [...s].sort();
}

interface CollectContext {
  k: string;
  parts: PctParts | undefined;
  vs: string | undefined;
  /** Labels of each side; a label can be on both (overlapping periods). */
  curLabs: Set<string>;
  prevLabs: Set<string>;
  rates: boolean;
  /** Per cell the topics known in only some of its months (QueryResult.partial). */
  partial?: ReadonlyMap<Cell, ReadonlySet<string>> | undefined;
}

/** The side (nu or vorig) of an area a cell adds to, created on first use. */
function sideOf(g: Area, cur: boolean): Side {
  const existing = cur ? g.nu : g.vorig;
  if (existing) return existing;
  const side: Side = { sum: 0, cells: 0, num: 0, den: 0, missing: false, known: 0, valued: false, inw: null };
  if (cur) g.nu = side;
  else g.vorig = side;
  return side;
}

/** True when both counts of the cell are known over all its months. */
function addParts(side: Side, c: Cell, parts: PctParts, partial: ReadonlySet<string> | undefined): boolean {
  const a = num(c[parts.num]);
  const d = num(c[parts.den]);
  if (a != null || d != null) side.valued = true;
  // one unknown month makes the combined share unknown, also inside a summed cell (its counts cover other months)
  if (a == null || d == null || partial?.has(parts.num) || partial?.has(parts.den)) {
    side.missing = true;
    return false;
  }
  side.num += a;
  side.den += d;
  return true;
}

function addToSide(side: Side, c: Cell, v: number | null, x: CollectContext): void {
  side.cells++;
  side.sum += v ?? 0;
  if (v != null) side.valued = true;
  const partial = x.partial?.get(c);
  const complete = x.parts ? addParts(side, c, x.parts, partial) : v != null && !partial?.has(x.k);
  if (complete) side.known++;
  if (x.rates) side.inw = num(c.inwoners);
}

/** Cells → one Area per code, summed per side (the periods, or the compareTo periods); junk areas dropped. */
export function collectAreas(cells: readonly Cell[], x: CollectContext): Map<string, Area> {
  const byGeo = new Map<string, Area>();
  for (const c of cells) {
    const v = num(c[x.k]);
    if (JUNK.test(c.regio)) continue;
    let g = byGeo.get(c.code);
    if (!g) {
      g = { regio: c.regio, code: c.code };
      byGeo.set(c.code, g);
    }
    // the area is known even without a number: it is listed as incomplete, not dropped
    if (v == null && !x.parts) continue;
    if (!x.vs || x.curLabs.has(c.periode)) addToSide(sideOf(g, true), c, v, x);
    if (x.vs && x.prevLabs.has(c.periode)) addToSide(sideOf(g, false), c, v, x);
  }
  return byGeo;
}

/** A side without numbers, or with numbers for some of its months only: its sum is not the period's. */
function unfinished(side: Side | undefined, groups: number): boolean {
  return !side?.valued || side.known < groups;
}

/** An area that can't be compared or ranked (compareTo: on either side). */
function incompleteArea(g: Area, sides: { cur: Set<string>; prev: Set<string> }, vs: string | undefined): boolean {
  return unfinished(g.nu, sides.cur.size) || (!!vs && unfinished(g.vorig, sides.prev.size));
}

/** Most incomplete areas listed by name; the rest are counted. */
const MAX_INCOMPLETE = 20;

function areaNames(list: readonly Area[]): string[] {
  const out = list.slice(0, MAX_INCOMPLETE).map((g) => (g.regio === g.code ? g.code : `${g.regio} (${g.code})`));
  if (list.length > MAX_INCOMPLETE) out.push(`… en ${list.length - MAX_INCOMPLETE} andere`);
  return out;
}

/** The value of one side: the sum of counts; for a % one cell's own value, several cells' share of summed counts. */
export function sideValue(sd: Side | undefined, isPct: boolean, parts: PctParts | undefined): number | null {
  if (!sd) return null;
  if (!isPct) return sd.sum;
  if (sd.cells === 1 && !parts) return sd.sum;
  if (!parts || sd.missing) return null;
  return pctFrom(sd.num, sd.den, parts.decimals);
}

function rate(n: number | null, inw: number | null | undefined): number | null {
  return n == null || !inw ? null : round((1000 * n) / inw, 2);
}

interface RowContext {
  isPct: boolean;
  parts: PctParts | undefined;
  rates: boolean;
  vs: string | undefined;
  /** minBase. */
  min: number;
  /** Inhabitants an area needs for a per-1000 rate (at least 1). */
  floor: number;
  /** Keep areas below the floor (maps: rate null) instead of dropping them (rankings). */
  keepSmall: boolean;
}

/** One area's numbers: its value now and before, inhabitants, and whether it reaches the inhabitants floor. */
interface AreaNumbers {
  nu: number;
  vorig: number | null;
  inw: number | null;
  big: boolean;
}

/** The base a compareTo side must reach (minBase): its summed counts for a %, else its value. */
function sideBase(sd: Side | undefined, value: number | null, parts: PctParts | undefined): number {
  return parts ? (sd?.den ?? 0) : (value ?? 0);
}

/** A % of few meldingen/misdrijven is noise: the summed base must reach minBase. */
function thinBase(sd: Side | undefined, x: RowContext): boolean {
  return !!x.parts && (sd?.den ?? 0) < x.min;
}

function addRateFields(row: AreaRow, g: Area, v: AreaNumbers, vs: string | undefined): void {
  row.inwoners = v.inw;
  row.per1000 = v.big ? rate(v.nu, v.inw) : null;
  if (vs) row.per1000Vorig = v.big ? rate(v.vorig, g.vorig?.inw) : null;
}

function addChangeFields(row: AreaRow, v: AreaNumbers, x: RowContext): void {
  row.verschil = v.vorig == null ? null : round(v.nu - v.vorig, x.isPct ? 1 : 0);
  row.verschilPct = x.rates ? pctChange(row.per1000, row.per1000Vorig) : pctChange(v.nu, v.vorig);
}

/** The output row (field order is the output order). */
function buildRow(g: Area, v: AreaNumbers, x: RowContext): AreaRow {
  const row: AreaRow = { regio: g.regio, code: g.code, nu: v.nu };
  if (x.parts) row.basis = g.nu?.den ?? null;
  if (x.vs) row.vorig = v.vorig;
  if (x.rates) addRateFields(row, g, v, x.vs);
  if (x.vs) addChangeFields(row, v, x);
  return row;
}

/** An area's row, or undefined when it has no value or is too small (base, or inhabitants in a ranking). */
export function areaRow(g: Area, x: RowContext): AreaRow | undefined {
  const nu = sideValue(g.nu, x.isPct, x.parts);
  if (nu == null || thinBase(g.nu, x)) return undefined;
  const inw = g.nu?.inw ?? null;
  const big = (inw ?? 0) >= x.floor;
  if (x.rates && !x.keepSmall && !big) return undefined;
  const vorig = sideValue(g.vorig, x.isPct, x.parts);
  // with compareTo both periods must reach minBase
  if (x.vs && sideBase(g.vorig, vorig, x.parts) < x.min) return undefined;
  return buildRow(g, { nu, vorig, inw, big }, x);
}

interface AreaValues {
  r: QueryResult;
  k: string;
  cat: DimItem | null;
  niveau: string;
  prefix: string | undefined;
  isPct: boolean;
  parts: PctParts | undefined;
  rates: boolean;
  min: number;
  minInw: number;
  /** The periods of the output: nu and vorig with compareTo. */
  periode: string[] | { nu: string[]; vorig: string[] };
  list: AreaRow[];
  /** Areas left out because some months are unknown. */
  incomplete: Area[];
  vs: string | undefined;
}

/** Values per area for one level (optionally inside a gemeente/provincie/eenheid/landsdeel/VR), for rankings and maps. */
const areaValues = Effect.fn("politie.areaValues")(function* (o: AreaInput, keepSmall: boolean): PolFn<AreaValues> {
  const { niveau, wb, prefix, geos } = yield* areaScope(o);
  const { cat, isPct, parts, rates, per, vs } = yield* areaPlan(o, niveau);
  const sides = yield* planSides(o.dataset, niveau, per, vs);
  const r = yield* query({
    ds: o.dataset,
    ...(prefix ? { prefix } : {}),
    ...(geos ? { geos } : {}),
    soort: cat?.Key,
    periode: vs ? `${per},${vs}` : per,
    groups: sides.groups,
    one: true,
    topic: o.topic,
    titles: !wb,
    rates,
    // the areas are those of the level, or of the area named in `within`
    fixed: ["regions"],
    ...(vs ? { compared: [sides.cur, sides.prev] } : {}),
  });
  const k = slug((yield* fromPure(() => pickTopic(r.topics, o.topic))).Title);
  const min = o.minBase;
  const minInw = o.minInhabitants ?? MIN_INHABITANTS[niveau] ?? 0;
  const periode = vs ? { nu: [...sides.cur].sort(), vorig: [...sides.prev].sort() } : sortedPeriods(r.cells);
  const byGeo = collectAreas(r.cells, { k, parts, vs, curLabs: sides.cur, prevLabs: sides.prev, rates, partial: r.partial });
  // rankings drop small areas (rates on a few hundred inhabitants are noise); maps keep them with rate null
  const x: RowContext = { isPct, parts, rates, vs, min, floor: Math.max(minInw, 1), keepSmall };
  const list: AreaRow[] = [];
  const incomplete: Area[] = [];
  for (const g of byGeo.values()) {
    if (incompleteArea(g, sides, vs)) {
      incomplete.push(g);
      continue;
    }
    const row = areaRow(g, x);
    if (row) list.push(row);
  }
  return { r, k, cat, niveau, prefix, isPct, parts, rates, min, minInw, periode, list, incomplete, vs };
});

/** Titles (+ gemeente) for wijk/buurt rows, fetched only for the rows shown. */
const nameWB = Effect.fn("politie.nameWB")(function* (table: string, rowsOut: { regio: string; code: string; gemeente?: string | null }[]): PolFn<void> {
  const [tt, gm] = yield* Effect.all([
    geoTitles(
      table,
      rowsOut.map((g) => g.code),
    ),
    regioNames(),
  ], { concurrency: "unbounded" });
  for (const g of rowsOut) {
    g.regio = tt.get(g.code) ?? g.code;
    g.gemeente = gm.get(`GM${g.code.slice(2, 6)}`) ?? null;
  }
});

const INCOMPLETE_NOTE = "Gebieden in onvolledig missen cijfers voor (een deel van) een periode en zijn niet gerangschikt.";

/** What a reader of the ranking has to know. */
function rankingNote(a: AreaValues): string {
  const lets = a.incomplete.length ? [INCOMPLETE_NOTE] : [];
  if (!a.isPct && !a.rates) lets.push("Absolute aantallen: grote gebieden staan bovenaan. Gebruik perInhabitant voor een eerlijke vergelijking.");
  return lets.join(" ");
}

/** Top/bottom areas by count, per-1000 rate, or change vs another period. */
export const ranking = Effect.fn("politie.ranking")(function* (o: AreaInput & { ascending?: boolean | undefined; top: number }): PolFn<Record<string, unknown>> {
  const a = yield* areaValues(o, false);
  const key = a.vs ? "verschilPct" : a.rates ? "per1000" : "nu";
  const sign = o.ascending ? 1 : -1;
  // one precomputed numeric key per row, then one sort
  const keyed = a.list.map((g) => ({ g, v: (g[key as keyof AreaRow] as number | null | undefined) ?? null }));
  // rows without a value go last in both directions
  keyed.sort((x, y) => {
    if (x.v === null || y.v === null) return x.v === null ? (y.v === null ? 0 : 1) : -1;
    return sign * (x.v - y.v);
  });
  const shown = keyed.slice(0, o.top).map((x) => x.g);
  if (isWijkBuurt(a.niveau)) yield* nameWB(a.r.table, [...shown, ...a.incomplete.slice(0, MAX_INCOMPLETE)]);
  const out: Record<string, unknown> = {
    ...src(a.r.table),
    onderwerp: a.rates ? `${a.k} per 1000 inwoners` : a.k,
    niveau: a.niveau,
  };
  const filter = a.prefix ?? o.within;
  if (filter) out.filter = filter;
  out.periode = a.periode;
  if (a.cat) out.soort = a.cat.Title;
  out.aantalGebieden = a.list.length;
  if (a.vs || a.parts) out.minimumBasis = a.min;
  if (a.incomplete.length) out.onvolledig = areaNames(a.incomplete);
  if (a.rates) {
    out.minimumInwoners = a.minInw;
    out.bevolking = a.r.bevolking;
  }
  out.ranking = shown.map((g, i) => ({ rang: i + 1, ...g }));
  const note = rankingNote(a);
  if (note) out.let = note;
  return out;
});

export interface GeoJsonInput extends AreaInput {
  maxFeatures: number;
  precision: number;
}

/** Levels PDOK has boundaries for. */
const MAP_LEVELS: ReadonlySet<Level> = new Set<Level>(["gemeente", "provincie", "landsdeel", "wijk", "buurt"]);

function assertMapLevel(o: GeoJsonInput): void {
  if ((o.level === "wijk" || o.level === "buurt") && !o.within?.trim())
    throw inputError("wijk/buurt maps need within: '<gemeente>'", "E.g. level buurt, within Amsterdam.");
  if (!MAP_LEVELS.has(o.level)) throw inputError(`no boundaries for level ${o.level}`, "GeoJSON levels: gemeente, provincie, landsdeel, wijk, buurt.");
}

type Metric = "per1000" | "nu";
type Feat = { type: "Feature"; geometry: Geometry | null; properties: Record<string, unknown>; v: number };

/** Feature properties: the value, and per 1000 inwoners / the earlier period when asked for. */
function featureProps(f: { code: string; naam: string }, v: AreaRow | undefined, a: AreaValues): Record<string, unknown> {
  const props: Record<string, unknown> = { code: f.code, naam: f.naam, waarde: v?.nu ?? null };
  if (a.rates) {
    props.inwoners = v?.inwoners ?? null;
    props.per1000 = v?.per1000 ?? null;
  }
  if (a.vs) {
    props.vorig = v?.vorig ?? null;
    props.verschilPct = v?.verschilPct ?? null;
  }
  return props;
}

/** Boundaries joined to the area values (by code), each with its metric value as the sort key for capping. */
function mapFeatures(bounds: readonly Boundary[], a: AreaValues, metric: Metric, within: boolean): Feat[] {
  const byCode = new Map<string, AreaRow>();
  for (const g of a.list) byCode.set(g.code, g);
  // gemeenten within a provincie/eenheid/…: the boundaries are national, keep only the members
  const onlyListed = within && a.niveau === "GM";
  const unfinishedCodes = new Set(a.incomplete.map((g) => g.code));
  const feats: Feat[] = [];
  for (const f of bounds) {
    if (onlyListed && !byCode.has(f.code) && !unfinishedCodes.has(f.code)) continue;
    const v = byCode.get(f.code);
    const m = v ? (v[metric] as number | null | undefined) : null;
    feats.push({ type: "Feature", geometry: f.geometry, properties: featureProps(f, v, a), v: m ?? Number.NEGATIVE_INFINITY });
  }
  return feats;
}

/**
 * Choropleth-ready GeoJSON: PDOK boundaries + values (absolute and, with perInhabitant, per 1000 inwoners). Bounded:
 * coordinates rounded to `precision` decimals with near-duplicate vertices dropped, at most `maxFeatures` features
 * (the highest values first when capped).
 */
export const geojson = Effect.fn("politie.geojson")(function* (o: GeoJsonInput): PolFn<Record<string, unknown>> {
  yield* fromPure(() => assertMapLevel(o));
  const a = yield* areaValues(o, true);
  const gm = isWijkBuurt(a.niveau) ? `GM${(a.prefix ?? "").slice(2, 6)}` : undefined;
  const b = yield* boundaries(a.niveau, gm, o.precision);
  const metric: Metric = a.rates ? "per1000" : "nu";
  const feats = mapFeatures(b.feats, a, metric, !!o.within?.trim());
  const total = feats.length;
  const capped = total > o.maxFeatures;
  const chosen = capped ? [...feats].sort((x, y) => y.v - x.v).slice(0, o.maxFeatures) : feats;
  let zonderWaarde = 0;
  const features = chosen.map((f) => {
    if (f.properties.waarde == null) zonderWaarde++;
    return { type: f.type, geometry: f.geometry, properties: f.properties };
  });
  const metadata: Record<string, unknown> = {
    tabel: a.r.table,
    bron: portal(a.r.table),
    grenzen: b.bron,
    onderwerp: a.k,
    soort: a.cat?.Title,
    periode: a.periode,
    niveau: a.niveau,
    features: features.length,
    featuresTotaal: total,
    zonderWaarde,
    precisie: o.precision,
  };
  const lets = capped ? [`Afgekapt: de ${o.maxFeatures} gebieden met de hoogste ${metric} van ${total}. Verhoog maxFeatures of gebruik within.`] : [];
  if (a.incomplete.length) {
    metadata.onvolledig = areaNames(a.incomplete);
    lets.push(INCOMPLETE_NOTE);
  }
  if (lets.length) metadata.let = lets.join(" ");
  if (a.rates) {
    metadata.bevolking = a.r.bevolking;
    metadata.minimumInwonersVoorPer1000 = a.minInw;
  }
  return { type: "FeatureCollection", metadata, features };
});

/** One area's crimes over the 12 months: unknown (not 0) without a number, and a note when months are missing. */
function sum12(cells: readonly Cell[], code: string, months: number): { area: Record<string, unknown>; note?: string } {
  let n = 0;
  let known = 0;
  let first: Cell | undefined;
  for (const c of cells) {
    if (c.code !== code) continue;
    first ??= c;
    const v = num(c.geregistreerde_misdrijven);
    if (v == null) continue;
    n += v;
    known++;
  }
  const inw = first ? num(first.inwoners) : null;
  const total = known ? n : null;
  const area = { regio: first?.regio ?? null, code, misdrijven12m: total, inwoners: inw, per1000: total != null && inw ? round((1000 * total) / inw, 1) : null };
  if (known === months && known) return { area };
  return { area, note: known ? `${code}: ${known} van ${months} maanden.` : `${code}: geen cijfers in deze 12 maanden.` };
}

/** One-stop safety profile for an address or buurt: buurt vs wijk vs gemeente per 1000 (same 12 months), top types, overlast, wijkagent. */
export const profile = Effect.fn("politie.profile")(function* (location: string): PolFn<Record<string, unknown>> {
  const loc = yield* locate(location);
  const bu = loc.buurt?.startsWith("BU") ? loc.buurt : null;
  if (!bu) return yield* inputError(`no buurt for "${loc.naam}" (type ${loc.type})`, "Give an address, postcode (+ huisnummer) or a BU code.");
  const wk = loc.wijk ?? `WK${bu.slice(2, 8)}`;
  const gm = `GM${bu.slice(2, 6)}`;
  const lastYear = String(new Date(yield* Clock.currentTimeMillis).getFullYear() - 1);
  // the wijk/buurt table (47022) lags a month behind 47013: take the gemeente over exactly the same 12 months
  const [wbNow, soorten, overlast, ag] = yield* Effect.all([
    query({ ds: "misdrijven", geos: [{ code: bu, naam: "", kind: "BU" }, { code: wk, naam: "", kind: "WK" }], periode: "laatste:12", one: true, rates: true }),
    query({ ds: "misdrijven", geos: [{ code: bu, naam: "", kind: "BU" }], soort: "alle", periode: lastYear, one: true }),
    query({ ds: "overlast", geos: [{ code: bu, naam: "", kind: "BU" }], soort: "alle", periode: lastYear, one: true }),
    // the wijkagent is a bonus: a failure costs only that part, and is no "none"
    Effect.orElseSucceed(agentsNear(loc), () => null),
  ], { concurrency: 4 });
  const ms = sortedPeriods(wbNow.cells);
  const span = `${ms[0] ?? ""}..${ms[ms.length - 1] ?? ""}`;
  const gmNow = yield* query({ ds: "misdrijven", geos: [{ code: gm, naam: "", kind: "GM" }], periode: span, one: true, rates: true });

  function top5(cells: Cell[], k: string): Record<string, unknown> {
    let tot: number | null = null;
    const items: { soort: string; aantal: number }[] = [];
    for (const c of cells) {
      const v = num(c[k]);
      if (c.soortCode === "0.0.0") tot = v;
      else if (v) items.push({ soort: (c.soort ?? "").replace(SOORT_CODE, ""), aantal: v });
    }
    items.sort((x, y) => y.aantal - x.aantal);
    return { periode: cells[0]?.periode ?? null, totaal: tot, top: items.slice(0, 5) };
  }
  const months = [sum12(wbNow.cells, bu, ms.length), sum12(wbNow.cells, wk, ms.length), sum12(gmNow.cells, gm, ms.length)];
  const areas = months.map((m) => m.area);
  const buInw = areas[0]?.inwoners as number | null;
  const out: Record<string, unknown> = { locatie: loc.naam, ...(loc.benadering ? { benadering: true } : {}), periode12m: span, vergelijking: areas };
  const lets = months.flatMap((m) => (m.note ? [m.note] : []));
  if (buInw != null && buInw < 500) lets.push("Weinig inwoners in deze buurt: per-1000 cijfers zijn instabiel (winkel-/uitgaansgebied?).");
  if (!ag) lets.push("De wijkagenten konden niet worden opgehaald; probeer politie_community_officer.");
  if (lets.length) out.let = lets.join(" ");
  out.misdrijvenBuurt = top5(soorten.cells, "geregistreerde_misdrijven");
  out.overlastBuurt = top5(overlast.cells, "geregistreerde_overlast");
  out.wijkagenten = ag && ag.filter((w) => responsible(w, loc)).map((w) => ({ naam: w.naam ?? null, werkgebied: w.werkgebied ?? null, url: w.url ?? null }));
  out.bronnen = [portal(wbNow.table), portal(gmNow.table), portal(soorten.table), portal(overlast.table), ...(wbNow.bevolking ?? []), ...(gmNow.bevolking ?? []), "https://api.politie.nl/v4/wijkagenten"];
  return out;
});
