/** Period and category (soort misdrijf / overlast) selection against a table's code lists. */
import { Effect } from "effect";
import { fromPure, inputError, type ToolInputError } from "../../core/errors.ts";
import type { Pol, PolFn } from "./client.ts";
import { catKey, dim, type DimItem } from "./meta.ts";
import { closest, fold } from "../../lib/closest.ts";
import { pushTo } from "../../lib/multimap.ts";
import { lit, or } from "../../lib/odata.ts";
import { norm } from "../../lib/text.ts";

export const MONTHS = ["januari", "februari", "maart", "april", "mei", "juni", "juli", "augustus", "september", "oktober", "november", "december"];

const LATEST = /^laatste(?::?(\d+))?$/i;
const YEAR = /^\d{4}$/;
const YEAR_RANGE = /^(\d{4})\.\.(\d{4})$/;
const RANGE = /^(.+)\.\.(.+)$/;
const MONTH = /^(\d{4})(?:-|MM)(\d{1,2})$/i;
const CODE_PREFIX = /^\d(\.\d+)*$/;
const PERIOD_HINT = "Use 2025, 2025-03, 2020..2025, 2025-01..2025-06, laatste or laatste:12 (comma lists allowed).";

/** Period keys of a table: `2025MM03` (month), `2025JJ00` (year, complete years only), `2014HJ01` (old tables). */
export function periods(t: string): Pol<string[]> {
  return Effect.map(dim(t, "Perioden"), (d) => d.map((x) => x.Key));
}

/** Latest month key of a table. */
export const latestMonth = Effect.fn("politie.latestMonth")(function* (t: string): PolFn<string> {
  let last = "";
  for (const k of yield* periods(t)) if (k.includes("MM") && k > last) last = k;
  if (!last) return yield* inputError(`${t} has no monthly periods`);
  return last;
});

export function mm(y: number | string, m: number): string {
  return `${y}MM${String(m).padStart(2, "0")}`;
}

export function monthIdx(k: string): number {
  return Number(k.slice(0, 4)) * 12 + Number(k.slice(6)) - 1;
}

export function fromIdx(i: number): string {
  return mm(Math.floor(i / 12), (i % 12) + 1);
}

/** 2025JJ00 → 2025, 2025MM03 → 2025-03. */
export function label(k: string): string {
  return k.includes("JJ") ? k.slice(0, 4) : `${k.slice(0, 4)}-${k.slice(6)}`;
}

function toKey(s: string): string | null {
  const m = s.match(MONTH);
  return m ? mm(m[1] as string, Number(m[2])) : null;
}

/** A table's period keys indexed once, and the groups being built for one spec. */
interface PeriodContext {
  t: string;
  avail: Set<string>;
  /** Months per year, sorted (a year lookup is then O(1), not a scan over all months). */
  byYear: Map<string, string[]>;
  /** The latest month key ("" when the table has no months). */
  last: string;
  g: Map<string, string[]>;
}

function periodContext(keys: readonly string[], t: string): PeriodContext {
  const byYear = new Map<string, string[]>();
  let last = "";
  for (const k of keys) {
    if (!k.includes("MM")) continue;
    pushTo(byYear, k.slice(0, 4), k);
    if (k > last) last = k;
  }
  for (const list of byYear.values()) list.sort();
  return { t, avail: new Set(keys), byYear, last, g: new Map() };
}

function noDataHint(last: string): string {
  return last ? `Latest month: ${label(last)}.` : PERIOD_HINT;
}

/** A year: its JJ00 key, else its months summed (labelled "2026 (t/m november)" when incomplete). */
function addYear(x: PeriodContext, y: string): void {
  if (x.avail.has(`${y}JJ00`)) {
    x.g.set(y, [`${y}JJ00`]);
    return;
  }
  const ms = x.byYear.get(y);
  if (!ms?.length) throw inputError(`no data for ${y} in ${x.t}`, noDataHint(x.last));
  const lastMonth = ms[ms.length - 1] as string;
  x.g.set(ms.length < 12 ? `${y} (t/m ${MONTHS[Number(lastMonth.slice(6)) - 1]})` : y, ms);
}

function addMonth(x: PeriodContext, k: string): void {
  if (!x.avail.has(k)) throw inputError(`no data for ${label(k)} in ${x.t}`, noDataHint(x.last));
  x.g.set(label(k), [k]);
}

/** Months by index, both ends included. */
function addMonths(x: PeriodContext, from: number, to: number): void {
  for (let i = from; i <= to; i++) addMonth(x, fromIdx(i));
}

/** laatste / laatste:N: the latest N months. */
function addLatest(x: PeriodContext, part: string, count: string | undefined): void {
  if (!x.last) throw inputError(`${x.t} has no monthly periods`, "Give a year instead.");
  const n = Number(count ?? 1);
  if (n < 1) throw inputError(`period ${part}: N must be at least 1`, "laatste:N counts months: laatste (the latest month) or laatste:12 (the last 12).");
  addMonths(x, monthIdx(x.last) - n + 1, monthIdx(x.last));
}

/** "2025-01..2025-06" → month indexes of both ends; null when it is no month range. */
export function monthRange(part: string): [number, number] | null {
  const m = part.match(RANGE);
  if (!m) return null;
  const a = toKey(m[1] as string);
  const b = toKey(m[2] as string);
  return a && b ? [monthIdx(a), monthIdx(b)] : null;
}

/** One comma-separated part of a period spec. */
function addPart(x: PeriodContext, part: string): void {
  const latest = part.match(LATEST);
  if (latest) return addLatest(x, part, latest[1]);
  if (YEAR.test(part)) return addYear(x, part);
  const years = part.match(YEAR_RANGE);
  if (years) {
    for (let y = Number(years[1]); y <= Number(years[2]); y++) addYear(x, String(y));
    return;
  }
  const range = monthRange(part);
  if (range) return addMonths(x, range[0], range[1]);
  const k = toKey(part);
  if (!k) throw inputError(`bad period "${part}"`, PERIOD_HINT);
  addMonth(x, k);
}

/**
 * Period spec → groups (label → period keys to sum), against the keys the table has. Years without a JJ00 row are
 * summed from their months and labelled as incomplete ("2026 (t/m november)").
 */
export function periodGroups(keys: readonly string[], t: string, spec = "laatste"): Map<string, string[]> {
  const x = periodContext(keys, t);
  for (const raw of spec.split(",")) {
    const part = raw.trim();
    if (part) addPart(x, part);
  }
  if (!x.g.size) throw inputError(`empty period "${spec}"`, PERIOD_HINT);
  return x.g;
}

/** periodGroups against the live code list of table `t` (label → period keys to sum). */
export function resolvePeriodGroups(t: string, spec?: string): Pol<Map<string, string[]>> {
  return Effect.flatMap(periods(t), (ks) => fromPure(() => periodGroups(ks, t, spec)));
}

/**
 * Server-side period filter as OR-ed eq terms. Ranges are NOT safe on this API: only the first comparison per field
 * is applied (`Perioden ge A and Perioden le B` ignores the `le`), and `startswith(Perioden,…)` can 500.
 * A full 179-month eq list is fine (~6 KB URL).
 */
export function periodFilter(keys: readonly string[]): string {
  return or([...new Set(keys)].sort().map((k) => `Perioden eq ${lit(k)}`));
}

const WORD_SPLIT = /[^a-z0-9]+/;
const LEADING_CODE = /^\d+(\.\d+)*\s+/;
/** Shorter words ("of", "en") would let almost any spec be built from them. */
const MIN_WORD = 3;
const MAX_NEAREST = 3;

interface TitleWords {
  x: DimItem;
  words: string[];
}

/** The distinct words of each title, code and punctuation dropped ("1.1.1 Diefstal/inbraak woning" → diefstal, inbraak, woning). */
function titleWords(titles: readonly { x: DimItem; n: string }[]): TitleWords[] {
  return titles.map(({ x, n }) => ({
    x,
    words: [...new Set(n.replace(LEADING_CODE, "").split(WORD_SPLIT).filter((w) => w.length >= MIN_WORD))],
  }));
}

/** True when `rest` is a concatenation of `words`, each used once and at least two used (a bitmask: a title has few words). */
function builtFrom(rest: string, words: readonly string[], used: number, count: number): boolean {
  if (rest === "") return count >= 2;
  return words.some((w, i) => !(used & (1 << i)) && rest.startsWith(w) && builtFrom(rest.slice(w.length), words, used | (1 << i), count + 1));
}

/** The words of a spec, as title words are: lower case, split on non-alphanumerics, "of"/"en" dropped. */
function specWords(spec: string): string[] {
  return norm(spec).split(WORD_SPLIT).filter((w) => w.length >= MIN_WORD);
}

/**
 * The one category in whose title every spec word starts a title word ("diefstal uit motorvoertuig" against
 * "Diefstal uit/vanaf motorvoertuigen"): a client rarely repeats the exact title. None when zero or several fit.
 */
function wordMatch(titles: readonly TitleWords[], spec: string): DimItem | undefined {
  const wanted = specWords(spec);
  if (!wanted.length) return undefined;
  // titles (~60) × words (a handful each): small constants on both sides
  const fits = titles.filter((t) => wanted.every((w) => t.words.some((tw) => tw.startsWith(w))));
  return fits.length === 1 ? fits[0]?.x : undefined;
}

/** The one category whose title words make up the spec in any order ("woninginbraak"); none when zero or several fit. */
function compoundMatch(titles: readonly TitleWords[], spec: string): DimItem | undefined {
  const folded = fold(spec);
  if (!folded) return undefined;
  const fits = titles.filter((t) => builtFrom(folded, t.words, 0, 0));
  return fits.length === 1 ? fits[0]?.x : undefined;
}

/** Up to three titles with a word near the spec, as "1.1.1 Diefstal/inbraak woning"; "" when nothing is near. */
function nearestTitles(titles: readonly TitleWords[], spec: string): string {
  const byWord = new Map<string, DimItem[]>();
  for (const t of titles) for (const w of t.words) pushTo(byWord, w, t.x);
  const hits = new Map<string, DimItem>();
  for (const w of closest(spec, [...byWord.keys()], { max: MAX_NEAREST }))
    for (const x of byWord.get(w) ?? []) hits.set(x.Key, x);
  const names = [...hits.values()].slice(0, MAX_NEAREST).map((x) => x.Title);
  return names.length ? `Nearest: ${names.join(", ")}. ` : "";
}

/**
 * Category spec against a code list: `alle`, codes (`1.1.1`, `E33`), code prefixes (`1.4` = every violence type),
 * name fragments, comma-separated. No spec → `dflt` (the total), or every code when there is no default.
 */
export function matchCategories(all: readonly DimItem[], spec: string | undefined, dflt?: string): DimItem[] {
  if (spec?.trim().toLowerCase() === "alle") return [...all];
  const specs = spec?.trim() ? spec.split(",").map((s) => s.trim()).filter(Boolean) : dflt ? [dflt] : [];
  if (!specs.length) return [...all];
  // indexes built once: code → item, normalised title per item
  const byKey = new Map<string, DimItem>();
  const titles: { x: DimItem; n: string }[] = [];
  for (const x of all) {
    byKey.set(x.Key.toLowerCase(), x);
    titles.push({ x, n: norm(x.Title) });
  }
  const out = new Map<string, DimItem>();
  // specs are a handful of user terms: specs × codes (59) is linear in the code list
  for (const s of specs) {
    const exact = byKey.get(s.toLowerCase());
    const hits = exact ? [exact] : matchSpec(all, titles, s);
    for (const x of hits) out.set(x.Key, x);
  }
  return [...out.values()];
}

/** One spec that is no code: a code prefix, a title fragment, else title-word prefixes, else a compound of title words; none is an error. */
function matchSpec(all: readonly DimItem[], titles: readonly { x: DimItem; n: string }[], s: string): DimItem[] {
  const byPrefix = CODE_PREFIX.test(s) ? all.filter((x) => x.Key.startsWith(`${s}.`)) : [];
  if (byPrefix.length) return byPrefix;
  const n = norm(s);
  const byTitle = titles.filter((t) => t.n.includes(n)).map((t) => t.x);
  if (byTitle.length) return byTitle;
  const words = titleWords(titles);
  const byWords = wordMatch(words, s);
  if (byWords) return [byWords];
  const compound = compoundMatch(words, s);
  if (compound) return [compound];
  throw noCategory(titles, s);
}

function noCategory(titles: readonly { x: DimItem; n: string }[], spec: string): ToolInputError {
  return inputError(`no category matches "${spec}"`, `${nearestTitles(titleWords(titles), spec)}List the codes with politie_crime_types (dataset misdrijven or overlast).`);
}

/** Candidates listed when a spec matches several categories. */
const MAX_CANDIDATES = 20;
const TITLE_CODE = /^\d+(\.\d+)*\s+/;

/**
 * Exactly one category, for rankings and maps (areas are compared on one number): no spec and `alle` are the total
 * (`dflt`), never the total plus its sub-types; a spec matching several types (a prefix, a fragment, a list) is
 * refused with the candidates, unless a code prefix has its own group total (`1.4` → `1.4.0`).
 */
export function oneCategory(all: readonly DimItem[], spec: string | undefined, dflt: string): DimItem {
  const s = spec?.trim() ?? "";
  const hits = matchCategories(all, !s || s.toLowerCase() === "alle" ? dflt : s, dflt);
  if (hits.length === 1) return hits[0] as DimItem;
  const group = CODE_PREFIX.test(s) ? hits.find((x) => x.Key === `${s}.0`) : undefined;
  if (group) return group;
  const names = hits.slice(0, MAX_CANDIDATES).map((x) => `${x.Key} ${x.Title.replace(TITLE_CODE, "")}`);
  if (hits.length > MAX_CANDIDATES) names.push(`… ${hits.length - MAX_CANDIDATES} more`);
  throw inputError(
    `category "${s}" matches ${hits.length} types; areas are compared on one`,
    `Candidates: ${names.join(", ")}. Pass one code (politie_crime_types), or leave category empty for the total.`,
  );
}

/** Categories of table `t` for a spec; null when the table has no category dimension (47008 reactietijd). */
export const resolveCategories = Effect.fn("politie.resolveCategories")(function* (t: string, spec?: string, dflt?: string): PolFn<DimItem[] | null> {
  const ck = yield* catKey(t);
  if (!ck) return null;
  const items = yield* dim(t, ck);
  return yield* fromPure(() => matchCategories(items, spec, dflt));
});
