/**
 * Demographic shortcuts on fixed tables: population by age band / sex (03759ned), age pyramids, herkomst
 * (85458NED), population change components (37259ned) and immigration by country of birth / nationality
 * (85468NED / 85451NED). Each one is a single data request; only what the API can't do is combined client-side
 * (age bands from single years, shares, saldo's).
 */
import { Effect } from "effect";
import { fromPure, inputError, UpstreamError } from "../../core/errors.ts";
import { SOURCE_ID } from "./http.ts";
import { getCodes, getMeta, gewijzigdOf, type MetaError, type MetaServices } from "./meta.ts";
import { applyCompare, checkSortBy, comparePeriods, runCompare, type ComparePeriods } from "./compare.ts";
import { isTime } from "./select.ts";
import { buildQuery, column, MAX_ROWS, planWithin, rowsWithout, run } from "./query.ts";
import { geoSel, type GeoInput } from "./regions.ts";
import type { Cell, CodeList, Measure, Query, Result, Row } from "./types.ts";
import { num, pct, round } from "../../lib/numbers.ts";
import { norm } from "../../lib/text.ts";
import { pushTo } from "../../lib/multimap.ts";
import { T_BEV } from "./tables.ts";
import { addNote, rankOn, vastCode, vastTitle, withoutKeys } from "./util.ts";

/** Bevolking; herkomstland, geboorteland, leeftijd, regio, 1 januari. */
export const T_HERKOMST = "85458NED";
/** Bevolkingsontwikkeling; levend geborenen, overledenen en migratie per regio. */
export const T_ONTW = "37259ned";
/** Immigratie en emigratie; geslacht, leeftijd, geboorteland, regio. */
export const T_IMMI = "85468NED";
/** Immi- en emigratie; geslacht, leeftijd, nationaliteit, regio. */
export const T_IMMI_NAT = "85451NED";

const SEX: ReadonlyMap<string, string> = new Map(Object.entries({
  m: "3000",
  man: "3000",
  mannen: "3000",
  men: "3000",
  v: "4000",
  vrouw: "4000",
  vrouwen: "4000",
  women: "4000",
  t: "T001038",
  totaal: "T001038",
  total: "T001038",
  alle: "3000,4000",
  beide: "3000,4000",
  both: "3000,4000",
}));
const SINGLE_AGE = /^(\d+) jaar( of ouder)?$/;
/** `0-14` and `0 t/m 14` are inclusive; `0 tot 15` is the CBS convention for 0 up to (not including) 15. */
const BAND = /^(\d+)\s*(-|tot|t\/m)\s*(\d+)$|^(\d+)\s*\+$/i;
const BAND_SPEC = /\d\s*(-|\+|tot\b|t\/m)/i;
/** Top level of the herkomst hierarchy: totals, Nederland, Europa excl. NL, buiten Europa + the biggest groups. */
const HERKOMST_TOP = /^(T001040|1012600|2012605|H007933|H008859)$/;
/** Whole words only: "Nederlands-Nieuw-Guinea" is a country under Oceanië, not the top-level "Nederland". */
const COUNTRY_TOP = /^(Totaal|Nederland|Totaal buiten Nederland|Afrika|Amerika|Azië|Europa|Oceanië)(?![\p{L}\p{N}-])/u;
const ALL_CODES = /^(\*|alle|all)$/i;
const MIGRATIE_DEFAULT = "M000352,M000167,M000168,M003485_1,M003485_2,M004453,D000128_2,M000134_2,M000315,M000101_2,M000101_3";

/** `m`/`v`/`alle`/`totaal` (or codes) → Geslacht selection. */
export function sexSel(s: string | undefined): string | undefined {
  if (!s?.trim()) return undefined;
  return SEX.get(norm(s)) ?? s;
}

/** `countries: "*"` means every code, like `detail`: never "T001040,*" (no code is called "*"). */
function isAll(s: string | undefined): boolean {
  return !!s && ALL_CODES.test(s.trim());
}

export interface Band {
  label: string;
  ids: string[];
  /** Lowest and highest age (Infinity for an open band like 65+); set by ageBands. */
  lo?: number;
  hi?: number;
}

/**
 * An open class that the single years overlap ("95 jaar of ouder" next to 95…104): 03759ned has single years only up
 * to 94 for 1988–2014, and this class instead. `high`: the codes it stands for (single years ≥ lo and the top class).
 */
export interface OpenClass {
  id: string;
  lo: number;
  high: ReadonlySet<string>;
}

interface SingleAge {
  id: string;
  age: number;
  plus: boolean;
}

/**
 * Age ranges "0-17,18-64,65+" against single-year codes ("0 jaar" … "105 jaar of ouder"). A band asked twice, also
 * spelled differently ("65+,65+", "0-14,0 tot 15"), is one band: as two it would add every age twice.
 */
export function ageBands(cl: CodeList, spec: string): Band[] {
  const usable = singleAges(cl);
  const out: Band[] = [];
  const seen = new Set<string>();
  // bands × ages: a handful of bands over ~107 age codes
  for (const b of spec.split(",")) {
    const band = parseBand(b, usable);
    if (seen.has(band.label)) continue;
    seen.add(band.label);
    out.push(band);
  }
  return out;
}

/** Single-year codes, without open-ended codes that overlap the single years ("95 jaar of ouder" next to 95…104). */
function singleAges(cl: CodeList): SingleAge[] {
  const single: SingleAge[] = [];
  let maxSingle = -1;
  for (const c of cl.codes) {
    const m = c.title.match(SINGLE_AGE);
    if (!m) continue;
    const age = Number(m[1]);
    const plus = !!m[2];
    single.push({ id: c.id, age, plus });
    if (!plus && age > maxSingle) maxSingle = age;
  }
  // "95 jaar of ouder" next to 95…104 + "105 jaar of ouder" would double count
  return single.filter((x) => !x.plus || x.age > maxSingle);
}

/** One band ("0-17", "0 tot 18", "0 t/m 17", "65+") → its label and single-year codes. */
function parseBand(b: string, usable: readonly SingleAge[]): Band {
  const m = b.trim().match(BAND);
  if (!m) throw inputError(`age band "${b}" not understood`, "Use bands like 0-17, 18-64, 65+ or 0 tot 18 (= 0-17).");
  const lo = Number(m[1] ?? m[4]);
  const open = m[4] != null;
  const hi = open ? Infinity : m[2]?.toLowerCase() === "tot" ? Number(m[3]) - 1 : Number(m[3]);
  if (hi < lo) throw inputError(`age band "${b.trim()}" is empty`, "`tot` excludes the upper age (0 tot 15 = 0-14); `-` and `t/m` include it.");
  const ids = usable.filter((x) => x.age >= lo && (x.age <= hi || (x.plus && open))).map((x) => x.id);
  if (!ids.length) throw inputError(`no single-year ages for band ${b}`);
  return { label: open ? `${lo}+` : `${lo}-${hi}`, ids, lo, hi };
}

/** The open class the single years overlap (95+), with the codes it replaces; undefined when the list has none. */
export function overlapOpen(cl: CodeList): OpenClass | undefined {
  let maxSingle = -1;
  const all: SingleAge[] = [];
  for (const c of cl.codes) {
    const m = c.title.match(SINGLE_AGE);
    if (!m) continue;
    const x = { id: c.id, age: Number(m[1]), plus: !!m[2] };
    all.push(x);
    if (!x.plus && x.age > maxSingle) maxSingle = x.age;
  }
  const open = all.find((x) => x.plus && x.age <= maxSingle);
  if (!open) return undefined;
  return { id: open.id, lo: open.age, high: new Set(all.filter((x) => x.id !== open.id && x.age >= open.age).map((x) => x.id)) };
}

/**
 * Group rows by all keys except `dim`, summing `val` per band (null when every summed value is null). Bands may
 * overlap ("65+,80+"): an age then counts in each band it belongs to. Output: the bands in the order asked, per group.
 */
export function sumBands(rows: readonly Row[], dim: string, val: string, bands: readonly Band[]): Row[] {
  const { bandsOf, order } = labelsByCode(bands);
  const skip = new Set([dim, `${dim}_titel`, val]);
  const groups = new Map<string, Map<string, Row>>();
  for (const r of rows) {
    const labels = bandsOf.get(String(r[dim]));
    if (labels === undefined) continue;
    const { rest, key } = otherDims(r, skip);
    let group = groups.get(key);
    if (!group) {
      group = new Map();
      groups.set(key, group);
    }
    addToBands(group, labels, rest, val, num(r[val]));
  }
  // bands in the order asked ("65+,0-17" stays in that order), per group; groups × bands is the output size
  const out: Row[] = [];
  for (const group of groups.values())
    for (const label of order) {
      const row = group.get(label);
      if (row) out.push(row);
    }
  return out;
}

/**
 * Code → labels of the bands it belongs to (more than one when bands overlap), and the distinct labels in the order
 * asked. A band listed twice counts once: an age adds to each distinct band, never twice to the same one.
 */
function labelsByCode(bands: readonly Band[]): { bandsOf: Map<string, string[]>; order: string[] } {
  const bandsOf = new Map<string, string[]>();
  const order: string[] = [];
  const seen = new Set<string>();
  for (const b of bands) {
    if (seen.has(b.label)) continue;
    seen.add(b.label);
    order.push(b.label);
    for (const id of b.ids) pushTo(bandsOf, id, b.label);
  }
  return { bandsOf, order };
}

/** The row without the `skip` keys, and a group key over those other values. */
function otherDims(r: Row, skip: ReadonlySet<string>): { rest: Row; key: string } {
  return withoutKeys(r, skip);
}

/** Add `v` to the `val` column of each band row in `labels` (created from `rest`; stays null while every value is null). */
function addToBands(group: Map<string, Row>, labels: readonly string[], rest: Row, val: string, v: number | null): void {
  // an age sits in a handful of bands at most
  for (const label of labels) {
    let row = group.get(label);
    if (!row) {
      row = { ...rest, leeftijd: label, [val]: null };
      group.set(label, row);
    }
    if (v !== null) row[val] = (num(row[val]) ?? 0) + v;
  }
}

/** Key of a row over the given dimensions (fixed dimensions are absent from rows: "" for all). */
function dimKey(row: Row, dims: readonly string[]): string {
  let k = "";
  for (const d of dims) k += `${row[d] ?? ""}|`;
  return k;
}

/**
 * `pct` = share of the row's value in the total code of `dim` (same other dimensions); null for a row without a
 * total. When no total row was selected at all, rows are left without `pct` and the result is false.
 */
export function addShare(r: Result, dimIds: readonly string[], dim: string, totalCode: string, k: string): boolean {
  const others = dimIds.filter((d) => d !== dim);
  const tot = new Map<string, number>();
  for (const x of r.rijen) {
    const v = num(x[k]);
    if (x[dim] === totalCode && v !== null) tot.set(dimKey(x, others), v);
  }
  if (!tot.size) return false;
  for (const x of r.rijen) {
    const t = tot.get(dimKey(x, others));
    const v = num(x[k]);
    x.pct = t && v !== null ? pct(v, t) : null;
  }
  return true;
}

function firstMeasure(ms: readonly Measure[]): Measure {
  const m = ms[0];
  if (!m) throw new UpstreamError({ source: SOURCE_ID, status: 0, message: "query has no measures", reason: "refused" });
  return m;
}

/** Result rows a shortcut may return before it refuses (default MAX_ROWS). */
interface Bounded {
  maxRows?: number | undefined;
}

export interface PopulationInput extends GeoInput, Bounded {
  period?: string | undefined;
  ageBands?: string | undefined;
  gemiddeldeLeeftijd?: boolean | undefined;
  sex?: string | undefined;
  measures?: string | undefined;
  top?: number | undefined;
  sortBy?: "value" | "pct" | "verschil" | "verschil_pct" | undefined;
  ascending?: boolean | undefined;
  /** One period to compare `period` with: one row per series with the change. */
  compareTo?: string | undefined;
}

type DemoFn<A> = Effect.fn.Return<A, MetaError, MetaServices>;

/** The shortcut with what the region selection has to say in `let`. */
function withNotes<I extends GeoInput, R extends { let?: string }, E, S>(shortcut: (input: I) => Effect.Effect<R, E, S>): (input: I) => Effect.Effect<R, E, S> {
  return (input) =>
    Effect.suspend(() => {
      const notes: string[] = [];
      return Effect.map(shortcut({ ...input, notes }), (r) => {
        for (const n of notes) addNote(r, n);
        return r;
      });
    });
}

/** Population by region, period, sex and age band (03759ned). Bands are summed from single years with `pct` of the total. */
const populationRows = Effect.fn("cbs.population")(function* (input: PopulationInput): DemoFn<Result> {
  yield* fromPure(() => checkSortBy(input.sortBy, input.compareTo));
  const meta = yield* getMeta(T_BEV);
  const cmpE = input.compareTo ? comparePeriods(meta, input.period, input.compareTo) : Effect.succeed(undefined);
  const [g, ages, cmp] = yield* Effect.all([geoSel(meta, input), getCodes(meta, "Leeftijd"), cmpE], { concurrency: "unbounded" });
  const lt = input.ageBands?.trim();
  // compareTo: fetch both periods, pair them after summing
  const o = cmp ? { ...input, period: cmp.filter } : input;
  if (input.gemiddeldeLeeftijd) return yield* averageAge(o, g, ages, lt, cmp);
  const bands = lt && BAND_SPEC.test(lt) ? yield* fromPure(() => ageBands(ages, lt)) : undefined;
  // years without single years above 94 (1988–2014) have only "95 jaar of ouder": fetched when a band reaches 95
  const open = bands ? reachedOpen(overlapOpen(ages), bands) : undefined;
  const f = populationFilters(o, g, lt, bands, open);
  const q = yield* buildQuery(T_BEV, f, input.measures ?? "Bevolking op 1 januari", { top: bands || cmp ? undefined : input.top, asc: !!input.ascending });
  if (bands) return yield* bandPopulation(q, { bands, open }, input, cmp);
  if (cmp) return yield* runCompare(q, cmp, input);
  return yield* run(q, yield* planWithin(q, input.maxRows ?? MAX_ROWS));
});
export const population = withNotes(populationRows);

/** leeftijd and pct (compared: leeftijd and the four of a pair, for the value and the period's two columns). */
const BAND_COLUMNS = 2;
/** gemiddeldeLeeftijd and mediaanLeeftijd; compared, the pair's four take the place of value, median and period. */
const AGE_COLUMNS = 2;
const AGE_COMPARED_COLUMNS = 1;

/** Single years summed into bands with `pct` of the total, ranked on count or share, or compared between two periods. */
const bandPopulation = Effect.fn("cbs.bandPopulation")(function* (q: Query, spec: { bands: readonly Band[]; open: OpenClass | undefined }, input: PopulationInput, cmp: ComparePeriods | undefined): DemoFn<Result> {
  const { bands, open } = spec;
  // refused before fetching: the single years can be summed into bands for one measure only
  if (q.measures.length !== 1) return yield* inputError("age bands sum one measure", `measures matched ${q.measures.length}; pick one (e.g. "Bevolking op 1 januari").`);
  const m = yield* fromPure(() => firstMeasure(q.measures));
  // the single years collapse into one row per band; `top` cuts after the download, so it does not lift the refusal
  const p = yield* planWithin(q, input.maxRows ?? MAX_ROWS, { rows: (pl) => rowsWithout(pl, ["Leeftijd"], bands.length), extra: () => BAND_COLUMNS, together: "Leeftijd", fixed: cmp ? periodDims(q) : [] });
  const used = new Set<string>();
  const r = yield* run(q, p, { together: "Leeftijd", rows: (x) => bandShares(x, m.key, bands, open, used) });
  const rows = r.rijen;
  if (open && used.size) {
    addNote(r, `${namePeriods(used, r)}: no single years above ${open.lo - 1}, ${open.lo}+ counted as one class (a band that splits it, like ${open.lo + 5}+, has no count)`);
  }
  if (cmp) {
    // the count per band is compared; a share's change in % would be a % of a %
    r.rijen = rows;
    return applyCompare(r, { ...cmp, decimals: m.decimals }, m.key, column(m), input, ["pct"]);
  }
  r.rijen = rankBands(rows, m.key, input);
  r.kolommen.pct = { id: "berekend", titel: "Aandeel leeftijdsgroep in totaal (zelfde regio, periode, geslacht)", eenheid: "%" };
  return r;
});

/**
 * Period labels for a note, sorted: they are collected per request, and requests end in any order. "" (the period is
 * fixed, not in the rows) becomes the `vast` period.
 */
function namePeriods(periods: Iterable<string>, r: Pick<Result, "vast">): string {
  return [...periods]
    .map((p) => p || vastTitle(r, "Perioden") || "this period")
    .sort()
    .join(", ");
}

/** Age codes for a mean age: single years and open classes ("105 jaar of ouder", and "95 jaar of ouder" for 1988–2014). */
export interface AgeCodes {
  single: ReadonlyMap<string, number>;
  /** Open class code → its lowest age. */
  open: ReadonlyMap<string, number>;
}

/** Leeftijd total code: the counts of a group must add up to it before a mean is taken. */
const TOTAL_AGE = "10000";

/** Single years and open classes of 03759ned's Leeftijd list (age bands like "0 tot 5 jaar" are left out). */
function ageCodes(cl: CodeList): AgeCodes {
  const single = new Map<string, number>();
  const open = new Map<string, number>();
  for (const c of cl.codes) {
    const m = c.title.match(SINGLE_AGE);
    if (m) (m[2] ? open : single).set(c.id, Number(m[1]));
  }
  return { single, open };
}

/**
 * Mean exact age on 1 January assumed for an open class: the top one above every single year (105+, a few hundred
 * people) as its age + 0.5, like a single year; a lower one that the single years overlap (95+, used for 1988–2014
 * when the single years stop at 94) as its age + 2.5 (97.5: most of them are 95 to 99).
 */
function openWeight(lo: number, codes: AgeCodes): number {
  return lo > maxSingle(codes) ? lo + 0.5 : lo + 2.5;
}

function maxSingle(codes: AgeCodes): number {
  let max = -1;
  for (const a of codes.single.values()) if (a > max) max = a;
  return max;
}

/**
 * Mean and median age per region, period and sex from the single years (CBS publishes no average age per gemeente).
 * One row per region (not region × age), so every gemeente fits in one call; `top` and `ascending` rank on the mean.
 */
const averageAge = Effect.fn("cbs.averageAge")(function* (input: PopulationInput, region: string | undefined, ages: CodeList, lt: string | undefined, cmp?: ComparePeriods): DemoFn<Result> {
  if (lt) return yield* inputError("gemiddeldeLeeftijd uses every single year", "Leave ageBands out with gemiddeldeLeeftijd.");
  if (input.sortBy === "value" || input.sortBy === "pct") return yield* inputError("sortBy is for ageBands", "With gemiddeldeLeeftijd, top and ascending rank on the mean age.");
  const codes = ageCodes(ages);
  const f = regionPeriod(region, input.period);
  addSex(f, input.sex);
  f.Leeftijd = [TOTAL_AGE, ...codes.single.keys(), ...codes.open.keys()].join(",");
  const q = yield* buildQuery(T_BEV, f, input.measures ?? "Bevolking op 1 januari");
  if (q.measures.length !== 1) return yield* inputError("gemiddeldeLeeftijd weighs one measure", `measures matched ${q.measures.length}; pick one (e.g. "Bevolking op 1 januari").`);
  // one row per region × period × sex; `top` cuts after the download, so it does not lift the refusal
  const p = yield* planWithin(q, input.maxRows ?? MAX_ROWS, { rows: (pl) => rowsWithout(pl, ["Leeftijd"], 1), extra: () => (cmp ? AGE_COMPARED_COLUMNS : AGE_COLUMNS), together: "Leeftijd", fixed: cmp ? periodDims(q) : [] });
  const m = yield* fromPure(() => firstMeasure(q.measures));
  // a measure with decimals (Gemiddelde bevolking) is rounded per cell: allow half a unit per summed cell
  const tol = m.type === "Double" ? 0.5 * (codes.single.size + 1) : 0;
  const openUsed = new Map<number, Set<string>>();
  const r = yield* run(q, p, {
    together: "Leeftijd",
    rows: (x) => {
      const stats = ageStats(x, m.key, codes, tol);
      mergeOpen(openUsed, stats.openUsed);
      return stats.rows;
    },
  });
  // empty rows dropped by run() are ages and abolished regions, not regions of this result
  delete r.legeRijenWeggelaten;
  r.kolommen.gemiddeldeLeeftijd = { id: "berekend", titel: "Gemiddelde leeftijd op 1 januari (leeftijd a telt als a + 0,5; 105+ als 105,5)", eenheid: "jaar" };
  r.kolommen.mediaanLeeftijd = { id: "berekend", titel: "Mediane leeftijd op 1 januari (geïnterpoleerd binnen het leeftijdsjaar)", eenheid: "jaar" };
  addNote(r, "gemiddeldeLeeftijd/mediaanLeeftijd from single years (age a counts as a + 0.5, 105+ as 105.5); null when the ages don't add up to the total");
  // "" = the period is fixed (one period asked): named from `vast`
  for (const [lo, periods] of openUsed) addNote(r, `${namePeriods(periods, r)}: no single years above ${lo - 1}, ${lo}+ counted as ${openWeight(lo, codes)}`);
  // compareTo: the mean age per region in both periods, paired; the count and the median leave the rows
  if (cmp) return applyCompare(r, { ...cmp, decimals: 1, sortBy: "verschil" }, "gemiddeldeLeeftijd", r.kolommen.gemiddeldeLeeftijd, input, [m.key, "mediaanLeeftijd"]);
  rankAge(r, input);
  return r;
});

/** Adds the periods per open class of one request to those of the call. */
function mergeOpen(into: Map<number, Set<string>>, more: ReadonlyMap<number, ReadonlySet<string>>): void {
  // a handful of open classes, and periods of one request
  for (const [lo, periods] of more) into.set(lo, new Set([...(into.get(lo) ?? []), ...periods]));
}

/** The time dimension of a comparison: two periods are the question, not something to ask less of. */
function periodDims(q: Query): string[] {
  return q.meta.dims.filter(isTime).map((d) => d.id);
}

/** With `top` or ascending: rows with a mean age, oldest first unless ascending, cut to `top`; says how many lacked one. */
function rankAge(r: Result, o: Pick<PopulationInput, "top" | "ascending">): void {
  if (!o.top && !o.ascending) return;
  const { rows, missing: left } = rankOn(r.rijen, "gemiddeldeLeeftijd", { ...o, valued: true });
  if (left) addNote(r, `${left} region${left === 1 ? "" : "s"} without a mean age left out of the ranking`);
  r.rijen = rows;
}

interface AgeAcc {
  rest: Row;
  /** The Leeftijd total (10000); undefined when it is missing. */
  total: number | undefined;
  /** Count per single year (index = age). */
  single: number[];
  /** Count per open class, by its lowest age. */
  open: Map<number, number>;
  /** Period label, for the note on an open class below 105. */
  period: string;
}

/** Ages 0..lo-1 from the single years, then the open class at lo: the counts one candidate split weighs. */
interface Split {
  lo: number;
  counts: number[];
  sum: number;
}

/**
 * Single-year rows → one row per group (every dimension except Leeftijd) with the total (10000), the mean age (age a
 * weighs as a + 0.5, the exact age on 1 January; an open class as openWeight) and the median, interpolated within the
 * year where the cumulative count reaches half. The counts must add up to the total: the single years with 105+, or,
 * in years without single years above 94, those up to 94 with 95+. Otherwise (a missing or dropped age) the mean is
 * null: a mean over part of the ages would be wrong. `openUsed`: open classes below 105 that were used → periods.
 */
export function ageStats(rows: readonly Row[], k: string, codes: AgeCodes, tol = 0): { rows: Row[]; openUsed: Map<number, Set<string>> } {
  const groups = groupAges(rows, k, codes);
  const top = maxSingle(codes);
  const out: Row[] = [];
  const openUsed = new Map<number, Set<string>>();
  for (const acc of groups.values()) {
    const split = reconcile(acc, tol);
    out.push({ ...acc.rest, [k]: acc.total ?? null, ...meanMedian(split, codes) });
    if (split && split.lo <= top && acc.open.has(split.lo)) {
      let s = openUsed.get(split.lo);
      if (!s) openUsed.set(split.lo, (s = new Set()));
      s.add(acc.period);
    }
  }
  return { rows: out, openUsed };
}

/** One pass: group key → total, single-year counts and open-class counts. */
function groupAges(rows: readonly Row[], k: string, codes: AgeCodes): Map<string, AgeAcc> {
  const skip = new Set(["Leeftijd", "Leeftijd_titel", k]);
  const groups = new Map<string, AgeAcc>();
  for (const r of rows) {
    const id = String(r.Leeftijd);
    const { rest, key } = otherDims(r, skip);
    let acc = groups.get(key);
    if (!acc) {
      acc = { rest, total: undefined, single: [], open: new Map(), period: String(r.Perioden_titel ?? r.Perioden ?? "") };
      groups.set(key, acc);
    }
    addAge(acc, id, num(r[k]), codes);
  }
  return groups;
}

/** File one count under the total, its single year or its open class (a null count is left out: the sums catch it). */
function addAge(acc: AgeAcc, id: string, v: number | null, codes: AgeCodes): void {
  if (v === null) return;
  if (id === TOTAL_AGE) acc.total = v;
  const age = codes.single.get(id);
  if (age !== undefined) acc.single[age] = v;
  const lo = codes.open.get(id);
  if (lo !== undefined) acc.open.set(lo, v);
}

/** The first split (highest open class first, then the single years alone) whose counts add up to the total. */
function reconcile(acc: AgeAcc, tol: number): Split | undefined {
  if (acc.total === undefined || acc.total <= 0) return undefined;
  // a handful of open classes (105+, 95+) at most
  const los = [...acc.open.keys()].sort((a, b) => b - a);
  for (const lo of [...los, acc.single.length]) {
    const counts: number[] = [];
    let sum = 0;
    for (let a = 0; a < lo; a++) {
      const n = acc.single[a] ?? 0;
      counts.push(n);
      sum += n;
    }
    const open = acc.open.get(lo) ?? 0;
    counts.push(open);
    sum += open;
    if (Math.abs(sum - acc.total) <= tol) return { lo, counts, sum };
  }
  return undefined;
}

/** Mean (the open class at openWeight) and median of a split; nulls without one. */
function meanMedian(split: Split | undefined, codes: AgeCodes): Row {
  if (!split || split.sum <= 0) return { gemiddeldeLeeftijd: null, mediaanLeeftijd: null };
  let weighted = 0;
  split.counts.forEach((n, a) => {
    weighted += n * (a === split.lo ? openWeight(a, codes) : a + 0.5);
  });
  return { gemiddeldeLeeftijd: round(weighted / split.sum, 1), mediaanLeeftijd: round(medianAge(split.counts, split.sum), 1) };
}

/** First age where the cumulative count reaches half, plus the fraction of that year needed (uniform within the year). */
function medianAge(counts: readonly number[], total: number): number {
  const half = total / 2;
  let cum = 0;
  for (let age = 0; age < counts.length; age++) {
    const n = counts[age] ?? 0;
    if (n > 0 && cum + n >= half) return age + (half - cum) / n;
    cum += n;
  }
  return counts.length;
}

/** Region (default NL01), period (default the latest), sex; age bands are fetched as their single years + the total (10000). */
function populationFilters(input: PopulationInput, region: string | undefined, lt: string | undefined, bands: readonly Band[] | undefined, open?: OpenClass): Record<string, string> {
  const f = regionPeriod(region, input.period);
  addSex(f, input.sex);
  // bands: fetch the single years + the total (10000) in the same call, sum client-side, add pct of total
  if (bands) f.Leeftijd = [...new Set(["10000", ...bands.flatMap((b) => b.ids), ...(open ? [open.id] : [])])].join(",");
  else if (lt) f.Leeftijd = lt;
  return f;
}

/** RegioS (default NL01) and Perioden (default the latest period) of a shortcut's filters. */
function regionPeriod(region: string | undefined, period: string | undefined): Record<string, string> {
  return { RegioS: region ?? "NL01", Perioden: period ?? "laatste" };
}

/** Geslacht from `m`/`v`/`alle`/… when given. */
function addSex(f: Record<string, string>, s: string | undefined): void {
  const sex = sexSel(s);
  if (sex) f.Geslacht = sex;
}

function regionPeriodSex(x: Row): string {
  return `${x.RegioS ?? ""}|${x.Perioden ?? ""}|${x.Geslacht ?? ""}`;
}

/** The open class when some band reaches its lowest age (a band ending below 95 never needs it). */
function reachedOpen(open: OpenClass | undefined, bands: readonly Band[]): OpenClass | undefined {
  return open && bands.some((b) => (b.hi ?? -1) >= open.lo) ? open : undefined;
}

/**
 * Single-year rows → one row per band with `pct` of the total (Leeftijd 10000) of the same region, period and sex.
 * `open`: in a group without any single year from its lowest age up, the open class counts in a band that covers all
 * of it (65+, 95+) and makes a band that splits it (90-99, 100+) null; `used` collects those groups' periods.
 */
export function bandShares(rows: readonly Row[], k: string, bands: readonly Band[], open?: OpenClass, used?: Set<string>): Row[] {
  const totals = new Map<string, number>();
  for (const x of rows) {
    const v = num(x[k]);
    if (x.Leeftijd === "10000" && v !== null) totals.set(regionPeriodSex(x), v);
  }
  const out = sumBands(rows, "Leeftijd", k, bands);
  if (open) fillOpen(out, openValues(rows, k, open), k, bands, open, used);
  for (const x of out) {
    const t = totals.get(regionPeriodSex(x));
    const v = num(x[k]);
    x.pct = t && v !== null ? pct(v, t) : null;
  }
  return out;
}

/** The open class's count of one region/period/sex, and its period label ("" when the period is fixed). */
interface OpenValue {
  v: number;
  period: string;
}

/** Per region/period/sex: the open class's count, for groups without any single year from its lowest age up. */
function openValues(rows: readonly Row[], k: string, open: OpenClass): Map<string, OpenValue> {
  const val = new Map<string, OpenValue>();
  const high = new Set<string>();
  for (const x of rows) {
    const v = num(x[k]);
    if (v === null) continue;
    const id = String(x.Leeftijd);
    if (id === open.id) val.set(regionPeriodSex(x), { v, period: String(x.Perioden_titel ?? x.Perioden ?? "") });
    else if (open.high.has(id)) high.add(regionPeriodSex(x));
  }
  for (const key of high) val.delete(key);
  return val;
}

/** Band rows of groups with only the open class: add it to a band covering it, null a band that splits it. */
function fillOpen(out: Row[], vals: ReadonlyMap<string, OpenValue>, k: string, bands: readonly Band[], open: OpenClass, used: Set<string> | undefined): void {
  // every such group's period, also when CBS sent no rows for the bands that split the class (no band row to touch);
  // "" when the period is fixed (in `vast`): the caller names it
  for (const x of vals.values()) used?.add(x.period);
  const byLabel = new Map(bands.map((b) => [b.label, b]));
  for (const x of out) {
    const v = vals.get(regionPeriodSex(x))?.v;
    const b = byLabel.get(String(x.leeftijd));
    if (v === undefined || !b || (b.hi ?? -1) < open.lo) continue;
    x[k] = b.hi === Infinity && (b.lo ?? Infinity) <= open.lo ? (num(x[k]) ?? 0) + v : null;
  }
}

/** With `top` or `sortBy`: rows with a value, sorted on the count or `pct` (highest first unless ascending), cut to `top`. */
export function rankBands(rows: Row[], k: string, o: Pick<PopulationInput, "top" | "sortBy" | "ascending">): Row[] {
  if (!o.top && !o.sortBy) return rows;
  const by = o.sortBy === "pct" ? "pct" : k;
  return rankOn(rows, by, { ...o, valued: true }).rows;
}

export interface PyramidInput extends GeoInput, Bounded {
  period?: string | undefined;
  bandWidth?: number | undefined;
}

export interface Pyramid {
  regio: string;
  code: string;
  periode?: string;
  totaal: number;
  groepen: { leeftijd: string; mannen: number | null; vrouwen: number | null; pct: number | null }[];
}

export interface PyramidResult {
  tabel: string;
  bron: string;
  gewijzigd?: string;
  periode?: string;
  piramides: Pyramid[];
  voorlopig?: string[];
  let?: string;
}

/** Age pyramid: men and women per age band (03759ned), one per region (and period when several are asked). */
const pyramidRows = Effect.fn("cbs.pyramid")(function* (input: PyramidInput): DemoFn<PyramidResult> {
  const meta = yield* getMeta(T_BEV);
  const [g, ages] = yield* Effect.all([geoSel(meta, input), getCodes(meta, "Leeftijd")], { concurrency: "unbounded" });
  const bands = yield* fromPure(() => ageBands(ages, pyramidSpec(input.bandWidth ?? 5)));
  // 1988–2014 have "95 jaar of ouder" instead of single years 95..104: fetched for the total
  const open = reachedOpen(overlapOpen(ages), bands);
  const ids = [...bands.flatMap((b) => b.ids), ...(open ? [open.id] : [])];
  const q = yield* buildQuery(T_BEV, { ...regionPeriod(g, input.period), Geslacht: "3000,4000", Leeftijd: ids.join(",") }, "Bevolking op 1 januari");
  // one entry per region × period × band (men and women side by side)
  const p = yield* planWithin(q, input.maxRows ?? MAX_ROWS, { rows: (pl) => rowsWithout(pl, ["Leeftijd", "Geslacht"], bands.length), fixed: ["Leeftijd", "Geslacht"] });
  const r = yield* run(q, p);
  const k = (yield* fromPure(() => firstMeasure(q.measures))).key;
  const used = new Set<string>();
  const summed = sumBands(r.rijen, "Leeftijd", k, bands);
  if (open) openInTotal(r.rijen, summed, k, bands, open, used);
  const groups = pyramidGroups(summed, k, fixedRegion(r));
  const piramides: Pyramid[] = [];
  for (const grp of groups.values()) piramides.push(toPyramid(grp, bands));
  return {
    tabel: r.tabel,
    bron: r.bron,
    ...gewijzigdOf(r.gewijzigd),
    ...(r.vast.Perioden ? { periode: r.vast.Perioden } : {}),
    piramides,
    ...(r.voorlopig?.length ? { voorlopig: r.voorlopig } : {}),
    ...(used.size ? { let: `${namePeriods(used, r)}: no single years above ${(open?.lo ?? 95) - 1}; ${open?.lo ?? 95}+ is in the total, the bands from ${open?.lo ?? 95} have no count` } : {}),
  };
});
export const pyramid = withNotes(pyramidRows);

/**
 * Pyramid bands split the open class (95-99, 100+): in groups that have only it, those bands get no count and the open
 * class goes in as an extra cell, so totaal (and every band's pct) still covers everyone.
 */
function openInTotal(rows: readonly Row[], summed: Row[], k: string, bands: readonly Band[], open: OpenClass, used: Set<string>): void {
  const vals = openValues(rows, k, open);
  if (!vals.size) return;
  fillOpen(summed, vals, k, bands, open, used);
  for (const x of rows) {
    if (x.Leeftijd !== open.id || !vals.has(regionPeriodSex(x))) continue;
    const { rest } = otherDims(x, new Set(["Leeftijd", "Leeftijd_titel", k]));
    summed.push({ ...rest, leeftijd: `${open.lo}+ (open)`, [k]: num(x[k]) });
  }
}

const PYRAMID_MAX = 100;

/** Bands of `step` years from 0 to 99, then 100+. */
export function pyramidSpec(step: number): string {
  const spec: string[] = [];
  for (let lo = 0; lo < PYRAMID_MAX; lo += step) spec.push(`${lo}-${Math.min(lo + step - 1, PYRAMID_MAX - 1)}`);
  spec.push(`${PYRAMID_MAX}+`);
  return spec.join(",");
}

/** Code and title of a region fixed to one code ("" when RegioS varies). */
function fixedRegion(r: Result): { code: string; title: string } {
  const code = vastCode(r, "RegioS") ?? "";
  return { code, title: vastTitle(r, "RegioS") ?? code };
}

interface PyramidGroup {
  regio: string;
  code: string;
  periode?: string;
  /** "band|sex" → value. */
  cells: Map<string, number | null>;
}

/** One pass: (region, period) → band|sex → value. */
function pyramidGroups(summed: readonly Row[], k: string, fixed: { code: string; title: string }): Map<string, PyramidGroup> {
  const groups = new Map<string, PyramidGroup>();
  for (const x of summed) {
    const code = x.RegioS == null ? fixed.code : String(x.RegioS);
    const periode = x.Perioden == null ? undefined : `${x.Perioden_titel ?? x.Perioden} (${x.Perioden})`;
    const gk = `${code}|${periode ?? ""}`;
    let grp = groups.get(gk);
    if (!grp) {
      grp = { regio: x.RegioS_titel == null ? fixed.title : String(x.RegioS_titel), code, cells: new Map() };
      if (periode !== undefined) grp.periode = periode;
      groups.set(gk, grp);
    }
    grp.cells.set(`${x.leeftijd}|${x.Geslacht}`, num(x[k]));
  }
  return groups;
}

/** Men (3000) and women (4000) per band with the band's share of the group total. */
function toPyramid(grp: PyramidGroup, bands: readonly Band[]): Pyramid {
  let tot = 0;
  for (const v of grp.cells.values()) tot += v ?? 0;
  const p: Pyramid = {
    regio: grp.regio,
    code: grp.code,
    totaal: tot,
    groepen: bands.map((b) => {
      const m = grp.cells.get(`${b.label}|3000`) ?? null;
      const v = grp.cells.get(`${b.label}|4000`) ?? null;
      // no count on either side (a band of the open class before 2015) is no share either, not 0 %
      return { leeftijd: b.label, mannen: m, vrouwen: v, pct: tot && (m !== null || v !== null) ? pct((m ?? 0) + (v ?? 0), tot) : null };
    }),
  };
  if (grp.periode !== undefined) p.periode = grp.periode;
  return p;
}

export interface OriginInput extends GeoInput, Bounded {
  period?: string | undefined;
  detail?: boolean | undefined;
  countries?: string | undefined;
  age?: string | undefined;
  sex?: string | undefined;
  byBirthCountry?: boolean | undefined;
  top?: number | undefined;
  ascending?: boolean | undefined;
}

/** Population by herkomst (85458NED) with `pct` of the region's total. */
const originRows = Effect.fn("cbs.origin")(function* (input: OriginInput): DemoFn<Result> {
  const meta = yield* getMeta(T_HERKOMST);
  const [g, cl] = yield* Effect.all([geoSel(meta, input), getCodes(meta, "Herkomstland")], { concurrency: "unbounded" });
  const f = originFilters(input, g, cl);
  const q = yield* buildQuery(T_HERKOMST, f, undefined, { top: input.top, asc: !!input.ascending });
  // pct
  const r = yield* run(q, yield* planWithin(q, input.maxRows ?? MAX_ROWS, { extra: () => 1 }));
  // no total row selected (top on one country): no shares, no pct key
  const dims = q.meta.dims.map((d) => d.id);
  const k = (yield* fromPure(() => firstMeasure(q.measures))).key;
  if (addShare(r, dims, "Herkomstland", "T001040", k)) {
    r.kolommen.pct = { id: "berekend", titel: "Aandeel in totaal herkomst (T001040) van dezelfde regio/periode", eenheid: "%" };
  }
  return r;
});
export const origin = withNotes(originRows);

/** Region, period, herkomst selection (with the total row for pct), age, sex and birth country of a herkomst query. */
function originFilters(input: OriginInput, region: string | undefined, cl: CodeList): Record<string, string> {
  const f = regionPeriod(region, input.period);
  // pct needs the total row: add it to a country selection, except with a server-side top (it would rank first)
  if (input.detail || isAll(input.countries)) f.Herkomstland = "*";
  else if (input.countries) f.Herkomstland = input.top ? input.countries : `T001040,${input.countries}`;
  else
    f.Herkomstland = cl.codes
      .filter((c) => !c.group || HERKOMST_TOP.test(c.id))
      .map((c) => c.id)
      .join(",");
  if (input.age) f.Leeftijd = input.age;
  addSex(f, input.sex);
  if (input.byBirthCountry) f.Geboorteland = "*";
  return f;
}

export interface MigrationInput extends GeoInput, Bounded {
  period?: string | undefined;
  sex?: string | undefined;
  measures?: string | undefined;
  top?: number | undefined;
  ascending?: boolean | undefined;
}

/** Births, deaths, immigration, emigration, moves and growth per region (37259ned), plus net migration saldo's. */
const migrationRows = Effect.fn("cbs.migration")(function* (input: MigrationInput): DemoFn<Result> {
  const meta = yield* getMeta(T_ONTW);
  const f = regionPeriod(yield* geoSel(meta, input), input.period);
  addSex(f, input.sex);
  const q = yield* buildQuery(T_ONTW, f, input.measures ?? MIGRATIE_DEFAULT, { top: input.top, asc: !!input.ascending });
  const r = yield* run(q, yield* planWithin(q, input.maxRows ?? MAX_ROWS, { extra: (x) => saldos(x.measures).length }));
  addSaldos(r, q.measures);
  return r;
});
export const migration = withNotes(migrationRows);

/** Each saldo: its column, the ids of the two measures it subtracts, its title. */
const SALDOS = [
  ["saldo_buitenlandse_migratie", "M000167", "M000168", "Immigratie − emigratie (incl. administratieve correcties)"],
  ["saldo_binnenlandse_verhuizingen", "M003485_1", "M003485_2", "Uit andere gemeente − naar andere gemeente"],
] as const;

/** The saldos whose two parts are among the measures, with their columns. */
function saldos(measures: readonly Measure[]): [string, string, string, string][] {
  const keyOf = new Map(measures.map((m) => [m.id, m.key]));
  const out: [string, string, string, string][] = [];
  for (const [name, a, b, titel] of SALDOS) {
    const plus = keyOf.get(a);
    const minus = keyOf.get(b);
    if (plus && minus) out.push([name, plus, minus, titel]);
  }
  return out;
}

/** Derived: net international migration (immigratie − emigratie) and net domestic moves, when both parts are there. */
function addSaldos(r: Result, measures: readonly Measure[]): void {
  for (const [name, plus, minus, titel] of saldos(measures)) {
    for (const x of r.rijen) {
      const a = num(x[plus]);
      const b = num(x[minus]);
      x[name] = a !== null && b !== null ? a - b : null;
    }
    r.kolommen[name] = { id: "berekend", titel, eenheid: "aantal" };
  }
}

export interface MigrationByCountryInput extends GeoInput, Bounded {
  by?: "geboorteland" | "nationaliteit" | undefined;
  period?: string | undefined;
  detail?: boolean | undefined;
  countries?: string | undefined;
  age?: string | undefined;
  sex?: string | undefined;
  measures?: string | undefined;
  top?: number | undefined;
  ascending?: boolean | undefined;
}

/** Immigration and emigration by country of birth (85468NED) or nationality (85451NED). */
const migrationByCountryRows = Effect.fn("cbs.migrationByCountry")(function* (input: MigrationByCountryInput): DemoFn<Result> {
  const table = input.by === "nationaliteit" ? T_IMMI_NAT : T_IMMI;
  const meta = yield* getMeta(table);
  const dim = meta.dims.find((d) => /geboorteland|nationaliteit/i.test(d.id))?.id;
  if (!dim) return yield* new UpstreamError({ source: SOURCE_ID, status: 0, message: `${table} has no Geboorteland/Nationaliteit dimension any more`, reason: "refused" });
  const [g, cl] = yield* Effect.all([geoSel(meta, input), getCodes(meta, dim)], { concurrency: "unbounded" });
  const f = countryFilters(input, g, dim, cl);
  const q = yield* buildQuery(table, f, input.measures ?? "Immigratie,Emigratie,Migratiesaldo", { top: input.top, asc: !!input.ascending });
  const r = yield* run(q, yield* planWithin(q, input.maxRows ?? MAX_ROWS));
  const note = `rows mix hierarchy levels (totals, continents, CBS groupings like "Afrika (exclusief Marokko)", single countries): don't sum them; see cbs_codes ${table} ${dim}`;
  addNote(r, note);
  return r;
});
export const migrationByCountry = withNotes(migrationByCountryRows);

/** Region, period, country selection (default: top level of the hierarchy plus continents), age and sex. */
function countryFilters(input: MigrationByCountryInput, region: string | undefined, dim: string, cl: CodeList): Record<string, string> {
  const f = regionPeriod(region, input.period);
  if (input.detail || isAll(input.countries)) f[dim] = "*";
  else
    f[dim] =
      input.countries ??
      cl.codes
        .filter((c) => !c.group || COUNTRY_TOP.test(c.title))
        .map((c) => c.id)
        .join(",");
  if (input.age) f.Leeftijd = input.age;
  addSex(f, input.sex);
  return f;
}
