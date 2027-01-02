/**
 * The core data query: one server call filtered on geo + category + periods, selecting only the topics needed;
 * months are summed client-side into the requested period groups; optional per-1000 rates from CBS population.
 */
import { Effect } from "effect";
import { fromPure, inputError, type ToolInputError } from "../../core/errors.ts";
import { assertCells, fitting, inTurn, MAX_CELLS, type Factor } from "../../core/value-limit.ts";
import { CAP, DATA_STALE_S, DATA_TTL, UNSTAMPED_DATA_TTL, derivedRows, rowsUrl, SOURCE, type Pol, type PolFn, type RawRow } from "./client.ts";
import { catKey, dim, geoKey, NO_STAMP, tableStamp, topics, type DimItem, type Prop } from "./meta.ts";
import type { Population } from "../cbs/lib.ts";
import { population } from "./population.ts";
import { DATASETS, geoTitles, isWijkBuurt, plainName, tableFor, type DatasetName, type Geo } from "./regions.ts";
import { periodFilter, resolveCategories, resolvePeriodGroups } from "./selection.ts";
import { pushTo } from "../../lib/multimap.ts";
import { num, round } from "../../lib/numbers.ts";
import { and, lit, or } from "../../lib/odata.ts";
import { slug } from "../../lib/text.ts";
import { pad } from "./text.ts";

export type Val = string | number | null | undefined;

/** One output row: region × category × period group, one key per topic (title slug). */
export interface Cell {
  regio: string;
  code: string;
  soort?: string;
  soortCode?: string;
  periode: string;
  [topic: string]: Val;
}

export interface QuerySpec {
  ds: DatasetName;
  geos?: Geo[];
  /** Geo code prefix instead of a list (`GM`, `BU0363`): every area of that level. */
  prefix?: string;
  /** Category spec (see selection.ts); default the total. */
  soort?: string | undefined;
  periode?: string | undefined;
  /** Period groups already worked out (compare.ts narrows a year to some of its months): used instead of `periode`, from the monthly table. */
  groups?: Map<string, string[]> | undefined;
  /** Analysis mode: fetch only the main topic (`topic`, else the first count) plus `extra` keys. */
  one?: boolean;
  topic?: string | undefined;
  extra?: string[];
  /** Fetch region titles (off for big wijk/buurt lists: titles are looked up for the output rows only). */
  titles?: boolean;
  /** Add inwoners + per-1000 columns. */
  rates?: boolean;
  /** Refuse before fetching when regions × categories × periods is above this (output rows of a data table). */
  maxRows?: number | undefined;
  /** The caller folds the periods into one row per region × category (year_to_date): not counted for maxRows. */
  collapsePeriods?: boolean;
  /** The caller folds the periods into this many output periods per region × category (seasonality: 12). */
  rowPeriods?: number;
  /** The hint when maxRows refuses (default: narrow regions, categories, periods). */
  rowHint?: string;
  /** What the caller of the tool cannot ask less of: a refusal names no number for it. */
  fixed?: readonly Choice[];
  /** The period labels of each of two compared periods: a number of months or years is then named for each. */
  compared?: readonly ReadonlySet<string>[];
}

export type Choice = "periods" | "regions" | "categories";

export interface QueryResult {
  table: string;
  cells: Cell[];
  topics: Prop[];
  bevolking?: string[];
  /** Summed periods with months missing in the source (a topic null in some months): the sum covers fewer months. */
  onvolledig?: string[];
  /** Per partial cell: the topics (output keys) known in some but not all of its months. Not output. */
  partial?: Map<Cell, Set<string>>;
}

/** A percentage topic and the counts it is a share of (output keys). */
export interface PctParts {
  num: string;
  den: string;
  decimals: number;
}

/**
 * Percentage topics that can be recomputed from their counts (output keys of the reachable tables, verified
 * 2026-12): over summed months or several periods the share is 100·Σnum/Σden, never a sum or mean of percentages.
 * Other % topics can only be shown per single period.
 */
const PCT_PARTS: Readonly<Record<string, PctParts>> = {
  // 47008NED Reactietijd Prio 1: share of meldingen answered within 15 minutes (1 decimal)
  reactietijd_0_tot_15_minuten_relatief: { num: "reactietijd_0_tot_15_minuten", den: "totaal", decimals: 1 },
  // 47025NED ophelderingspercentage (whole %)
  ophelderingen_pct: { num: "ophelderingen", den: "geregistreerde_misdrijven", decimals: 0 },
};

/** Counts behind a % topic (by output key), or undefined when it can't be recomputed. */
export function pctParts(key: string): PctParts | undefined {
  return PCT_PARTS[key];
}

/** A % from summed counts; null when a count is missing or the base is 0. */
export function pctFrom(numerator: number | null, denominator: number | null, decimals: number): number | null {
  return numerator != null && denominator ? round((100 * numerator) / denominator, decimals) : null;
}

/** Most incomplete sums listed by name; the rest are counted. */
const MAX_ONVOLLEDIG = 20;

/** The topic an analysis uses: `want` by title fragment or key, else the first count (not a %). */
export function pickTopic(tps: readonly Prop[], want?: string): Prop {
  let p: Prop | undefined;
  if (want) {
    const s = slug(want);
    p = tps.find((x) => slug(x.Title).includes(s) || x.Key === want);
  } else p = tps.find((x) => x.Unit !== "%") ?? tps[0];
  if (!p) throw inputError(`no topic matches "${want ?? ""}"`, `Topics: ${tps.map((x) => slug(x.Title)).join(", ")}.`);
  return p;
}

/** Add inwoners + per-1000 rates to cells (count topics only; % and string topics skipped). */
export function addRates(cells: Cell[], tps: readonly Prop[], prefix?: string): Pol<string[]> {
  const years = new Set<number>();
  const codes = new Set<string>();
  for (const c of cells) {
    years.add(Number(c.periode.slice(0, 4)));
    codes.add(c.code);
  }
  return Effect.map(population([...codes], [...years], prefix), (pop) => applyRates(cells, tps, pop));
}

/** inwoners and `<topic>_per_1000` onto each cell. */
function applyRates(cells: Cell[], tps: readonly Prop[], pop: Population): string[] {
  const keys: string[] = [];
  for (const p of tps) if (p.Unit !== "%" && p.Datatype !== "String") keys.push(slug(p.Title));
  for (const c of cells) {
    const n = pop.get(c.code, Number(c.periode.slice(0, 4)));
    c.inwoners = n;
    // a handful of topics per cell
    for (const k of keys) {
      const v = num(c[k]);
      c[`${k}_per_1000`] = n && v != null ? round((1000 * v) / n, 2) : null;
    }
  }
  return pop.bron;
}

/** Geo level of a query: the prefix's, else the regions' (one level per call), else Nederland. */
function queryKind(q: QuerySpec): string {
  const kinds = new Set((q.geos ?? []).map((g) => g.kind));
  if (kinds.size > 1) assertOneLevel([...kinds]);
  return q.prefix?.slice(0, 2) ?? [...kinds][0] ?? "NL";
}

/** Regions of several kinds share one table only when they are all gemeente/regio, or all wijk/buurt. */
function assertOneLevel(ks: readonly string[]): void {
  if (ks.some((k) => k === "WP" || isWijkBuurt(k)) && !ks.every(isWijkBuurt))
    throw inputError("a mix of gemeente/regio, woonplaats and wijk/buurt codes needs separate calls", "Ask one level per call.");
}

/** Every group is a whole year: a JJ key, or a year summed from its months. */
export function onlyWholeYears(groups: ReadonlyMap<string, readonly string[]>): boolean {
  for (const ks of groups.values()) if (ks.length <= 1 && !(ks[0] ?? "").includes("JJ")) return false;
  return true;
}

interface TablePlan {
  t: string;
  groups: Map<string, string[]>;
}

/** The table for the level and the period groups against its code list. */
export const tableAndGroups = Effect.fn("politie.tableAndGroups")(function* (ds: DatasetName, kind: string, periode: string | undefined): PolFn<TablePlan> {
  // wijk/buurt: complete years come from the yearly table, everything else from the monthly one
  const t = yield* fromPure(() => tableFor(ds, kind, false));
  const groups = yield* resolvePeriodGroups(t, periode);
  const tj = DATASETS[ds].wijkJaar;
  if (!isWijkBuurt(kind) || !tj || tj === t || !onlyWholeYears(groups)) return { t, groups };
  // the yearly table is a shortcut: any failure keeps the monthly one
  const gj = yield* Effect.orElseSucceed(resolvePeriodGroups(tj, periode), () => null);
  if (gj && [...gj.values()].every((ks) => ks.length === 1)) return { t: tj, groups: gj };
  return { t, groups };
});

/** Topics to fetch: every number topic, or in analysis mode the main one plus `extra`. */
function selectTopics(all: Prop[], q: QuerySpec): Prop[] {
  if (!q.one) return all;
  const main = pickTopic(all, q.topic);
  const extra = new Set(q.extra ?? []);
  // a % over summed months is recomputed from its counts: fetch them along
  const parts = main.Unit === "%" ? pctParts(slug(main.Title)) : undefined;
  if (parts) for (const p of all) if (slug(p.Title) === parts.num || slug(p.Title) === parts.den) extra.add(p.Key);
  return all.filter((p) => p === main || extra.has(p.Key));
}

/**
 * Source rows above which a query is refused. The ODataApi answers up to CAP (10 000) rows; above that the ODataFeed
 * pages by 10 000 rows in about 0.8 s a page (measured 2026-12-19: 47022NED, buurten, one topic 0.75 s, every topic
 * 0.8 s, 1.0-1.4 MB a page), so 100 000 rows are 10 pages, about 10 s of download: far inside the 180 s deadline, with
 * room for slow days, retries and the fold. A nationwide buurt query over 7 months is 105 000 rows and is refused.
 */
export const MAX_ROWS = 100_000;
/** The most a tool's `maxRows` can be raised to. */
export const MAX_ROWS_CEILING = 100_000;
/** A police row costs what two to three CBS values cost: how a read counts against the places for large reads. */
const VALUES_PER_ROW = 2.5;

/**
 * Areas of a whole level; any other level has at most OTHER_AREAS. Measured on 47022NED in January 2027: 3 444 wijken
 * and 14 821 buurten, rounded up.
 */
const LEVEL_AREAS: Readonly<Record<string, number>> = { BU: 15_000, WK: 3_500, WP: 2_600 };
/** Areas of one level inside one gemeente (`BU0363`), at most. */
const GEMEENTE_AREAS: Readonly<Record<string, number>> = { BU: 550, WK: 130 };
const OTHER_AREAS = 450;

/** The listed regions, else every area the prefix can name. */
function areaCount(q: Pick<QuerySpec, "geos" | "prefix">): number {
  if (q.geos?.length) return q.geos.length;
  const prefix = q.prefix ?? "";
  const areas = prefix.length > 2 ? GEMEENTE_AREAS : LEVEL_AREAS;
  return areas[prefix.slice(0, 2)] ?? OTHER_AREAS;
}

/** Source rows a query reads at most: areas × period keys × categories. */
export function estimateRows(q: Pick<QuerySpec, "geos" | "prefix">, periodKeys: number, cats: readonly DimItem[] | null): number {
  return areaCount(q) * periodKeys * (cats?.length ?? 1);
}

/**
 * Whether a query reads more than the ODataApi cap (10 000 rows), so it goes straight to the ODataFeed: one request,
 * not a refused one first. A smaller estimate takes the ODataApi first, which falls back to the feed on its own.
 */
export function useFeed(q: Pick<QuerySpec, "geos" | "prefix">, periodKeys: number, cats: readonly DimItem[] | null): boolean {
  return estimateRows(q, periodKeys, cats) > CAP;
}

/** Refuse a query too big for one answer; `ask` names what would pass. */
export function checkFeedBudget(est: number, ask = ""): void {
  if (est <= MAX_ROWS) return;
  throw inputError(
    `this selection reads about ${est} rows from the source (more than ${MAX_ROWS})`,
    `${ask ? `${ask} ` : ""}Add within a gemeente (regions inside one gemeente), or pick a complete year (one row per buurt in the yearly table), or fewer regions, categories or months.`,
  );
}

/** The refusal when more rows arrive than the estimate, which no number can be named for. */
function tooManyRead() {
  return inputError(`this selection reads more than ${MAX_ROWS} rows from the source, the most one answer reads`, "Ask for fewer months, regions or categories.");
}

/** How many times its own estimate a request may bring: the indeling behind the estimate can lag behind the data. */
const SHARE_MARGIN = 4;
/** What any request may bring: one answer of the ODataApi. */
const SMALL_PART = CAP;

/**
 * The limit on the rows of one request, from the estimate of what it names: both follow from the URL, so callers that
 * share a request agree on it. A small question stays small whatever arrives.
 */
function partLimit(estimate: number): { maxRows: number; refusal: () => ToolInputError } {
  const maxRows = Math.min(MAX_ROWS, Math.max(SMALL_PART, SHARE_MARGIN * estimate));
  if (maxRows === MAX_ROWS) return { maxRows, refusal: tooManyRead };
  return {
    maxRows,
    refusal: () => inputError(`one request of this selection brought more than ${maxRows} rows, several times what it names`, "Ask for fewer months, regions or categories."),
  };
}

/** A whole or incomplete year, as periodGroups labels it. */
export const YEAR_LABEL = /^\d{4}( \(t\/m .+\))?$/;

/** What a query multiplies. `periods` counts the periods of the answer, `keys` those read for them. */
interface Size {
  keys: number;
  periods: number;
  areas: number;
  /** Regions as the rows of an answer count them: the listed ones, else 1. */
  listed: number;
  cats: number;
}

/** One thing the caller can ask less of, and the size with only `n` of it. */
interface Option extends Factor {
  kind: Choice;
  apply: (s: Size, n: number) => Size;
}

/** `sum[n]` is the period keys of the `n` longest groups of a period. */
function longestSums(groups: readonly (readonly string[])[]): number[] {
  const sum = [0];
  for (const n of groups.map((ks) => ks.length).sort((a, b) => b - a)) sum.push((sum.at(-1) ?? 0) + n);
  return sum;
}

/**
 * Years when every period is one, else months; a suggestion of `n` years holds for the `n` with the most months.
 * Of two compared periods both must keep the same number, so the number named is what each of them can ask.
 */
function periodOption(groups: ReadonlyMap<string, readonly string[]>, size: Size, compared?: readonly ReadonlySet<string>[]): Option {
  const sides = compared?.map((labels) => [...labels].map((l) => groups.get(l) ?? [])) ?? [[...groups.values()]];
  const note = compared && (() => " in each of the two periods");
  const inYears = [...groups.keys()].every((k) => YEAR_LABEL.test(k));
  const sums = sides.map(longestSums);
  const count = Math.max(...sums.map((sum) => (inYears ? sum.length - 1 : (sum.at(-1) ?? 0))));
  const keysOf = (n: number): number => {
    if (!inYears) return sides.length * n;
    let keys = 0;
    for (const sum of sums) keys += sum[Math.min(n, sum.length - 1)] ?? 0;
    return keys;
  };
  return {
    kind: "periods",
    name: inYears ? "years" : "months",
    count,
    ...(note ? { note } : {}),
    // compared periods can share months, so their sum can exceed what is read
    apply: (s, n) => ({ ...s, keys: Math.min(s.keys, keysOf(n)), periods: Math.min(s.periods, sides.length * n) }),
  };
}

function options(q: QuerySpec, groups: ReadonlyMap<string, readonly string[]>, size: Size): Option[] {
  const all: Option[] = [
    periodOption(groups, size, q.compared),
    // only listed regions can be fewer: a level has the areas it has
    { kind: "regions", name: "regions", count: q.geos?.length ?? 1, apply: (s, n) => ({ ...s, areas: n, listed: n }) },
    { kind: "categories", name: "categories", count: size.cats, apply: (s, n) => ({ ...s, cats: n }) },
  ];
  return all.filter((o) => !q.fixed?.includes(o.kind));
}

function sourceRows(s: Size): number {
  return s.areas * s.keys * s.cats;
}

/** Rows of the answer, as maxRows counts them. */
function answerRows(q: QuerySpec, s: Size): number {
  return (q.collapsePeriods ? 1 : (q.rowPeriods ?? s.periods)) * s.listed * s.cats;
}

/** Cells per row of a data table (regio, code, soort, soortCode, periode, topics, rate columns); 0 for an analysis. */
function answerColumns(q: QuerySpec, tps: readonly Prop[]): number {
  if (q.one) return 0;
  if (!q.rates) return 5 + tps.length;
  let counts = 0;
  for (const p of tps) if (p.Unit !== "%") counts++;
  return 5 + tps.length + 1 + counts;
}

/** The checks that refuse a size. */
function fits(q: QuerySpec, s: Size, columns: number): boolean {
  if (sourceRows(s) > MAX_ROWS) return false;
  if (q.maxRows === undefined) return true;
  const rows = answerRows(q, s);
  return rows <= MAX_ROWS_CEILING && rows * columns <= MAX_CELLS;
}

/** What to ask instead, with numbers that pass (and the maxRows they need, when above the call's own). */
function askLess(q: QuerySpec, groups: ReadonlyMap<string, readonly string[]>, size: Size, columns: number): string {
  const choices = options(q, groups, size);
  const sizeWith = (counts: readonly number[]): Size =>
    // a handful of choices; an unchanged one keeps the size as it is
    choices.reduce((s, o, i) => ((counts[i] ?? o.count) < o.count ? o.apply(s, counts[i] ?? o.count) : s), size);
  const note = (counts: readonly number[]): string => {
    const rows = answerRows(q, sizeWith(counts));
    return q.maxRows !== undefined && rows > q.maxRows ? ` (with maxRows ${rows})` : "";
  };
  return fitting(choices, (counts) => fits(q, sizeWith(counts), columns), note);
}

/**
 * Every check on the size of a question, before any data request: the source rows it reads, then the cells and the
 * rows of its answer (so nobody is told to raise maxRows for what is refused anyway). Returns the source rows.
 */
export function checkSize(q: QuerySpec, groups: ReadonlyMap<string, readonly string[]>, cats: readonly DimItem[] | null, tps: readonly Prop[]): number {
  const keys = new Set<string>();
  for (const ks of groups.values()) for (const k of ks) keys.add(k);
  const size: Size = { keys: keys.size, periods: groups.size, areas: areaCount(q), listed: q.geos?.length ?? 1, cats: cats?.length ?? 1 };
  const columns = answerColumns(q, tps);
  const source = sourceRows(size);
  if (source > MAX_ROWS) checkFeedBudget(source, askLess(q, groups, size, columns));
  if (q.maxRows !== undefined) checkAnswer(q, q.maxRows, answerRows(q, size), columns, () => askLess(q, groups, size, columns));
  return source;
}

/** Refuses an answer of too many cells, or of more rows than maxRows. */
function checkAnswer(q: QuerySpec, maxRows: number, rows: number, columns: number, ask: () => string): void {
  if (rows * columns > MAX_CELLS) assertCells(rows, columns, ask());
  if (rows <= maxRows) return;
  throw inputError(
    `this selection gives up to ${rows} rows (more than maxRows ${maxRows})`,
    rows > MAX_ROWS_CEILING
      ? ask()
      : (q.rowHint ??
          "Narrow it: fewer regions, one category instead of 'alle', fewer periods (a year instead of laatste:N months), or raise maxRows if you really need every row."),
  );
}

/**
 * Longest request URL sent to dataderden, measured on the normalised URL as sent (after fetch encodes ' as %27): it
 * answers 7 309 characters and refuses 8 069 with HTTP 400 "request headers too long" (probed 2026-12-19, period
 * OR-lists on 47022NED; a 179-month filter alone is about 6.9 KB). The probe lengths are the URLs as built, with ' raw
 * (the Task 3 notes do not say more), so the wire lengths were at least that: this is the cautious side.
 */
export const MAX_URL = 7_300;

/**
 * The query split on its listed regions so every request URL is at most `max` characters (about 180 buurten with
 * 179 months would be 14 KB in one). Regions are sorted (code units, as in geoClause), so the same set splits the same
 * way. One part when it fits, when no regions are listed, or when a single region already exceeds it (periods and
 * categories cannot be split here; the caller refuses that). Rebuilds the URL per added region: quadratic, but the
 * list is at most about 185 codes (the 2 000-character argument cap).
 */
export function splitRegions(q: QuerySpec, urlOf: (part: QuerySpec) => string, max = MAX_URL): QuerySpec[] {
  const geos = q.geos;
  if (!geos || geos.length < 2 || urlOf(q).length <= max) return [q];
  const sorted = [...geos].sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
  const parts: Geo[][] = [];
  let cur: Geo[] = [];
  for (const g of sorted) {
    if (cur.length && urlOf({ ...q, geos: [...cur, g] }).length > max) {
      parts.push(cur);
      cur = [];
    }
    cur.push(g);
  }
  parts.push(cur);
  return parts.map((x) => ({ ...q, geos: x }));
}

/** Refuse a request whose URL one region (or a prefix) already pushes past the host limit: nothing left to split. */
export function checkPartUrls(lengths: readonly number[]): void {
  const longest = Math.max(0, ...lengths);
  if (longest <= MAX_URL) return;
  throw inputError(
    `the request would be ${longest} characters, the host limit is about 8 000`,
    "Ask for fewer months (or a complete year) or fewer categories.",
  );
}

/** Geo clause: the listed codes (padded keys), else every code with the prefix. */
export function geoClause(gk: string, q: QuerySpec): string | undefined {
  // sorted: the same regions in another order are the same request (and the same cache entry)
  if (q.geos?.length) return or(q.geos.map((g) => `${gk} eq ${lit(pad(gk, g.code))}`).sort());
  return q.prefix && `startswith(${gk},${lit(q.prefix)})`;
}

/** Category clause; none when the table has no categories or every category is asked for. */
export function catClause(ck: string | undefined, cats: readonly DimItem[] | null, catCount: number): string | undefined {
  if (!ck || !cats || cats.length >= catCount) return undefined;
  return or(cats.map((c) => `${ck} eq ${lit(c.Key.padEnd(6))}`));
}

/** Period key → the labels of the groups it is summed into (`2025,2025-03` puts March in both). */
function periodIndex(groups: ReadonlyMap<string, readonly string[]>): Map<string, string[]> {
  const p2g = new Map<string, string[]>();
  for (const [lab, ks] of groups) for (const k of ks) pushTo(p2g, k, lab);
  return p2g;
}

function catTitles(cats: readonly DimItem[] | null): Map<string, string> {
  const m = new Map<string, string>();
  for (const c of cats ?? []) m.set(c.Key, c.Title);
  return m;
}

/** A fetched topic: its key in the table, its key in the output (title slug), whether it is a %. */
interface TopicKey {
  key: string;
  out: string;
  pct: boolean;
}

interface SumContext {
  gk: string;
  ck: string | undefined;
  p2g: Map<string, string[]>;
  catTitle: Map<string, string>;
  tkeys: readonly TopicKey[];
}

/** A % topic recomputed from its counts over summed months: its index in the topics, the raw keys of its counts. */
interface PctPair {
  i: number;
  num: string;
  den: string;
  decimals: number;
}

/**
 * Running sums of one cell: the months summed, the months with a number per topic (topic order), and per % pair its
 * counts summed over the months where both are known (pair order).
 */
interface Acc {
  months: number;
  filled: number[];
  pairNum: number[];
  pairDen: number[];
  pairMonths: number[];
}

/** Summed cells by region|category|period, with their running sums and the first row (ID) each came from. */
interface Sums {
  cells: Map<string, Cell>;
  acc: Map<string, Acc>;
  first: Map<string, number>;
  pairs: PctPair[];
}

function newCell(x: SumContext, code: string, sc: string | undefined, per: string): Cell {
  if (!x.ck) return { regio: "", code, periode: per };
  return { regio: "", code, soort: x.catTitle.get(sc as string) ?? sc, soortCode: sc, periode: per };
}

/** The % topics that can be recomputed from counts that are fetched too (a handful of topics). */
function pctPairs(tkeys: readonly TopicKey[]): PctPair[] {
  const keyOf = new Map<string, string>();
  for (const tk of tkeys) keyOf.set(tk.out, tk.key);
  const out: PctPair[] = [];
  for (let i = 0; i < tkeys.length; i++) {
    const tk = tkeys[i] as TopicKey;
    const parts = tk.pct ? pctParts(tk.out) : undefined;
    const n = parts && keyOf.get(parts.num);
    const d = parts && keyOf.get(parts.den);
    if (parts && n && d) out.push({ i, num: n, den: d, decimals: parts.decimals });
  }
  return out;
}

function newAcc(topics: number, pairs: number): Acc {
  return { months: 0, filled: new Array<number>(topics).fill(0), pairNum: new Array<number>(pairs).fill(0), pairDen: new Array<number>(pairs).fill(0), pairMonths: new Array<number>(pairs).fill(0) };
}

/** Sum one row's topics into a cell, counting per topic the months with a number. A null keeps an absent topic null. */
function addTopics(c: Cell, r: RawRow, tkeys: readonly TopicKey[], filled: number[]): void {
  for (let i = 0; i < tkeys.length; i++) {
    const tk = tkeys[i] as TopicKey;
    const raw = r[tk.key];
    if (typeof raw !== "number") {
      c[tk.out] ??= null;
      continue;
    }
    c[tk.out] = (num(c[tk.out]) ?? 0) + raw;
    filled[i] = (filled[i] ?? 0) + 1;
  }
}

/** The counts behind each % pair, only in a month where both are known: a share of sums over the same months. */
function addPairs(a: Acc, r: RawRow, pairs: readonly PctPair[]): void {
  for (let j = 0; j < pairs.length; j++) {
    const p = pairs[j] as PctPair;
    const n = r[p.num];
    const d = r[p.den];
    if (typeof n !== "number" || typeof d !== "number") continue;
    a.pairNum[j] = (a.pairNum[j] ?? 0) + n;
    a.pairDen[j] = (a.pairDen[j] ?? 0) + d;
    a.pairMonths[j] = (a.pairMonths[j] ?? 0) + 1;
  }
}

/** Add one fetched row (one period key) to the cell of each group that holds its period. */
function addRow(s: Sums, x: SumContext, r: RawRow, ord: number): void {
  for (const per of x.p2g.get(String(r.Perioden)) ?? []) addToCell(s, x, r, per, ord);
}

function addToCell(s: Sums, x: SumContext, r: RawRow, per: string, ord: number): void {
  const code = String(r[x.gk]).trim();
  const sc = x.ck ? String(r[x.ck]).trim() : undefined;
  const id = `${code}|${sc ?? ""}|${per}`;
  let c = s.cells.get(id);
  let a = s.acc.get(id);
  if (!c || !a) {
    c = newCell(x, code, sc, per);
    a = newAcc(x.tkeys.length, s.pairs.length);
    s.cells.set(id, c);
    s.acc.set(id, a);
    // the table's own row order, so merged parts of a split query list cells as one request would
    s.first.set(id, typeof r.ID === "number" ? r.ID : ord);
  }
  a.months++;
  // months with a number, per topic: fewer than the label's months = a partial sum
  addTopics(c, r, x.tkeys, a.filled);
  addPairs(a, r, s.pairs);
}

/** Sum the fetched months into cells per region × category × period group (one pass). */
export function sumRows(data: readonly RawRow[], x: SumContext): Sums {
  const s: Sums = { cells: new Map(), acc: new Map(), first: new Map(), pairs: pctPairs(x.tkeys) };
  data.forEach((r, i) => addRow(s, x, r, i));
  return s;
}

/** The stored form of Sums: one [id, cell, running sums, first row ID] per cell (JSON has no Map). */
export interface StoredSums {
  entries: [string, Cell, Acc, number][];
  /** The source rows summed into the entries. */
  rows?: number;
}

/** The source rows behind a stored part; a value stored without the count has at least one row per entry. */
export function storedRows(st: StoredSums): number {
  return st.rows ?? st.entries.length;
}

export function packSums(s: Sums): StoredSums {
  const entries: [string, Cell, Acc, number][] = [];
  for (const [id, c] of s.cells) entries.push([id, c, s.acc.get(id) ?? newAcc(0, 0), s.first.get(id) ?? 0]);
  return { entries };
}

/** Cells are copied: finishCells names them in place, and a stored value may be shared. */
export function unpackSums(st: StoredSums, tkeys: readonly TopicKey[]): Sums {
  const s: Sums = { cells: new Map(), acc: new Map(), first: new Map(), pairs: pctPairs(tkeys) };
  for (const [id, c, a, f] of st.entries) {
    s.cells.set(id, { ...c });
    s.acc.set(id, a);
    s.first.set(id, f);
  }
  return s;
}

/** Cache key of the summed cells: the URL, and how its period keys are grouped (the same URL sums differently per grouping). */
export function cellsKey(apiUrl: string, p2g: ReadonlyMap<string, readonly string[]>, stamp: string): string {
  return `cells:${stamp}:${apiUrl}|${[...p2g].map(([k, g]) => `${k}=${g.join("+")}`).join(",")}`;
}

/** Region titles: the names the caller resolved, the rest looked up (unless titles are off). */
function regionTitles(t: string, q: QuerySpec, cells: Iterable<Cell>): Pol<Map<string, string>> {
  const known = new Map<string, string>();
  for (const g of q.geos ?? []) if (g.naam) known.set(g.code, plainName(g.naam));
  const missing: string[] = [];
  if (q.titles !== false) for (const c of cells) if (!known.has(c.code)) missing.push(c.code);
  const looked = missing.length ? geoTitles(t, missing) : Effect.succeed(new Map<string, string>());
  return Effect.map(looked, (titles) => {
    for (const [k, v] of known) titles.set(k, v);
    return titles;
  });
}

/**
 * Summed months: percentages can't be summed → recompute from their counts, summed over the months where both are
 * known (else the share divides sums over different months), or null. Returns the months behind each topic's value.
 */
function recomputePct(c: Cell, tkeys: readonly TopicKey[], pairs: readonly PctPair[], a: Acc): number[] {
  const got = [...a.filled];
  for (let i = 0; i < tkeys.length; i++) {
    const tk = tkeys[i] as TopicKey;
    if (!tk.pct) continue;
    c[tk.out] = null;
    got[i] = 0;
  }
  for (let j = 0; j < pairs.length; j++) {
    const p = pairs[j] as PctPair;
    const months = a.pairMonths[j] ?? 0;
    c[(tkeys[p.i] as TopicKey).out] = months ? pctFrom(a.pairNum[j] ?? 0, a.pairDen[j] ?? 0, p.decimals) : null;
    got[p.i] = months;
  }
  return got;
}

/** Partial sums: the first MAX_ONVOLLEDIG by name, the rest counted; per cell the topics that are partial. */
interface Partials {
  notes: string[];
  count: number;
  topics: Map<Cell, Set<string>>;
}

/**
 * The topics known in some but not all `want` months (unknown in every month is null, not partial), and how to say
 * it: "2 of 3 months" when every known topic has the same months, else per partial topic.
 */
function partialTopics(got: readonly number[], want: number, tkeys: readonly TopicKey[]): { text: string; topics: Set<string> } | undefined {
  const topics = new Set<string>();
  const each: string[] = [];
  // undefined: no known topic yet; null: known topics differ in months
  let same: number | null | undefined;
  for (let i = 0; i < got.length; i++) {
    const g = got[i] as number;
    if (g === 0) continue;
    same = same === undefined || same === g ? g : null;
    if (g >= want) continue;
    const out = (tkeys[i] as TopicKey).out;
    topics.add(out);
    each.push(`${out} ${g} of ${want} months`);
  }
  if (!topics.size) return undefined;
  return { text: same == null ? each.join(", ") : `${same} of ${want} months`, topics };
}

function notePartial(p: Partials, c: Cell, got: readonly number[], want: number, tkeys: readonly TopicKey[]): void {
  if (want <= 1) return;
  const part = partialTopics(got, want, tkeys);
  if (!part) return;
  p.count++;
  p.topics.set(c, part.topics);
  if (p.notes.length < MAX_ONVOLLEDIG) p.notes.push(`${c.regio} (${c.code})${c.soortCode ? ` ${c.soortCode}` : ""} ${c.periode}: ${part.text}`);
}

interface Finish {
  titles: Map<string, string>;
  groups: Map<string, string[]>;
  tkeys: readonly TopicKey[];
}

/** Name the cells, fix % topics over summed months, and list the sums that miss months (per topic). */
export function finishCells(s: Sums, f: Finish): { cells: Cell[]; onvolledig: string[]; partial: Map<Cell, Set<string>> } {
  const cells: Cell[] = [];
  const p: Partials = { notes: [], count: 0, topics: new Map() };
  for (const [id, c] of s.cells) {
    c.regio = f.titles.get(c.code) ?? c.code;
    const a = s.acc.get(id) ?? newAcc(f.tkeys.length, s.pairs.length);
    const got = a.months > 1 ? recomputePct(c, f.tkeys, s.pairs, a) : a.filled;
    notePartial(p, c, got, f.groups.get(c.periode)?.length ?? a.months, f.tkeys);
    cells.push(c);
  }
  if (p.count > MAX_ONVOLLEDIG) p.notes.push(`… and ${p.count - MAX_ONVOLLEDIG} more`);
  return { cells, onvolledig: p.notes, partial: p.topics };
}

/** One request lists cells in table order: restored across the parts of a split query by each cell's first row ID. */
function mergeParts(parts: readonly StoredSums[]): StoredSums {
  const merged = parts.flatMap((x) => x.entries);
  return { entries: parts.length > 1 ? merged.sort((a, b) => a[3] - b[3]) : merged };
}

/** One server call: filter on geo + category + periods, select only the needed topics, sum months client-side. */
export const query = Effect.fn("politie.query")(function* (q: QuerySpec): PolFn<QueryResult> {
  const kind = yield* fromPure(() => queryKind(q));
  const { t, groups } = q.groups ? { t: yield* fromPure(() => tableFor(q.ds, kind, false)), groups: q.groups } : yield* tableAndGroups(q.ds, kind, q.periode);
  const [gk, ck, allTopics] = yield* Effect.all([geoKey(t), catKey(t), topics(t)], { concurrency: "unbounded" });
  // string topics (47018/47024 Gemeentenaam, SoortRegio) are blank on wijk/buurt rows: skip
  const tps = yield* fromPure(() => selectTopics(allTopics.filter((p) => p.Datatype !== "String"), q));
  const catCount = ck ? Effect.map(dim(t, ck), (d) => d.length) : Effect.succeed(0);
  const [cats, nCats] = yield* Effect.all([resolveCategories(t, q.soort, DATASETS[q.ds].totaal), catCount], { concurrency: "unbounded" });
  const source = yield* fromPure(() => checkSize(q, groups, cats, tps));
  const keys = [...new Set([...groups.values()].flat())];
  const cc = catClause(ck, cats, nCats);
  const pf = periodFilter(keys);
  const sel = ["ID", gk, ck, "Perioden", ...tps.map((p) => p.Key)].filter(Boolean).join(",");
  const tkeys = tps.map((p) => ({ key: p.Key, out: slug(p.Title), pct: p.Unit === "%" }));
  const p2g = periodIndex(groups);
  const stamp = yield* tableStamp(t);
  const stamped = stamp !== NO_STAMP;
  const urlOf = (part: QuerySpec): string => rowsUrl(t, "TypedDataSet", { $filter: and(geoClause(gk, part), cc, pf), $select: sel });
  const derive = (data: RawRow[]): StoredSums => ({ ...packSums(sumRows(data, { gk, ck, p2g, catTitle: catTitles(cats), tkeys })), rows: data.length });
  // the fetch sends `'` as %27: the length that counts against the host limit is the normalised URL's
  const wireOf = (part: QuerySpec): string => new URL(urlOf(part)).href;
  const split = splitRegions(q, wireOf);
  yield* fromPure(() => checkPartUrls(split.map((part) => wireOf(part).length)));
  const read = Effect.suspend(() => {
    // the limit is one of the whole call: the parts of a split read add up
    let seen = 0;
    return Effect.forEach(
      split,
      (part) => {
        const apiUrl = urlOf(part);
        const route = { feed: useFeed(part, keys.length, cats), ...partLimit(estimateRows(part, keys.length, cats)), ...(stamped ? { staleSeconds: DATA_STALE_S } : {}) };
        const rows = derivedRows<RawRow, StoredSums>(apiUrl, cellsKey(apiUrl, p2g, stamp), stamped ? DATA_TTL : UNSTAMPED_DATA_TTL, derive, route);
        return Effect.tap(rows, (st) => {
          seen += storedRows(st);
          return seen > MAX_ROWS ? Effect.fail(tooManyRead()) : Effect.void;
        });
      },
      { concurrency: 4 },
    );
  }).pipe(Effect.map((parts) => unpackSums(mergeParts(parts), tkeys)));
  // a large read waits for its turn; titles and population are asked outside it
  const sums = yield* inTurn(Math.ceil(source * VALUES_PER_ROW), read, SOURCE);
  const titles = yield* regionTitles(t, q, sums.cells.values());
  const { cells, onvolledig, partial } = finishCells(sums, { titles, groups, tkeys });
  const out: QueryResult = { table: t, cells, topics: tps };
  if (onvolledig.length) out.onvolledig = onvolledig;
  if (partial.size) out.partial = partial;
  if (q.rates) out.bevolking = yield* addRates(cells, tps, q.prefix);
  return out;
});
