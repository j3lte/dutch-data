/**
 * The CBS table catalog: v3 ODataCatalog (titles, short titles, English tables, periods) joined with the v4 dataset
 * list (which tables v4 serves, and whether v4 lags v3), plus the third-party catalogs on dataderden.cbs.nl.
 * Disk-cached for 24 h; the parsed catalog and its id index are also kept in memory for a few minutes, because
 * every tool call resolves a table id through it (≈6 000 entries, 2 MB of JSON).
 */
import { Clock, Effect } from "effect";
import { dayAt } from "../../lib/dates.ts";
import { Cache } from "../../core/cache/cache.ts";
import { inputError, type ToolInputError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { Memo } from "../../core/memo.ts";
import { and, lit, qs, type ODataPage } from "../../lib/odata.ts";
import { escapeRegExp, norm } from "../../lib/text.ts";
import { cbsJson, SOURCE_ID, V3_CBS, V3_DERDEN, V4, type CbsError } from "./http.ts";
import type { CatEntry } from "./types.ts";
import { GEBIEDEN, WORD_SPLIT } from "./tables.ts";

const DAY_S = 86_400;
const MEMO_MS = 10 * 60_000;
const CATALOG_SELECT = "Identifier,Title,ShortTitle,Language,Catalog,Modified,Frequency,Period,RecordCount,OutputStatus";
const ACTIVE = new Set(["Regulier", "Regular"]);
const YEAR_IN_TITLE = /(19|20)\d{2}(?!.*(19|20)\d{2})/;

interface V3CatalogRow {
  Identifier: string;
  Title: string;
  ShortTitle?: string | null;
  Language: string;
  Catalog: string;
  Modified: string;
  Frequency?: string | null;
  Period?: string | null;
  RecordCount?: number | null;
  OutputStatus: string;
}

interface V4DatasetRow {
  Identifier: string;
  Title?: string;
  Modified: string;
  Status: string;
  ObservationCount?: number | null;
}

/**
 * v4 lags v3 for an active table when the v3 catalog shows a later change than v4: v4 then misses the newest
 * periods (2026-12: all 8 such tables, e.g. 85322NED v4 2021+2023, v3 2021+2023+2025). Discontinued tables often
 * show a later v3 date too, but with the same periods (metadata edits), so they stay on v4.
 */
export function v4Lags(v3Modified: string, v4Modified: string | undefined, status: string): boolean {
  return !!v4Modified && v3Modified.slice(0, 10) > v4Modified.slice(0, 10) && ACTIVE.has(status);
}

export function isActive(e: Pick<CatEntry, "status">): boolean {
  return ACTIVE.has(e.status);
}

function fromV3(r: V3CatalogRow, host: string): CatEntry {
  const e: CatEntry = {
    id: r.Identifier,
    title: r.Title.trim(),
    lang: r.Language,
    catalog: r.Catalog,
    modified: String(r.Modified).slice(0, 10),
    stamp: String(r.Modified),
    status: r.OutputStatus,
    v4: false,
    host,
  };
  const short = r.ShortTitle?.trim();
  if (short) e.short = short;
  if (r.Frequency) e.freq = r.Frequency;
  if (r.Period) e.period = r.Period;
  if (r.RecordCount != null) e.rows = r.RecordCount;
  return e;
}

/** Full CBS catalog (nl + en, all statuses). 2 parallel calls per 24 h. */
function fetchCatalog(): Effect.Effect<CatEntry[], CbsError, Upstream> {
  return Effect.map(
    Effect.all(
      [
        cbsJson<ODataPage<V3CatalogRow>>(`${V3_CBS}/ODataCatalog/Tables${qs({ $format: "json", $select: CATALOG_SELECT })}`),
        cbsJson<ODataPage<V4DatasetRow>>(`${V4}/CBS/Datasets${qs({ $select: "Identifier,Modified,Status,ObservationCount" })}`),
      ],
      { concurrency: "unbounded" },
    ),
    ([v3, v4]) => joinCatalogs(v3, v4),
  );
}

/** v3 catalog rows joined with the v4 dataset list: which tables v4 serves, and whether it lags v3. */
function joinCatalogs(v3: ODataPage<V3CatalogRow>, v4: ODataPage<V4DatasetRow>): CatEntry[] {
  const in4 = new Map<string, V4DatasetRow>();
  for (const r of v4.value) in4.set(r.Identifier.toLowerCase(), r);
  const seen = new Set<string>();
  const out: CatEntry[] = [];
  for (const r of v3.value) {
    const k = r.Identifier.toLowerCase();
    seen.add(k);
    const x = in4.get(k);
    const e = fromV3(r, V3_CBS);
    const behind = v4Lags(String(r.Modified), x && String(x.Modified), r.OutputStatus);
    if (x && !behind) {
      e.v4 = true;
      e.modified = String(x.Modified).slice(0, 10); // of the backend that serves it
      e.stamp = String(x.Modified);
    }
    if (x && behind) e.v4Behind = String(x.Modified).slice(0, 10);
    // also when v4 lags: a count that is too low only keeps last year's classification a little longer
    if (x?.ObservationCount != null) e.observations = x.ObservationCount;
    out.push(e);
  }
  // v4-only datasets (rare): title unknown until metadata is read
  for (const [k, r] of in4) {
    if (seen.has(k)) continue;
    const e: CatEntry = { id: r.Identifier, title: r.Identifier, lang: "nl", catalog: "CBS", modified: String(r.Modified).slice(0, 10), stamp: String(r.Modified), status: r.Status, v4: true, host: V3_CBS };
    if (r.ObservationCount != null) e.rows = e.observations = r.ObservationCount;
    out.push(e);
  }
  return out;
}

/** Third-party catalogs on dataderden.cbs.nl (Politie, …). 1 call per 24 h. */
function fetchDerden(): Effect.Effect<CatEntry[], CbsError, Upstream> {
  return Effect.map(cbsJson<ODataPage<V3CatalogRow>>(`${V3_DERDEN}/ODataCatalog/Tables${qs({ $format: "json", $select: CATALOG_SELECT })}`), (j) => {
    const out: CatEntry[] = [];
    for (const r of j.value) out.push(fromV3(r, V3_DERDEN));
    return out;
  });
}

interface CatalogIndex {
  entries: CatEntry[];
  byId: Map<string, CatEntry>;
}

function indexCatalog(entries: CatEntry[]): CatalogIndex {
  const byId = new Map<string, CatEntry>();
  for (const e of entries) byId.set(e.id.toLowerCase(), e);
  return { entries, byId };
}

type CatalogServices = Upstream | Cache | Memo;

/** Disk cache (24 h) behind a short in-memory memo (parsed and indexed once per process every few minutes). */
const memoized = Effect.fn("cbs.memoized")(function* (key: string, load: Effect.Effect<CatEntry[], CbsError, Upstream>): Effect.fn.Return<CatalogIndex, CbsError, CatalogServices> {
  const memo = yield* Memo;
  const cache = yield* Cache;
  const stored = cache.cached({ source: SOURCE_ID, key, ttlSeconds: DAY_S }, load);
  return yield* memo.get(`${SOURCE_ID}:${key}`, MEMO_MS, Effect.map(stored, indexCatalog));
});

/** CBS catalog (nl + en, all statuses). Shared, do not mutate the entries. */
export function catalog(): Effect.Effect<CatEntry[], CbsError, CatalogServices> {
  return Effect.map(memoized("catalog3", fetchCatalog()), (i) => i.entries);
}

/** The CBS catalog by lower-case table id. Shared, do not mutate. */
export function catalogById(): Effect.Effect<Map<string, CatEntry>, CbsError, CatalogServices> {
  return Effect.map(memoized("catalog3", fetchCatalog()), (i) => i.byId);
}

/** dataderden.cbs.nl catalog. Shared, do not mutate the entries. */
export function catalogDerden(): Effect.Effect<CatEntry[], CbsError, CatalogServices> {
  return Effect.map(memoized("catalog-derden2", fetchDerden()), (i) => i.entries);
}

/** Find a table by id (case-insensitive): CBS first, then dataderden. */
export const findTable = Effect.fn("cbs.findTable")(function* (id: string): Effect.fn.Return<CatEntry, CbsError | ToolInputError, CatalogServices> {
  const k = id.trim().toLowerCase();
  const hit = (yield* memoized("catalog3", fetchCatalog())).byId.get(k);
  if (hit) return hit;
  const d = (yield* memoized("catalog-derden2", fetchDerden())).byId.get(k);
  if (d) return d;
  return yield* inputError(`table ${id} not found in the CBS or dataderden catalog`, "Find table ids with cbs_search_tables.");
});

function yearOf(e: CatEntry): number {
  return Number(e.title.match(YEAR_IN_TITLE)?.[0] ?? 0);
}

/**
 * CBS lists a new "Gebieden in Nederland" before it is filled (2027 in January: 4,433 observations against 19,494, no
 * veiligheidsregio or GGD). Half leaves room for mergers of gemeenten and dropped region types (2019 has 0.84 of 2018,
 * 2006 has 0.71 of 2005).
 */
const COMPLETE_SHARE = 0.5;

/** The years whose table has no clearly lower count than the newest older complete one. No count: complete. */
export function completeYears(tables: readonly { year: number; observations?: number | undefined }[]): Set<number> {
  const out = new Set<number>();
  let yardstick = 0;
  for (const t of [...tables].sort((a, b) => a.year - b.year)) {
    const n = t.observations;
    if (n !== undefined && n < yardstick * COMPLETE_SHARE) continue;
    out.add(t.year);
    yardstick = n ?? yardstick;
  }
  return out;
}

/** The years with a complete "Gebieden in Nederland": what is chosen from when no year is asked by name. */
export function completeGebiedenYears(entries: readonly CatEntry[]): Set<number> {
  const tables: { year: number; observations: number | undefined }[] = [];
  for (const e of entries) if (e.lang === "nl" && GEBIEDEN.test(e.title)) tables.push({ year: yearOf(e), observations: e.observations });
  return completeYears(tables);
}

/** Latest Dutch table whose title matches `re` (e.g. Kerncijfers wijken en buurten <year>), or that year's. */
export const latestTable = Effect.fn("cbs.latestTable")(function* (re: RegExp, year?: string): Effect.fn.Return<CatEntry, CbsError | ToolInputError, CatalogServices> {
  const xs: { e: CatEntry; y: number }[] = [];
  for (const e of yield* catalog()) if (e.lang === "nl" && re.test(e.title) && (!year || e.title.includes(year))) xs.push({ e, y: yearOf(e) });
  if (!xs.length) return yield* inputError(`no CBS table matches ${re}${year ? ` for ${year}` : ""}`);
  // tables titled with a future year (e.g. "Gebieden in Nederland 2027") are early, partial releases
  const now = Number(dayAt(yield* Clock.currentTimeMillis).slice(0, 4)); // Amsterdam year, from the Effect clock
  // "Gebieden in Nederland" stays partial into its own year; Kerncijfers are filled in steps by design
  const complete = re === GEBIEDEN ? completeGebiedenYears(xs.map((x) => x.e)) : undefined;
  const current = year ? xs : xs.filter((x) => x.y <= now && (complete?.has(x.y) ?? true));
  const pick = current.length ? current : xs;
  pick.sort((a, b) => b.y - a.y || b.e.modified.localeCompare(a.e.modified));
  return (pick[0] as { e: CatEntry }).e;
});

const SYNONYMS: ReadonlyMap<string, readonly string[]> = new Map(Object.entries({
  gemeente: ["regio", "gemeenten"],
  gemeenten: ["regio", "gemeente"],
  provincie: ["regio"],
  provincies: ["regio"],
  werkloosheid: ["werkloos", "werkloze"],
  inwoners: ["bevolking"],
  immigratie: ["immi"],
  emigratie: ["emigr"],
  migratieachtergrond: ["herkomst"],
  buurt: ["buurten"],
  wijk: ["wijken"],
  huizen: ["woningen"],
  huizenprijzen: ["koopwoningen"],
}));


export interface Term {
  alt: string;
  /** Word-start match in the title scores higher. */
  wordStart: RegExp;
}

/** Normalized title, and id + title + short title + period + catalog: what a query term is searched in. */
interface Haystack {
  title: string;
  hay: string;
}

/** Search haystacks per catalog array, built once (the memoized catalog is reused across calls). */
const HAYSTACKS = new WeakMap<readonly CatEntry[], Haystack[]>();

function haystacks(cat: readonly CatEntry[]): Haystack[] {
  let h = HAYSTACKS.get(cat);
  if (!h) {
    h = new Array(cat.length);
    for (let i = 0; i < cat.length; i++) {
      const e = cat[i] as CatEntry;
      const title = norm(e.title);
      h[i] = { title, hay: `${e.id.toLowerCase()} ${title} ${norm(e.short ?? "")} ${norm(e.period ?? "")} ${norm(e.catalog)}` };
    }
    HAYSTACKS.set(cat, h);
  }
  return h;
}

export interface SearchOptions {
  /** Include discontinued tables. */
  all?: boolean;
  /** "nl" (default), "en" or "all". */
  lang?: string;
  top?: number;
  /** Also return entries that match only some terms (ranked below full matches). */
  partial?: boolean;
}

/** Rank catalog entries for a free-text query. All terms must match (id, title, short title, period, catalog). */
export function searchCatalog(cat: readonly CatEntry[], q: string, o: SearchOptions = {}): CatEntry[] {
  const terms = searchTerms(q);
  const lang = o.lang ?? "nl";
  const hays = haystacks(cat);
  const scored: { score: number; e: CatEntry }[] = [];
  for (let i = 0; i < cat.length; i++) {
    const e = cat[i] as CatEntry;
    if (!eligible(e, lang, o.all)) continue;
    const score = entryScore(e, hays[i] as Haystack, terms, o.partial);
    if (score !== undefined) scored.push({ score, e });
  }
  scored.sort((a, b) => b.score - a.score);
  const out: CatEntry[] = [];
  const top = o.top ?? 20;
  for (let i = 0; i < scored.length && i < top; i++) out.push((scored[i] as { e: CatEntry }).e);
  return out;
}

const PLURAL = /(en|s)$/;

/** Alternatives per query word: light stemming + synonyms, compiled once (gemeenten→gemeente, regio covers gemeente/provincie titles). */
export function searchTerms(q: string): Term[][] {
  const words = norm(q).split(WORD_SPLIT).filter(Boolean);
  return words.map((w) => {
    const alts = new Set([w, w.replace(PLURAL, ""), ...(SYNONYMS.get(w) ?? [])]);
    const out: Term[] = [];
    for (const alt of alts) if (alt.length > 2) out.push({ alt, wordStart: new RegExp(`(^|[^a-z0-9])${escapeRegExp(alt)}`) });
    return out;
  });
}

/** The language asked ("all" = any) and, unless `all`, active tables only. */
function eligible(e: CatEntry, lang: string, all: boolean | undefined): boolean {
  return (lang === "all" || e.lang === lang) && (all || ACTIVE.has(e.status));
}

/** Rank score of one entry, or undefined when it matches no term (or not every term, unless `partial`). */
function entryScore(e: CatEntry, h: Haystack, terms: readonly Term[][], partial: boolean | undefined): number | undefined {
  const { score, missed } = termScore(h, terms);
  if (missed === terms.length) return undefined;
  if (missed && !partial) return undefined;
  let s = score - missed * 10; // partial matches rank below full matches
  if (ACTIVE.has(e.status)) s += 4;
  if (e.v4) s += 1;
  return s + Math.max(0, Number(e.modified.slice(0, 4)) - 2015) / 4; // newer first among equals
}

/** Per term the first alternative in the haystack: 3 at a word start in the title (else 1), +2 when the title starts with it. */
function termScore(h: Haystack, terms: readonly Term[][]): { score: number; missed: number } {
  let score = 0;
  let missed = 0;
  for (const alts of terms) {
    const hit = alts.find((t) => h.hay.includes(t.alt)); // a word has a handful of alternatives
    if (!hit) {
      missed++;
      continue;
    }
    score += hit.wordStart.test(h.title) ? 3 : 1;
    if (h.title.startsWith(hit.alt)) score += 2;
  }
  return { score, missed };
}

export interface DescriptionHit {
  id: string;
  title: string;
  modified: string;
}

/** Server-side search in v4 dataset descriptions (titles often omit the topic, e.g. werkloosheid). 1 call, cached 24 h. */
export const searchDescriptions = Effect.fn("cbs.searchDescriptions")(function* (q: string, all = false, top = 15): Effect.fn.Return<DescriptionHit[], CbsError, Upstream | Cache> {
  const terms = norm(q)
    .split(WORD_SPLIT)
    .filter((w) => w.length > 2);
  if (!terms.length) return [];
  const f = and(...terms.map((w) => `contains(tolower(Description),${lit(w)})`), !all && "Status eq 'Regulier'");
  const url = `${V4}/CBS/Datasets${qs({ $filter: f, $select: "Identifier,Title,Modified", $orderby: "Modified desc", $top: top })}`;
  const cache = yield* Cache;
  const fetch = Effect.map(cbsJson<ODataPage<V4DatasetRow>>(url), (j) =>
    j.value.map((r): DescriptionHit => ({ id: r.Identifier, title: (r.Title ?? r.Identifier).trim(), modified: String(r.Modified).slice(0, 10) })),
  );
  return yield* cache.cached({ source: SOURCE_ID, key: `descriptions:${url}`, ttlSeconds: DAY_S }, fetch);
});
