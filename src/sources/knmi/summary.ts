/**
 * knmi_summary arithmetic, pure: daily CSV chunks are folded into one compact accumulator per station and calendar
 * month as they arrive (never all rows at once: 126 years × 5 stations is 230 000 days), and the month accumulators are
 * merged into the buckets asked for (maand, jaar, seizoen, kalendermaand, periode) at the end. Everything is kept in
 * KNMI's raw tenths until output, so sums are exact integers. A trace (-1) counts as 0.
 */
import { addDays, daysInclusive, daysInMonth } from "../../lib/dates.ts";
import { round } from "../../lib/numbers.ts";
import { columnIndex, type CsvRow, type KnmiCsv } from "./csv.ts";
import { coverageShare } from "./stations.ts";
import type { Period } from "./period.ts";

export type Per = "maand" | "jaar" | "seizoen" | "kalendermaand" | "periode";
export type Group = "temperatuur" | "neerslag" | "zon" | "wind";

export const PERS = ["maand", "jaar", "seizoen", "kalendermaand", "periode"] as const;
export const GROUPS: readonly Group[] = ["temperatuur", "neerslag", "zon", "wind"];
const GROUP_CODES: Readonly<Record<Group, readonly string[]>> = {
  temperatuur: ["TG", "TN", "TX"],
  neerslag: ["RH"],
  zon: ["SQ", "SP"],
  wind: ["FG", "FHX", "FXX"],
};

/** The KNMI codes the chosen groups need. */
export function codesFor(groups: readonly Group[]): string[] {
  return groups.flatMap((g) => GROUP_CODES[g]);
}

const SUMS = [
  "tgS", "tgN", "tnS", "tnN", "txS", "txN", "frost", "ijs", "streng", "warm", "zomer", "trop",
  "rhS", "rhN", "nat", "zeer", "sqS", "sqN", "spS", "spN", "fgS", "fgN", "fhxN", "fxxN",
] as const;
type SumKey = (typeof SUMS)[number];
const EXTS = ["tnMin", "txMax", "rhMax", "fhxMax", "fxxMax"] as const;
type ExtKey = (typeof EXTS)[number];
/** Which extremes are maxima. */
const HIGH: Readonly<Record<ExtKey, boolean>> = { tnMin: false, txMax: true, rhMax: true, fhxMax: true, fxxMax: true };

/** An extreme with the day it happened (the earliest day on a tie, whatever order the chunks arrive in). */
interface Ext {
  v: number | null;
  d: string;
}
type Acc = { [K in SumKey]: number } & { [K in ExtKey]: Ext };

function newAcc(): Acc {
  const a = {} as Acc;
  for (const k of SUMS) a[k] = 0;
  for (const k of EXTS) a[k] = { v: null, d: "" };
  return a;
}

function consider(e: Ext, v: number, d: string, high: boolean): void {
  if (e.v === null || (high ? v > e.v : v < e.v) || (v === e.v && d < e.d)) {
    e.v = v;
    e.d = d;
  }
}

function merge(t: Acc, s: Acc): void {
  for (const k of SUMS) t[k] += s[k];
  for (const k of EXTS) if (s[k].v !== null) consider(t[k], s[k].v, s[k].d, HIGH[k]);
}

export interface State {
  months: Map<string, Acc>;
  /** Newest day with a row. */
  newest: string;
  /** Oldest day with a value in any column ("" = none yet). */
  first: string;
  /** Newest day with a value in any column ("" = none yet). */
  last: string;
  /** A -1 was met in RH or SQ. */
  trace: boolean;
}

export function newState(): State {
  return { months: new Map(), newest: "", first: "", last: "", trace: false };
}

interface Cols {
  TG: number;
  TN: number;
  TX: number;
  RH: number;
  SQ: number;
  SP: number;
  FG: number;
  FHX: number;
  FXX: number;
}

/** Where each column is; -1 for one the answer lacks or `codes` leaves out. */
function colsOf(csv: KnmiCsv, codes: readonly string[]): Cols {
  const at = columnIndex(csv);
  const i = (c: string) => (codes.includes(c) ? (at.get(c) ?? -1) : -1);
  return { TG: i("TG"), TN: i("TN"), TX: i("TX"), RH: i("RH"), SQ: i("SQ"), SP: i("SP"), FG: i("FG"), FHX: i("FHX"), FXX: i("FXX") };
}

function val(r: CsvRow, i: number): number | null {
  return i < 0 ? null : (r.v[i] ?? null);
}

function addTn(a: Acc, v: number | null, d: string): void {
  if (v === null) return;
  a.tnS += v;
  a.tnN++;
  consider(a.tnMin, v, d, false);
  if (v < 0) a.frost++;
  if (v < -100) a.streng++;
}

function addTx(a: Acc, v: number | null, d: string): void {
  if (v === null) return;
  a.txS += v;
  a.txN++;
  consider(a.txMax, v, d, true);
  if (v < 0) a.ijs++;
  if (v >= 200) a.warm++;
  if (v >= 250) a.zomer++;
  if (v >= 300) a.trop++;
}

function addTemp(a: Acc, r: CsvRow, c: Cols): void {
  const tg = val(r, c.TG);
  if (tg !== null) {
    a.tgS += tg;
    a.tgN++;
  }
  addTn(a, val(r, c.TN), r.datum);
  addTx(a, val(r, c.TX), r.datum);
}

/** RH and SQ: -1 is "< 0.05", worth 0. */
function amount(st: State, r: CsvRow, i: number): number | null {
  const v = val(r, i);
  if (v !== -1) return v;
  st.trace = true;
  return 0;
}

function addRain(st: State, a: Acc, r: CsvRow, c: Cols): void {
  const v = amount(st, r, c.RH);
  if (v === null) return;
  a.rhS += v;
  a.rhN++;
  consider(a.rhMax, v, r.datum, true);
  if (v >= 10) a.nat++;
  if (v >= 100) a.zeer++;
}

function addSun(st: State, a: Acc, r: CsvRow, c: Cols): void {
  const sq = amount(st, r, c.SQ);
  if (sq !== null) {
    a.sqS += sq;
    a.sqN++;
  }
  const sp = val(r, c.SP);
  if (sp !== null) {
    a.spS += sp;
    a.spN++;
  }
}

function addWind(a: Acc, r: CsvRow, c: Cols): void {
  const fg = val(r, c.FG);
  if (fg !== null) {
    a.fgS += fg;
    a.fgN++;
  }
  const fhx = val(r, c.FHX);
  if (fhx !== null) {
    a.fhxN++;
    consider(a.fhxMax, fhx, r.datum, true);
  }
  const fxx = val(r, c.FXX);
  if (fxx !== null) {
    a.fxxN++;
    consider(a.fxxMax, fxx, r.datum, true);
  }
}

/** The accumulator of a month `YYYY-MM`, made on first use. */
function monthAcc(st: State, ym: string): Acc {
  const known = st.months.get(ym);
  if (known) return known;
  const a = newAcc();
  st.months.set(ym, a);
  return a;
}

/**
 * Fold one chunk (one station, ten years at most) into the state. The chunk can be dropped afterwards. Only the
 * columns in `codes` count: the request holds those of every group, the answer those of the chosen ones.
 */
export function addChunk(st: State, csv: KnmiCsv, codes: readonly string[] = csv.columns): void {
  const c = colsOf(csv, codes);
  const at = Object.values(c) as number[];
  let key = "";
  let acc: Acc | undefined;
  for (const r of csv.rows) {
    const ym = r.datum.slice(0, 7);
    if (!acc || ym !== key) {
      key = ym;
      acc = monthAcc(st, ym);
    }
    if (r.datum > st.newest) st.newest = r.datum;
    if (at.some((i) => val(r, i) !== null)) {
      if (st.first === "" || r.datum < st.first) st.first = r.datum;
      if (r.datum > st.last) st.last = r.datum;
    }
    addTemp(acc, r, c);
    addRain(st, acc, r, c);
    addSun(st, acc, r, c);
    addWind(acc, r, c);
  }
}

// ---- buckets ----

function monthStart(y: number, m: number): string {
  return `${y}-${String(m).padStart(2, "0")}-01`;
}

function monthEnd(y: number, m: number): string {
  return `${y}-${String(m).padStart(2, "0")}-${String(daysInMonth(y, m)).padStart(2, "0")}`;
}

export interface Extent extends Period {
  label: string;
}

const SEASONS: readonly [string, number, number][] = [
  ["lente", 3, 5],
  ["zomer", 6, 8],
  ["herfst", 9, 11],
];

function twoDigits(y: number): string {
  return String(y % 100).padStart(2, "0");
}

/**
 * Meteorological season of a month: winter = Dec-Feb, then lente, zomer, herfst. KNMI names a season after the year it
 * ENDS in (winter 2025 = Dec 2024-Feb 2025); the label keeps both years for winter (`winter 2024/25`) so it is plain.
 */
function seasonOf(y: number, m: number): Extent {
  if (m === 12 || m <= 2) {
    const y0 = m === 12 ? y : y - 1;
    return { label: `winter ${y0}/${twoDigits(y0 + 1)}`, van: monthStart(y0, 12), tot: monthEnd(y0 + 1, 2) };
  }
  const [name, a, b] = SEASONS.find((s) => m >= s[1] && m <= s[2]) ?? SEASONS[0]!;
  return { label: `${name} ${y}`, van: monthStart(y, a), tot: monthEnd(y, b) };
}

/**
 * The bucket (label and the days it spans in full) a month `YYYY-MM` belongs to. Kalendermaand: the month itself,
 * labelled MM. Periode: the whole period.
 */
export function extentOf(per: Per, ym: string, period: Period): Extent {
  const y = Number(ym.slice(0, 4));
  const m = Number(ym.slice(5, 7));
  if (per === "jaar") return { label: String(y), van: `${y}-01-01`, tot: `${y}-12-31` };
  if (per === "seizoen") return seasonOf(y, m);
  if (per === "periode") return { label: `${period.van}/${period.tot}`, ...period };
  return { label: per === "maand" ? ym : ym.slice(5, 7), van: monthStart(y, m), tot: monthEnd(y, m) };
}

/** Every `YYYY-MM` the period touches. */
export function monthsOf(p: Period): string[] {
  const out: string[] = [];
  let y = Number(p.van.slice(0, 4));
  let m = Number(p.van.slice(5, 7));
  const last = p.tot.slice(0, 7);
  for (;;) {
    const ym = `${y}-${String(m).padStart(2, "0")}`;
    if (ym > last) return out;
    out.push(ym);
    if (++m > 12) {
      m = 1;
      y++;
    }
  }
}

/** How many rows per station a period gives in this mode at most. */
export function bucketCount(per: Per, p: Period): number {
  return new Set(monthsOf(p).map((ym) => extentOf(per, ym, p).label)).size;
}

/**
 * Bytes of one JSON row: the fixed part (station, periode, compleet; the longest label) plus the fields of each chosen
 * group. Measured on full rows (temperatuur 17 fields in all, neerslag 6, zon 3, wind 5) and rounded up a little.
 */
const ROW_FIXED_BYTES = 70;
const GROUP_BYTES: Readonly<Record<Group, number>> = { temperatuur: 240, neerslag: 105, zon: 45, wind: 110 };

/** Estimated JSON bytes of `rows` rows of these groups. */
export function estimateBytes(groups: readonly Group[], rows: number): number {
  return rows * groups.reduce((n, g) => n + GROUP_BYTES[g], ROW_FIXED_BYTES);
}

const WIDENED: Readonly<Partial<Record<Per, string>>> = { maand: "months", jaar: "years", seizoen: "seasons" };

export interface Widened {
  period: Period;
  /** The note saying the period grew to whole buckets, or null when it already was one (or `per` has no edges). */
  note: string | null;
}

/** The season (whole) that holds the day. */
function seasonAt(day: string): Extent {
  return extentOf("seizoen", day.slice(0, 7), { van: day, tot: day });
}

/**
 * Seasons follow the KNMI convention: a season belongs to the year it ends in, so a period holds the seasons whose END
 * lies in it (van 2025 → winter 2024/25 … herfst 2025, no winter 2025/26). The period grows to those whole seasons;
 * when none ends inside it, to the season holding van.
 */
function widenSeasons(p: Period): Period {
  const first = seasonAt(p.van);
  const last = seasonAt(p.tot);
  const end = last.tot <= p.tot ? last : seasonAt(addDays(last.van, -1));
  return { van: first.van, tot: end.tot < first.tot ? first.tot : end.tot };
}

/**
 * maand and jaar rows are whole buckets: van moves to the start of its bucket and tot to the end of its bucket;
 * seizoen follows `widenSeasons`. So no row labels half a bucket as whole. The clamp to the latest data day comes after.
 */
export function widenPeriod(per: Per, p: Period): Widened {
  const unit = WIDENED[per];
  if (unit === undefined) return { period: p, note: null };
  const period = per === "seizoen" ? widenSeasons(p) : { van: extentOf(per, p.van.slice(0, 7), p).van, tot: extentOf(per, p.tot.slice(0, 7), p).tot };
  const same = period.van === p.van && period.tot === p.tot;
  const verb = period.tot < p.tot ? "set" : "widened";
  return { period, note: same ? null : `period ${verb} to whole ${unit}: ${period.van}/${period.tot}` };
}

/** Days of `e` inside `p`. */
function overlap(e: Period, p: Period): number {
  const van = e.van > p.van ? e.van : p.van;
  const tot = e.tot < p.tot ? e.tot : p.tot;
  return van > tot ? 0 : daysInclusive(van, tot);
}

// ---- statistics ----

type Row = Record<string, unknown>;

const MAIN_N: Readonly<Record<Group, SumKey>> = { temperatuur: "tgN", neerslag: "rhN", zon: "sqN", wind: "fgN" };

function mean(sum: number, n: number): number | null {
  return n > 0 ? round(sum / n / 10, 1) : null;
}

function tenth(v: number | null): number | null {
  return v === null ? null : round(v / 10, 1);
}

function dateOf(e: Ext): string | null {
  return e.v === null ? null : e.d;
}

/** A threshold count counts the days with the value; no day with the value → null, not 0. */
function count(n: number, of: number): number | null {
  return of > 0 ? n : null;
}

function tempStats(a: Acc, missing: number): Row {
  return {
    tgGem: mean(a.tgS, a.tgN),
    tnGem: mean(a.tnS, a.tnN),
    txGem: mean(a.txS, a.txN),
    tnMin: tenth(a.tnMin.v),
    tnMinDatum: dateOf(a.tnMin),
    txMax: tenth(a.txMax.v),
    txMaxDatum: dateOf(a.txMax),
    vorstdagen: count(a.frost, a.tnN),
    ijsdagen: count(a.ijs, a.txN),
    strengeVorstdagen: count(a.streng, a.tnN),
    warmeDagen: count(a.warm, a.txN),
    zomerseDagen: count(a.zomer, a.txN),
    tropischeDagen: count(a.trop, a.txN),
    tgOntbrekend: missing,
  };
}

function rainStats(a: Acc, missing: number): Row {
  return {
    rhSom: a.rhN > 0 ? tenth(a.rhS) : null,
    rhMax: tenth(a.rhMax.v),
    rhMaxDatum: dateOf(a.rhMax),
    natteDagen: count(a.nat, a.rhN),
    zeerNatteDagen: count(a.zeer, a.rhN),
    rhOntbrekend: missing,
  };
}

function sunStats(a: Acc, missing: number): Row {
  return { sqSom: a.sqN > 0 ? tenth(a.sqS) : null, spGem: a.spN > 0 ? round(a.spS / a.spN, 1) : null, sqOntbrekend: missing };
}

function windStats(a: Acc, missing: number): Row {
  return { fgGem: mean(a.fgS, a.fgN), fhxMax: tenth(a.fhxMax.v), fhxMaxDatum: dateOf(a.fhxMax), fxxMax: tenth(a.fxxMax.v), fxxMaxDatum: dateOf(a.fxxMax), fgOntbrekend: missing };
}

const STATS: Readonly<Record<Group, (a: Acc, missing: number) => Row>> = { temperatuur: tempStats, neerslag: rainStats, zon: sunStats, wind: windStats };

/** Stats of the chosen groups; `inside` = calendar days of the bucket inside the period. */
function statsOf(a: Acc, groups: readonly Group[], inside: number): Row {
  const out: Row = {};
  for (const g of groups) Object.assign(out, STATS[g](a, Math.max(0, inside - a[MAIN_N[g]])));
  return out;
}

/** The day counts a group's means, sums and day counts need: a month lacking one of these days is not used for them. */
const CORE_N: Readonly<Record<Group, readonly SumKey[]>> = { temperatuur: ["tgN", "tnN", "txN"], neerslag: ["rhN"], zon: ["sqN"], wind: ["fgN"] };
/**
 * Columns judged on their own: a station may have the group and never have had these (gusts in early years), so
 * only a gap in a month that does have them counts.
 */
const OWN_N: Readonly<Partial<Record<Group, readonly SumKey[]>>> = { zon: ["spN"], wind: ["fhxN", "fxxN"] };

/** A group shows something when any of its columns has a value: TN and TX without TG are still a row. */
function present(a: Acc, g: Group): boolean {
  return [...CORE_N[g], ...(OWN_N[g] ?? [])].some((k) => a[k] > 0);
}

/** The groups that decide `compleet`: the measured ones, and any other that shows a value. */
function judged(a: Acc, c: Ctx): Group[] {
  return c.groups.filter((g) => (c.measured ?? c.groups).includes(g) || present(a, g));
}

/** Fully inside the period and not one day missing in any value the chosen groups show. */
function complete(a: Acc, groups: readonly Group[], inside: number, full: number): boolean {
  return inside === full && groups.every((g) => CORE_N[g].every((k) => a[k] === inside) && (OWN_N[g] ?? []).every((k) => a[k] === 0 || a[k] === inside));
}

/**
 * The kalendermaand stats averaged over the years (the rest is extremes with dates, or missing counts), each with the
 * column it comes from: only the months complete for that column are averaged.
 */
const COLUMN_OF: Readonly<Record<string, SumKey>> = {
  tgGem: "tgN", tnGem: "tnN", vorstdagen: "tnN", strengeVorstdagen: "tnN",
  txGem: "txN", ijsdagen: "txN", warmeDagen: "txN", zomerseDagen: "txN", tropischeDagen: "txN",
  rhSom: "rhN", natteDagen: "rhN", zeerNatteDagen: "rhN", sqSom: "sqN", spGem: "spN", fgGem: "fgN",
};

/** The columns other than a group's main one that means are taken from. */
const SIDE_COLUMNS: Readonly<Partial<Record<SumKey, string>>> = { tnN: "TN", txN: "TX", spN: "SP" };

/** The column that says over how many years a group's figures are, where the groups of a station differ. */
const YEARS_KEY: Readonly<Record<Group, string>> = { temperatuur: "tgJaren", neerslag: "rhJaren", zon: "sqJaren", wind: "fgJaren" };

function averaged(list: readonly Row[], key: string): number | null {
  let sum = 0;
  let n = 0;
  for (const r of list) {
    const v = r[key];
    if (typeof v === "number") {
      sum += v;
      n++;
    }
  }
  return n > 0 ? round(sum / n, 1) : null;
}

export interface Ctx {
  per: Per;
  groups: readonly Group[];
  /** The period after clamping to the latest data day. */
  period: Period;
  /** The chosen groups this station measures (its profile): only these decide `compleet`. Default: all `groups`. */
  measured?: readonly Group[];
  /** Spans KNMI gave no rows for although it should, or might, have: buckets that touch them are left out. */
  missing?: readonly Period[];
}

/** Labels of the buckets that touch a missing span (kalendermaand: the calendar months it holds), never a low sum. */
function missingLabels(c: Ctx): Set<string> {
  const spans = c.missing ?? [];
  if (!spans.length) return new Set();
  // the spans are a handful (decades), so this stays linear in the months
  const touched = monthsOf(c.period).map((ym) => extentOf(c.per, ym, c.period)).filter((e) => spans.some((s) => overlap(e, s) > 0));
  return new Set(touched.map((e) => e.label));
}

interface Part {
  acc: Acc;
  ext: Extent;
}

interface Bucket {
  ext: Extent;
  /** The month accumulators of the bucket with their own spans, in month order. */
  parts: Part[];
}

function bucketsOf(st: State, c: Ctx): Bucket[] {
  const by = new Map<string, Bucket>();
  for (const [ym, acc] of [...st.months].sort((x, y) => (x[0] < y[0] ? -1 : 1))) {
    const ext = extentOf(c.per, ym, c.period);
    let b = by.get(ext.label);
    if (!b) {
      b = { ext, parts: [] };
      by.set(ext.label, b);
    }
    b.parts.push({ acc, ext: extentOf("maand", ym, c.period) });
  }
  const missing = missingLabels(c);
  return [...by.values()].filter((b) => !missing.has(b.ext.label));
}

function mergedOf(parts: readonly Part[]): Acc {
  const t = newAcc();
  for (const p of parts) merge(t, p.acc);
  return t;
}

/** The columns of the groups that lack a day within `inside` days. */
function gapsOf(a: Acc, groups: readonly Group[], inside: number): SumKey[] {
  return groups.flatMap((g) => [...CORE_N[g].filter((k) => a[k] !== inside), ...(OWN_N[g] ?? []).filter((k) => a[k] > 0 && a[k] !== inside)]);
}

/** Columns that lack days in a row that is not `compleet` and shows no other sign of it. */
interface Gaps {
  columns: string[];
  periods: string[];
}

interface Gapped {
  periode: string;
  keys: SumKey[];
}

function gapsIn(found: readonly Gapped[]): Gaps | undefined {
  const hit = found.filter((f) => f.keys.length > 0);
  if (hit.length === 0) return undefined;
  const columns = [...new Set(hit.flatMap((f) => f.keys.map((k) => k.slice(0, -1).toUpperCase())))];
  return { columns, periods: hit.map((f) => f.periode) };
}

/** The gaps of an incomplete row whose `...Ontbrekend` columns are all 0: those count the main columns only. */
function unexplained(b: Bucket, c: Ctx): Gapped {
  const a = mergedOf(b.parts);
  const inside = overlap(b.ext, c.period);
  const groups = judged(a, c);
  // an unmeasured group without a value is not judged: its ...Ontbrekend does not explain the row
  const counted = groups.every((g) => a[MAIN_N[g]] === inside);
  const whole = complete(a, groups, inside, daysInclusive(b.ext.van, b.ext.tot));
  return { periode: b.ext.label, keys: counted && !whole ? gapsOf(a, groups, inside) : [] };
}

function plainRow(station: number, b: Bucket, c: Ctx): Row | null {
  const a = mergedOf(b.parts);
  if (!c.groups.some((g) => present(a, g))) return null;
  const inside = overlap(b.ext, c.period);
  return { station, periode: b.ext.label, compleet: complete(a, judged(a, c), inside, daysInclusive(b.ext.van, b.ext.tot)), ...statsOf(a, c.groups, inside) };
}

function insideOf(p: Part, c: Ctx): number {
  return overlap(p.ext, c.period);
}

function fullDays(p: Part): number {
  return daysInclusive(p.ext.van, p.ext.tot);
}

/** The months of the bucket that lie in the period and lack no day of the column. */
function fullMonths(b: Bucket, c: Ctx, column: SumKey): Part[] {
  return b.parts.filter((p) => insideOf(p, c) === fullDays(p) && p.acc[column] === fullDays(p));
}

function sameMonths(a: readonly Part[], b: readonly Part[]): boolean {
  return a.length === b.length && a.every((p) => b.includes(p));
}

/** One group of a calendar month: extremes over all its data, each mean over the months complete for its column. */
function calendarGroup(all: Acc, b: Bucket, c: Ctx, g: Group): { stats: Row; years: number; fewer: string[] } {
  const stats = STATS[g](all, 0);
  const main = fullMonths(b, c, MAIN_N[g]);
  const fewer = new Set<string>();
  for (const k of Object.keys(stats)) {
    const column = COLUMN_OF[k];
    if (column === undefined) continue;
    const used = fullMonths(b, c, column);
    stats[k] = averaged(used.map((p) => STATS[g](p.acc, 0)), k);
    const name = SIDE_COLUMNS[column];
    if (name !== undefined && all[column] > 0 && !sameMonths(used, main)) fewer.add(name);
  }
  return { stats, years: main.length, fewer: [...fewer] };
}

interface CalendarRow {
  row: Row;
  years: Map<Group, number>;
  /** The groups with a value in this calendar month, complete or not. */
  has: Group[];
  fewer: string[];
  gaps: Gapped;
}

function calendarRow(station: number, b: Bucket, c: Ctx, occurrences: number): CalendarRow | null {
  const all = mergedOf(b.parts);
  const has = c.groups.filter((g) => present(all, g));
  if (has.length === 0) return null;
  const years = new Map<Group, number>();
  const fewer: string[] = [];
  const row: Row = {};
  for (const g of c.groups) {
    const got = calendarGroup(all, b, c, g);
    years.set(g, got.years);
    fewer.push(...got.fewer);
    Object.assign(row, got.stats);
  }
  const groups = judged(all, c);
  const whole = b.parts.filter((p) => complete(p.acc, groups, insideOf(p, c), fullDays(p))).length;
  // the ...Ontbrekend columns of a calendar month say nothing: name every column with a gap
  const keys = whole === occurrences ? [] : b.parts.flatMap((p) => gapsOf(p.acc, groups, insideOf(p, c)));
  return { row: { station, periode: b.ext.label, compleet: whole === occurrences, ...row }, years, has, fewer, gaps: { periode: b.ext.label, keys } };
}

/** `jaren` once where the groups with data agree in every row, else one column per group. */
function withYears(found: readonly CalendarRow[], groups: readonly Group[]): Row[] {
  // a group the station has no value of at all says nothing about the years of the others
  const seen = groups.filter((g) => found.some((f) => f.has.includes(g)));
  const agree = found.every((f) => new Set(seen.map((g) => f.years.get(g))).size <= 1);
  return found.map(({ row, years }) => {
    const { station, periode, compleet, ...stats } = row;
    const jaren = agree ? { jaren: seen[0] === undefined ? 0 : years.get(seen[0]) } : Object.fromEntries(groups.map((g) => [YEARS_KEY[g], years.get(g)]));
    return { station, periode, compleet, ...jaren, ...stats };
  });
}

export interface StationRows {
  rows: Row[];
  /** Buckets of the period without any value of the chosen groups (none for kalendermaand), left out. */
  leftOut: number;
  /** Share of the period's days with a value for the main code of the first chosen group, 2 decimals. */
  dekking: number;
  /** kalendermaand: columns whose means rest on other years than `jaren`. */
  fewer?: string[];
  gaps?: Gaps;
}

function calendarRows(station: number, st: State, c: Ctx): { rows: Row[]; fewer: string[]; gaps: Gapped[] } {
  const months = monthsOf(c.period);
  const found = bucketsOf(st, c).flatMap<CalendarRow>((b) => calendarRow(station, b, c, months.filter((ym) => ym.slice(5, 7) === b.ext.label).length) ?? []);
  const rows = withYears(found, c.groups).sort((x, y) => String(x.periode).localeCompare(String(y.periode)));
  return { rows, fewer: [...new Set(found.flatMap((f) => f.fewer))].sort(), gaps: found.map((f) => f.gaps).sort((x, y) => x.periode.localeCompare(y.periode)) };
}

/** All rows of one station; a bucket without any value is left out (counted, but not for kalendermaand). */
export function stationRows(station: number, st: State, c: Ctx): StationRows {
  const calendar = c.per === "kalendermaand" ? calendarRows(station, st, c) : undefined;
  const buckets = calendar ? [] : bucketsOf(st, c);
  const rows: Row[] = calendar?.rows ?? buckets.flatMap<Row>((b) => plainRow(station, b, c) ?? []);
  const gaps = gapsIn(calendar?.gaps ?? buckets.map((b) => unexplained(b, c)));
  // expected labels of the period minus rows: also the buckets before the station's first data (no CSV rows at all)
  const leftOut = c.per === "kalendermaand" ? 0 : bucketCount(c.per, c.period) - rows.length - missingLabels(c).size;
  const main = MAIN_N[c.groups[0] ?? "temperatuur"];
  let n = 0;
  for (const a of st.months.values()) n += a[main];
  return { rows, leftOut, dekking: coverageShare(n, daysInclusive(c.period.van, c.period.tot)), ...(calendar?.fewer.length ? { fewer: calendar.fewer } : {}), ...(gaps ? { gaps } : {}) };
}

/** Where the data really ends: the asked end, or, when that is within ten days of today, the newest day in the data. */
export function effectiveEnd(clampedTot: string, newest: string, today: string): string {
  if (newest === "" || clampedTot < addDays(today, -10)) return clampedTot;
  return newest < clampedTot ? newest : clampedTot;
}
