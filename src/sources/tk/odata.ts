/**
 * Tiny OData v5 client for the Tweede Kamer gegevensmagazijn: odata.metadata=none, server-driven paging, parallel
 * date-range chunking, bounded concurrency, $apply helpers, optional caching through the core Cache.
 *
 * Verified limits (2026-12-15): $top ≤ 250 (251 → HTTP 400, also with $apply); pages of 250, also inside $expand
 * lists; $expand depth ≤ 5; $batch unsupported (405); no gzip; $search silently ignored.
 * Root pages are followed through @odata.nextLink (list, applyPages), by the core client (a 400 maps to a
 * ToolInputError). A nested $expand list longer than 250 carries its own `<Nav>@odata.nextLink`, which is NOT followed:
 * tools whose nested lists can get that long report it with truncatedNavs().
 */
import { Clock, Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { inputError, type SourceUnavailable, type ToolInputError, type UpstreamError } from "../../core/errors.ts";
import { countIn } from "../../core/http/count.ts";
import { followNextLinks, getJson, getPage, type ODataSpec } from "../../core/http/odata.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { MAX_DEPTH } from "../../lib/depth.ts";
import { addDays, dayAt, nlDate } from "../../lib/dates.ts";
import { and, lit, qs } from "../../lib/odata.ts";

export const SOURCE_ID = "tk";
export const BASE = "https://gegevensmagazijn.tweedekamer.nl/OData/v5";
/** Server max for $top and the page size (also nested $expand lists). */
export const PAGE = 250;
/** Soft-deleted rows stay in the feed: filter on the root and on every expanded collection. */
export const ND = "Verwijderd eq false";

/**
 * Vote order of Besluiten. Volgorde restarts per agendapunt, so on one day the activiteit's start and the agendapunt's
 * place come first (live 2026-12-22).
 */
export const BESLUIT_ORDER = "Agendapunt/Activiteit/Datum,Agendapunt/Activiteit/Aanvangstijd,Agendapunt/Volgorde,Volgorde,Id";
export const BESLUIT_ORDER_DESC =
  "Agendapunt/Activiteit/Datum desc,Agendapunt/Activiteit/Aanvangstijd desc,Agendapunt/Volgorde desc,Volgorde desc,Id";

/** Cache TTLs in seconds. Conservative: the Kamer changes daily, published texts hardly ever. */
export const TTL = {
  /** Current members / fracties / commissies: change a few times a year. */
  composition: 6 * 3600,
  /** Fractie rows and the fractie names used at the votes, for resolving a typed name: a day. */
  fractieNames: 86_400,
  /** Member → fractie map used to label commissie members. */
  fractieMap: 12 * 3600,
  /** Official-publication XML (kst-…): rarely changes once published; a herdruk or rectificatie can, so only 30 days. */
  publication: 30 * 86_400,
  /**
   * Fallback limit of the publication routes: 30 days past the fresh time. A herdruk or rectificatie can change a
   * published text, so the fresh time stays at 30 days and only the fallback (served with a stale note) grows.
   */
  publicationStale: 60 * 86_400,
  /** Text extracted from a document's PDF/DOCX file. */
  fileText: 7 * 86_400,
  /** SRU full-text search result pages: new publications arrive daily. */
  search: 3600,
  /**
   * tk_search and tk_motions with a title word: `contains` on Onderwerp takes the server 2-12 s. Short, as motions
   * and documents arrive all day; the fallback is the live-data hour.
   */
  titleSearch: 5 * 60,
  /** SRU identifier → manifestation URL. */
  publicationLookup: 7 * 86_400,
  /** A document reference resolved to its Document row (publications, bijlagen): a page 2 of tk_text reuses it. */
  documentLookup: 86_400,
  /** Composition on a past date: history does not change. */
  compositionPast: 30 * 86_400,
  /** Activiteit lookup by number (date, subject). */
  activiteit: 86_400,
  /** Vergaderingen of a day with their verslagen: new Tussenpublicaties appear within hours. */
  vergadering: 15 * 60,
  /** Parsed stenogram, keyed by Verslag id + GewijzigdOp (a new version gets a new stamp). */
  verslag: 7 * 86_400,
  /** Date of the last executed vote session. */
  lastVoteDay: 30 * 60,
  /** Vote pages of a date range that ended more than two days ago / one that is still open. */
  votesPast: 86_400,
  votesRecent: 15 * 60,
  /** A calendar chunk of vote or question data whose last day is more than 31 days ago: settled, kept a week. */
  votesSettled: 7 * 86_400,
} as const;

// 4–6 parallel GETs are fine for this server (no $batch); space the starts a little.
const THROTTLE = { key: "tk", perSecond: 12 } as const;
const TIMEOUT_MS = 30_000;
const ACCEPT_JSON = "application/json;odata.metadata=none";
const HINT_400 =
  "Check entity, property and navigation names, which are OData v5 names (tweede-kamer skill, references/model.md) and the hard rules: " +
  "$top ≤ 250, $expand depth ≤ 5, Verwijderd eq false on every expanded collection, string literals in single quotes, " +
  "dates as 2026-12-01T00:00:00+01:00.";

export type Params = Record<string, string | number | undefined>;

export interface ListResult<T> {
  rows: T[];
  count?: number;
  /** More rows exist upstream than `max` let through (cut, or a nextLink left unfollowed). */
  more?: true;
}

/** A list with how many rows there are in all, as the server counted them. */
export interface CountedList<T> extends ListResult<T> {
  count: number;
}

// ---------- literals ----------

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Lower-cased string literal, for contains(tolower(X), …). */
export function lower(s: string): string {
  return lit(s.toLowerCase());
}

export function isGuid(s: string): boolean {
  return GUID.test(s);
}

const WORDS = /\s+/;
/**
 * Each word costs ~17 nodes of the server's 100-node $filter limit: on Persoon itself 5 words pass, 6 are refused
 * (live 2026-12-17). Under a navigation path or a lambda far fewer fit: filter on persons.ts' Persoon ids there.
 */
const MAX_NAME_WORDS = 5;

/**
 * Every word of `q` must occur in the person's roepnaam, tussenvoegsel or achternaam (case-insensitive), so
 * "van der plas" finds Caroline van der Plas. `p` prefixes the properties ("Persoon/"). No words (blank input) is a
 * ToolInputError: an empty clause would match everyone, or be an HTTP 400 in a lambda.
 */
export function nameFilter(q: string, p = ""): string {
  const words: string[] = [];
  for (const t of q.toLowerCase().split(WORDS)) {
    if (!t) continue;
    const w = lit(t);
    words.push(`(contains(tolower(${p}Roepnaam),${w}) or contains(tolower(${p}Tussenvoegsel),${w}) or contains(tolower(${p}Achternaam),${w}))`);
  }
  if (!words.length) throw inputError("the name is empty", 'Give (part of) a name, e.g. "wilders" or "van der plas".');
  if (words.length > MAX_NAME_WORDS)
    throw inputError(`"${q}" has more than ${MAX_NAME_WORDS} words`, 'Leave out initials and middle names, e.g. "caroline van der plas".');
  return and(...words);
}

// ---------- dates (day arithmetic and Amsterdam offsets: src/lib/dates.ts) ----------

/** Filter clauses for an inclusive [since, until] day range on `field`. */
export function dateRange(field: string, since?: string, until?: string): (string | undefined)[] {
  return [since ? `${field} ge ${nlDate(since)}` : undefined, until ? `${field} lt ${nlDate(addDays(until, 1))}` : undefined];
}

/**
 * Rows with a Van/TotEnMet period that cover day `d` (seats, commissie memberships). TotEnMet is the last day,
 * inclusive, stored as that day's midnight: the 2021 Kamer has TotEnMet 2023-12-05T00:00, the next one Van
 * 2023-12-06T00:00 (live 2026-12-17). `p` prefixes the properties inside a lambda.
 */
export function activeOn(d: string, p = ""): string {
  return `${p}Van lt ${nlDate(addDays(d, 1))} and (${p}TotEnMet eq null or ${p}TotEnMet ge ${nlDate(d)})`;
}

/** The calendar pieces (whole months, or month halves 1-15 and 16-end) that overlap [since, until], in date order. */
function calendarPieces(since: string, until: string, halves: boolean): [string, string][] {
  const out: [string, string][] = [];
  if (since > until) return out;
  let y = Number(since.slice(0, 4));
  let m = Number(since.slice(5, 7));
  for (;;) {
    const first = `${y}-${String(m).padStart(2, "0")}-01`;
    if (first > until) break;
    const nextFirst = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;
    const last = addDays(nextFirst, -1);
    const mid = `${first.slice(0, 8)}15`;
    const pieces: [string, string][] = halves ? [[first, mid], [addDays(mid, 1), last]] : [[first, last]];
    for (const piece of pieces) if (piece[1] >= since && piece[0] <= until) out.push(piece);
    [y, m] = m === 12 ? [y + 1, 1] : [y, m + 1];
  }
  return out;
}

/**
 * Split [since, until] on calendar boundaries: one chunk per month (per half month with `halves`: 1-15, 16-end), the
 * two edge chunks clipped to the range. The boundaries depend on the calendar only, never on `since`, so a month
 * that is settled keeps the same chunk (and cache key) from one day to the next.
 */
export function splitRange(since: string, until: string, halves = false): [string, string][] {
  return calendarPieces(since, until, halves).map(([a, b]) => [a < since ? since : a, b > until ? until : b]);
}

/** Cache TTL of one calendar chunk ending on `end`, `t` being today: a week once settled (31 days back), a day past two days, else 15 min. */
export function chunkTtl(end: string, t: string): number {
  return end < addDays(t, -31) ? TTL.votesSettled : end < addDays(t, -2) ? TTL.votesPast : TTL.votesRecent;
}

/** Cache TTL for vote data of a range ending on `until`: settled ranges keep longer. */
export function votesTtl(until: string | undefined, t: string): number {
  return until && until < addDays(t, -2) ? TTL.votesPast : TTL.votesRecent;
}

// ---------- HTTP ----------

/** What a tk OData step can fail with. */
export type TkError = UpstreamError | SourceUnavailable | ToolInputError;

/** A tk step on the gegevensmagazijn: the services every one of them needs. */
export type Tk<A> = Effect.Effect<A, TkError, Upstream | Cache>;
export type TkFn<A> = Effect.fn.Return<A, TkError, Upstream | Cache>;

export function buildUrl(path: string, p: Params = {}): string {
  return `${BASE}/${path}${qs(p)}`;
}

/** tk on the core OData client: its own throttle, timeout and accept header; a 400 is the caller's query (not an outage). */
const TK_SPEC: ODataSpec<ToolInputError> = {
  source: SOURCE_ID,
  headers: { accept: ACCEPT_JSON },
  throttle: THROTTLE,
  timeoutMs: TIMEOUT_MS,
  badRequest: (_body, message) => inputError(`Tweede Kamer OData rejected the query: ${message}`, HINT_400),
};

/** What `fetch` gets, with ttl > 0 served from / stored in the tk cache under `key`. */
function kept<T>(key: string, ttl: number, fetch: Effect.Effect<T, TkError, Upstream>): Tk<T> {
  if (ttl <= 0) return fetch;
  return Effect.flatMap(Cache, (cache) => cache.cached({ source: SOURCE_ID, key, ttlSeconds: ttl }, fetch));
}

/** One request that is no list (entity by key, a path ending in `/$count`). With ttl > 0 served from / stored in the tk cache. */
export const one = Effect.fn("tk.one")(function* <T>(path: string, p: Params = {}, ttl = 0): TkFn<T> {
  const url = buildUrl(path, p);
  return yield* kept(url, ttl, getJson<T, ToolInputError>(url, TK_SPEC));
});

/**
 * $top for a list capped at `max`: one row more than `max`, so a cut shows as an extra row (with $top the server sends
 * no nextLink). At max = 250 that would be an HTTP 400, so $top is left out: the server's own page of 250 then carries
 * a nextLink when there is more. Above 250, server paging too.
 */
function listTop(max: number): number | undefined {
  return max < PAGE ? max + 1 : undefined;
}

const fetchList = Effect.fn("tk.fetchList")(function* <T>(path: string, p: Params, max: number): Effect.fn.Return<ListResult<T>, TkError, Upstream> {
  const params: Params = { ...p };
  if (params.$top === undefined) params.$top = listTop(max);
  // skiptoken paging is inherently sequential; callers parallelise by splitting the filter instead
  const { rows, next, count } = yield* followNextLinks<T, ToolInputError>(buildUrl(path, params), { ...TK_SPEC, max });
  const more = rows.length > max || next !== undefined;
  if (rows.length > max) rows.length = max;
  const out: ListResult<T> = count === undefined ? { rows } : { rows, count };
  if (more) out.more = true;
  return out;
});

/** Caching for a list: a TTL, and optionally how long a stored copy may stand in for a failed fetch. */
export interface ListCache {
  ttl: number;
  staleSeconds?: number;
}

function listRoute(key: string, c: ListCache) {
  return { source: SOURCE_ID, key, ttlSeconds: c.ttl, ...(c.staleSeconds === undefined ? {} : { staleSeconds: c.staleSeconds }) };
}

/**
 * Collection query with server-driven paging; `max` caps the rows fetched. A ttl > 0 caches the whole result; a
 * `ListCache` with ttl 0 stores it only as a fallback for a failed fetch (its `staleSeconds` says for how long).
 */
export const list = Effect.fn("tk.list")(function* <T>(path: string, p: Params = {}, max = 25, cache: number | ListCache = 0): TkFn<ListResult<T>> {
  return yield* keptList(path, p, max, cache, fetchList<T>(path, p, max));
});

/** `list` with the count of all rows. An answer without it is refused: the rows read here are no total. */
export const counted = Effect.fn("tk.counted")(function* <T>(path: string, p: Params, max: number, cache: number | ListCache = 0): TkFn<CountedList<T>> {
  const asked: Params = { ...p, $count: "true" };
  const fetch = Effect.flatMap(fetchList<T>(path, asked, max), (r) => Effect.map(countIn(r.count, buildUrl(path, asked), SOURCE_ID), (count) => ({ ...r, count })));
  return yield* keptList(path, asked, max, cache, fetch);
});

function keptList<A>(path: string, p: Params, max: number, cache: number | ListCache, fetch: Effect.Effect<A, TkError, Upstream>): Tk<A> {
  const c = typeof cache === "number" ? { ttl: cache } : cache;
  if (c.ttl <= 0 && c.staleSeconds === undefined) return fetch;
  return Effect.flatMap(Cache, (store) => store.cached(listRoute(`list:${max}:${buildUrl(path, p)}`, c), fetch));
}

export interface ChunkOptions<T> {
  /** Chunks paged at the same time (default 6). */
  concurrency?: number;
  /** Cache each chunk with `ttlFor(chunk end)`. */
  cache?: boolean;
  /** TTL of a cached chunk from its end day and today (default `chunkTtl`: settled months a week). */
  ttlFor?: (end: string, t: string) => number;
  /** Reads a row's date (OData date value); the $select must include the field. Turns on full-piece edge chunks. */
  dateOf?: (row: T) => string | null | undefined;
  /** Cut every month at the 15th (1-15, 16-end): for collections whose month is more than a few pages. */
  halves?: boolean;
}

/**
 * All rows of a large date-bounded collection: split the range into calendar months (or half months, `halves`, for
 * a collection too big for one month's pages) and page the chunks in parallel (`concurrency` at a time).
 * `filterFor(since, until)` returns the $filter per chunk. Each chunk is cached with `ttlFor(chunk end)` (default
 * `chunkTtl`) when `cache` is set.
 *
 * Edge chunks: when the rows carry their date (`dateOf` reads it, and the $select includes the field), an edge chunk
 * fetches its FULL calendar piece and the rows are filtered to [since, until] locally. The edge then has the same
 * cache key whatever `since` and `until` are: a call one day later reuses every chunk. It costs at most one month of
 * extra rows at each edge (a guard that counts the exact range, like MAX_STATS_QUESTIONS, can thus see up to about
 * two months more rows than it counted). Without `dateOf` the edges keep their exact bounds (less reuse, no extra
 * rows).
 */
export const listChunked = Effect.fn("tk.listChunked")(function* <T>(
  path: string,
  p: Params,
  filterFor: (since: string, until: string) => string,
  since: string,
  until: string,
  opts: ChunkOptions<T> = {},
): TkFn<T[]> {
  const { concurrency = 6, cache = false, dateOf, halves = false, ttlFor = chunkTtl } = opts;
  const t = dayAt(yield* Clock.currentTimeMillis);
  const ranges = dateOf ? calendarPieces(since, until, halves) : splitRange(since, until, halves);
  const parts = yield* Effect.forEach(
    ranges,
    ([s, e]) => list<T>(path, { ...p, $filter: filterFor(s, e) }, Number.POSITIVE_INFINITY, cache ? ttlFor(e, t) : 0),
    { concurrency },
  );
  const rows: T[] = [];
  for (const part of parts)
    for (const r of part.rows) {
      const d = dateOf ? dayOf(dateOf(r)) : undefined;
      if (dateOf && (d === undefined || d < since || d > until)) continue;
      rows.push(r);
    }
  return rows;
});

/** The Amsterdam calendar day of an OData date value (an offset or UTC timestamp), or undefined. */
function dayOf(v: string | null | undefined): string | undefined {
  if (!v) return undefined;
  const t = Date.parse(v);
  return Number.isNaN(t) ? undefined : dayAt(t);
}

/** Server-side count ($count=true&$top=0). ttl > 0 caches it. */
export function count(set: string, filter?: string, ttl = 0): Tk<number> {
  const url = buildUrl(set, { $filter: filter, $count: "true", $top: 0 });
  const asked = Effect.flatMap(getPage<unknown, ToolInputError>(url, TK_SPEC), (page) => countIn(page["@odata.count"], url, SOURCE_ID));
  // `count:` because the stored value is a number; older versions kept the whole page under the URL alone
  return kept(`count:${url}`, ttl, asked);
}

/** $apply results are paged at 250 rows like collections; more than this many pages is not a tool's job. */
export const MAX_APPLY_PAGES = 10;

export interface ApplyResult<T> {
  rows: T[];
  /** More groups exist upstream than were read (row or page cap hit). */
  afgekapt: boolean;
}

/**
 * An $apply query, following @odata.nextLink ($skip) up to `max` rows and MAX_APPLY_PAGES pages. `$top` inside
 * the params must be ≤ 250 (the server rejects more, also with $apply). `ttlSeconds` > 0 caches the whole result.
 */
export const applyPages = Effect.fn("tk.applyPages")(function* <T>(path: string, p: Params, max = Number.POSITIVE_INFINITY, ttlSeconds = 0): TkFn<ApplyResult<T>> {
  const url = buildUrl(path, p);
  const fetch = Effect.gen(function* () {
    const { rows, next } = yield* followNextLinks<T, ToolInputError>(url, { ...TK_SPEC, max, maxPages: MAX_APPLY_PAGES });
    const afgekapt = rows.length > max || next !== undefined;
    if (rows.length > max) rows.length = max;
    return { rows, afgekapt };
  });
  if (ttlSeconds <= 0) return yield* fetch;
  const cache = yield* Cache;
  return yield* cache.cached({ source: SOURCE_ID, key: `apply:${max}:${url}`, ttlSeconds }, fetch);
});

export interface GroupByOptions {
  filter?: string | undefined;
  aggregate?: string;
  orderby?: string;
  top?: number | undefined;
  /** Cache the result this many seconds (callers pass `votesTtl(until)`). */
  ttlSeconds?: number | undefined;
}

/**
 * $apply groupby with $count (or a custom aggregate); optional plain $orderby/$top (not inside $apply: HTTP 400).
 * Follows the pages of a large grouping (e.g. moties per lid since 2018: > 250 groups) up to MAX_APPLY_PAGES.
 */
export function groupBy<T = Record<string, unknown>>(set: string, props: string, opts: GroupByOptions = {}): Tk<ApplyResult<T>> {
  const agg = opts.aggregate ?? "$count as n";
  return applyPages<T>(
    set,
    {
      $apply: `${opts.filter ? `filter(${opts.filter})/` : ""}groupby((${props}),aggregate(${agg}))`,
      $orderby: opts.orderby,
      $top: opts.top,
    },
    opts.top ?? Number.POSITIVE_INFINITY,
    opts.ttlSeconds ?? 0,
  );
}

// ---------- shaping ----------

const NESTED_NEXT = "@odata.nextLink";

/**
 * Navigation paths whose nested $expand list was cut at 250 rows (`<Nav>@odata.nextLink` present), e.g.
 * ["Document", "Besluit/Stemming"]. One pass over the rows; unique, in first-seen order.
 */
export function truncatedNavs(rows: readonly unknown[]): string[] {
  const found = new Set<string>();
  function walk(x: unknown, path: string, level: number): void {
    // as in clean: deeper rows are refused by the format step
    if (level > MAX_DEPTH) return;
    if (Array.isArray(x)) {
      for (const v of x) walk(v, path, level + 1);
      return;
    }
    if (!x || typeof x !== "object") return;
    for (const k in x) {
      if (!Object.hasOwn(x, k)) continue;
      if (k.endsWith(NESTED_NEXT)) found.add(path + k.slice(0, -NESTED_NEXT.length));
      else {
        const v = (x as Record<string, unknown>)[k];
        if (v && typeof v === "object") walk(v, `${path}${k}/`, level + 1);
      }
    }
  }
  for (const r of rows) walk(r, "", 1);
  return [...found];
}

export interface NameParts {
  Roepnaam?: string | null;
  Tussenvoegsel?: string | null;
  Achternaam?: string | null;
}

export function naam(p?: NameParts | null): string | null {
  if (!p) return null;
  const parts: string[] = [];
  if (p.Roepnaam) parts.push(p.Roepnaam);
  if (p.Tussenvoegsel) parts.push(p.Tussenvoegsel);
  if (p.Achternaam) parts.push(p.Achternaam);
  return parts.join(" ");
}

export function trim(s?: string | null): string | null {
  return s ? s.trim() : null;
}

/**
 * Drop OData annotations (`@odata.*`, `X@odata.nextLink`) and undefined values, recursively. O(n). Stops past
 * `MAX_DEPTH`: the rest is left as it is, and the format step refuses the result.
 */
export function clean(x: unknown, level = 1): unknown {
  if (level > MAX_DEPTH) return x;
  if (Array.isArray(x)) {
    const out = new Array<unknown>(x.length);
    for (let i = 0; i < x.length; i++) out[i] = clean(x[i], level + 1);
    return out;
  }
  if (x && typeof x === "object") {
    const out: Record<string, unknown> = {};
    for (const k in x) {
      if (!Object.hasOwn(x, k) || k.includes("@odata")) continue;
      const v = (x as Record<string, unknown>)[k];
      if (v !== undefined) out[k] = clean(v, level + 1);
    }
    return out;
  }
  return x;
}
