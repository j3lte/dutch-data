/**
 * Demographic shortcuts on fixed tables: population by age band / sex (03759ned), age pyramids, herkomst
 * (85458NED), population change components (37259ned) and immigration by country of birth / nationality
 * (85468NED / 85451NED). Each one is a single data request; only what the API can't do is combined client-side
 * (age bands from single years, shares, saldo's).
 */
import { Effect } from "effect";
import { fromPure, inputError, UpstreamError } from "../../core/errors.ts";
import { SOURCE_ID } from "./http.ts";
import { getCodes, getMeta, type MetaError, type MetaServices } from "./meta.ts";
import { buildQuery, MAX_ROWS, planWithin, resultRows, rowsWithout, run } from "./query.ts";
import { geoSel, type GeoInput } from "./regions.ts";
import type { Cell, CodeList, Measure, Result, Row } from "./types.ts";
import { num, pct, round } from "../../lib/numbers.ts";
import { norm } from "../../lib/text.ts";
import { pushTo } from "../../lib/multimap.ts";
import { addNote, vastCode, vastTitle } from "./util.ts";

/** Bevolking op 1 januari en gemiddeld; geslacht, leeftijd en regio (single years 0–104, 105+). */
export const T_BEV = "03759ned";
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
  return { label: open ? `${lo}+` : `${lo}-${hi}`, ids };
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
  const rest: Row = {};
  const keyParts: Cell[] = [];
  for (const k in r) {
    if (skip.has(k)) continue;
    rest[k] = r[k] as Cell;
    keyParts.push(r[k] as Cell);
  }
  return { rest, key: JSON.stringify(keyParts) };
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
  sortBy?: "value" | "pct" | undefined;
  ascending?: boolean | undefined;
}

type DemoFn<A> = Effect.fn.Return<A, MetaError, MetaServices>;

/** Population by region, period, sex and age band (03759ned). Bands are summed from single years with `pct` of the total. */
export const population = Effect.fn("cbs.population")(function* (input: PopulationInput): DemoFn<Result> {
  const meta = yield* getMeta(T_BEV);
  const [g, ages] = yield* Effect.all([geoSel(meta, input), getCodes(meta, "Leeftijd")], { concurrency: "unbounded" });
  const lt = input.ageBands?.trim();
  if (input.gemiddeldeLeeftijd) return yield* averageAge(input, g, ages, lt);
  const bands = lt && BAND_SPEC.test(lt) ? yield* fromPure(() => ageBands(ages, lt)) : undefined;
  const f = populationFilters(input, g, lt, bands);
  const q = yield* buildQuery(T_BEV, f, input.measures ?? "Bevolking op 1 januari", { top: bands ? undefined : input.top, asc: !!input.ascending });
  // refused before fetching: the single years can be summed into bands for one measure only
  if (bands && q.measures.length !== 1) return yield* inputError("age bands sum one measure", `measures matched ${q.measures.length}; pick one (e.g. "Bevolking op 1 januari").`);
  // with bands the single years collapse into one row per band; `top` applies after summing
  const p = yield* planWithin(q, input.maxRows ?? MAX_ROWS, (pl) => (bands ? Math.min(rowsWithout(pl, ["Leeftijd"], bands.length), input.top ?? Infinity) : resultRows(q, pl)));
  const r = yield* run(q, p);
  if (!bands) return r;
  const k = (yield* fromPure(() => firstMeasure(q.measures))).key;
  r.rijen = rankBands(bandShares(r.rijen, k, bands), k, input);
  r.kolommen.pct = { id: "berekend", titel: "Aandeel leeftijdsgroep in totaal (zelfde regio, periode, geslacht)", eenheid: "%" };
  return r;
});

/** Exact age at 1 January of the open class 105+: as if everyone in it were 105 (a few hundred people nationally). */
const OPEN_AGE_NOTE = "gemiddeldeLeeftijd/mediaanLeeftijd computed from single years 0-104 (age a counts as a + 0.5) and 105+ counted as 105.5";

/**
 * Mean and median age per region, period and sex from the single years (CBS publishes no average age per gemeente).
 * One row per region (not region × age), so every gemeente fits in one call; `top` ranks on the mean.
 */
const averageAge = Effect.fn("cbs.averageAge")(function* (input: PopulationInput, region: string | undefined, ages: CodeList, lt: string | undefined): DemoFn<Result> {
  if (lt) return yield* inputError("gemiddeldeLeeftijd uses every single year", "Leave ageBands out with gemiddeldeLeeftijd.");
  const usable = singleAges(ages);
  const f = regionPeriod(region, input.period);
  addSex(f, input.sex);
  f.Leeftijd = usable.map((x) => x.id).join(",");
  const q = yield* buildQuery(T_BEV, f, input.measures ?? "Bevolking op 1 januari");
  if (q.measures.length !== 1) return yield* inputError("gemiddeldeLeeftijd weighs one measure", `measures matched ${q.measures.length}; pick one (e.g. "Bevolking op 1 januari").`);
  const p = yield* planWithin(q, input.maxRows ?? MAX_ROWS, (pl) => Math.min(rowsWithout(pl, ["Leeftijd"], 1), input.top ?? Infinity));
  const r = yield* run(q, p);
  const k = (yield* fromPure(() => firstMeasure(q.measures))).key;
  r.rijen = rankAge(ageStats(r.rijen, k, new Map(usable.map((x) => [x.id, x.age]))), input);
  r.kolommen.gemiddeldeLeeftijd = { id: "berekend", titel: "Gemiddelde leeftijd op 1 januari (leeftijd a telt als a + 0,5; 105+ als 105,5)", eenheid: "jaar" };
  r.kolommen.mediaanLeeftijd = { id: "berekend", titel: "Mediane leeftijd op 1 januari (geïnterpoleerd binnen het leeftijdsjaar; 105+ als 105)", eenheid: "jaar" };
  addNote(r, OPEN_AGE_NOTE);
  return r;
});

/** With `top` or `sortBy`: rows with a mean age, oldest first unless ascending, cut to `top`. */
function rankAge(rows: Row[], o: Pick<PopulationInput, "top" | "sortBy" | "ascending">): Row[] {
  return rankBands(rows, "gemiddeldeLeeftijd", { top: o.top, sortBy: o.top || o.sortBy ? "value" : undefined, ascending: o.ascending });
}

interface AgeAcc {
  rest: Row;
  /** Count per age (index = age in whole years, 105 = the open class). */
  counts: number[];
  missing: boolean;
}

/**
 * Single-year rows → one row per group (every dimension except Leeftijd) with the summed count, the mean age (age a
 * weighs as a + 0.5, the exact age on 1 January) and the median, interpolated within the year where the cumulative
 * count reaches half. A group with a missing count (or nobody) gets nulls: a mean over part of the ages would be wrong.
 */
export function ageStats(rows: readonly Row[], k: string, ageOf: ReadonlyMap<string, number>): Row[] {
  const skip = new Set(["Leeftijd", "Leeftijd_titel", k]);
  const groups = new Map<string, AgeAcc>();
  for (const r of rows) {
    const age = ageOf.get(String(r.Leeftijd));
    if (age === undefined) continue;
    const { rest, key } = otherDims(r, skip);
    let acc = groups.get(key);
    if (!acc) {
      acc = { rest, counts: [], missing: false };
      groups.set(key, acc);
    }
    const v = num(r[k]);
    if (v === null) acc.missing = true;
    else acc.counts[age] = (acc.counts[age] ?? 0) + v;
  }
  const out: Row[] = [];
  for (const acc of groups.values()) out.push({ ...acc.rest, ...ageRow(acc, k) });
  return out;
}

/** Total, mean and median of one group (nulls when a count is missing; mean and median null for nobody). */
function ageRow(acc: AgeAcc, k: string): Row {
  if (acc.missing) return { [k]: null, gemiddeldeLeeftijd: null, mediaanLeeftijd: null };
  let total = 0;
  let weighted = 0;
  acc.counts.forEach((n, age) => {
    total += n;
    weighted += n * (age + 0.5);
  });
  if (!total) return { [k]: total, gemiddeldeLeeftijd: null, mediaanLeeftijd: null };
  return { [k]: total, gemiddeldeLeeftijd: round(weighted / total, 1), mediaanLeeftijd: round(medianAge(acc.counts, total), 1) };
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
function populationFilters(input: PopulationInput, region: string | undefined, lt: string | undefined, bands: readonly Band[] | undefined): Record<string, string> {
  const f = regionPeriod(region, input.period);
  addSex(f, input.sex);
  // bands: fetch the single years + the total (10000) in the same call, sum client-side, add pct of total
  if (bands) f.Leeftijd = [...new Set(["10000", ...bands.flatMap((b) => b.ids)])].join(",");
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

/** Single-year rows → one row per band with `pct` of the total (Leeftijd 10000) of the same region, period and sex. */
export function bandShares(rows: readonly Row[], k: string, bands: readonly Band[]): Row[] {
  const totals = new Map<string, number>();
  for (const x of rows) {
    const v = num(x[k]);
    if (x.Leeftijd === "10000" && v !== null) totals.set(regionPeriodSex(x), v);
  }
  const out = sumBands(rows, "Leeftijd", k, bands);
  for (const x of out) {
    const t = totals.get(regionPeriodSex(x));
    const v = num(x[k]);
    x.pct = t && v !== null ? pct(v, t) : null;
  }
  return out;
}

/** With `top` or `sortBy`: rows with a value, sorted on the count or `pct` (highest first unless ascending), cut to `top`. */
export function rankBands(rows: Row[], k: string, o: Pick<PopulationInput, "top" | "sortBy" | "ascending">): Row[] {
  if (!o.top && !o.sortBy) return rows;
  const by = o.sortBy === "pct" ? "pct" : k;
  const sign = o.ascending ? 1 : -1;
  const sorted = rows.filter((x) => num(x[by]) !== null).sort((a, b) => sign * ((a[by] as number) - (b[by] as number)));
  return o.top ? sorted.slice(0, o.top) : sorted;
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
  periode?: string;
  piramides: Pyramid[];
  voorlopig?: string[];
}

/** Age pyramid: men and women per age band (03759ned), one per region (and period when several are asked). */
export const pyramid = Effect.fn("cbs.pyramid")(function* (input: PyramidInput): DemoFn<PyramidResult> {
  const meta = yield* getMeta(T_BEV);
  const [g, ages] = yield* Effect.all([geoSel(meta, input), getCodes(meta, "Leeftijd")], { concurrency: "unbounded" });
  const bands = yield* fromPure(() => ageBands(ages, pyramidSpec(input.bandWidth ?? 5)));
  const ids = bands.flatMap((b) => b.ids);
  const q = yield* buildQuery(T_BEV, { ...regionPeriod(g, input.period), Geslacht: "3000,4000", Leeftijd: ids.join(",") }, "Bevolking op 1 januari");
  // one entry per region × period × band (men and women side by side)
  const p = yield* planWithin(q, input.maxRows ?? MAX_ROWS, (pl) => rowsWithout(pl, ["Leeftijd", "Geslacht"], bands.length));
  const r = yield* run(q, p);
  const k = (yield* fromPure(() => firstMeasure(q.measures))).key;
  const groups = pyramidGroups(sumBands(r.rijen, "Leeftijd", k, bands), k, fixedRegion(r));
  const piramides: Pyramid[] = [];
  for (const grp of groups.values()) piramides.push(toPyramid(grp, bands));
  return {
    tabel: r.tabel,
    bron: r.bron,
    ...(r.vast.Perioden ? { periode: r.vast.Perioden } : {}),
    piramides,
    ...(r.voorlopig?.length ? { voorlopig: r.voorlopig } : {}),
  };
});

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
      return { leeftijd: b.label, mannen: m, vrouwen: v, pct: tot ? pct((m ?? 0) + (v ?? 0), tot) : null };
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
export const origin = Effect.fn("cbs.origin")(function* (input: OriginInput): DemoFn<Result> {
  const meta = yield* getMeta(T_HERKOMST);
  const [g, cl] = yield* Effect.all([geoSel(meta, input), getCodes(meta, "Herkomstland")], { concurrency: "unbounded" });
  const f = originFilters(input, g, cl);
  const q = yield* buildQuery(T_HERKOMST, f, undefined, { top: input.top, asc: !!input.ascending });
  const r = yield* run(q, yield* planWithin(q, input.maxRows ?? MAX_ROWS));
  // no total row selected (top on one country): no shares, no pct key
  const dims = q.meta.dims.map((d) => d.id);
  const k = (yield* fromPure(() => firstMeasure(q.measures))).key;
  if (addShare(r, dims, "Herkomstland", "T001040", k)) {
    r.kolommen.pct = { id: "berekend", titel: "Aandeel in totaal herkomst (T001040) van dezelfde regio/periode", eenheid: "%" };
  }
  return r;
});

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
export const migration = Effect.fn("cbs.migration")(function* (input: MigrationInput): DemoFn<Result> {
  const meta = yield* getMeta(T_ONTW);
  const f = regionPeriod(yield* geoSel(meta, input), input.period);
  addSex(f, input.sex);
  const q = yield* buildQuery(T_ONTW, f, input.measures ?? MIGRATIE_DEFAULT, { top: input.top, asc: !!input.ascending });
  const r = yield* run(q, yield* planWithin(q, input.maxRows ?? MAX_ROWS));
  addSaldos(r, q.measures);
  return r;
});

/** Derived: net international migration (immigratie − emigratie) and net domestic moves, when both parts are there. */
function addSaldos(r: Result, measures: readonly Measure[]): void {
  const keyOf = new Map(measures.map((m) => [m.id, m.key]));
  const pairs: [string, string | undefined, string | undefined, string][] = [
    ["saldo_buitenlandse_migratie", keyOf.get("M000167"), keyOf.get("M000168"), "Immigratie − emigratie (incl. administratieve correcties)"],
    ["saldo_binnenlandse_verhuizingen", keyOf.get("M003485_1"), keyOf.get("M003485_2"), "Uit andere gemeente − naar andere gemeente"],
  ];
  for (const [name, plus, minus, titel] of pairs) {
    if (!plus || !minus) continue;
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
export const migrationByCountry = Effect.fn("cbs.migrationByCountry")(function* (input: MigrationByCountryInput): DemoFn<Result> {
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
