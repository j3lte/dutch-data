/**
 * HTTP for the Politie open data: the CBS "derden" OData v3 API on dataderden.cbs.nl (catalog `Politie`;
 * data.politie.nl is only an Angular viewer of it) and api.politie.nl (live content). UA, timeout, retries, backoff,
 * breaker and caps come from the core Upstream service.
 *
 * dataderden quirks (verified 2026-12-15): ODataApi answers HTTP 500 "…less than 10000 records…" above 10 000 rows
 * (the ODataFeed variant pages by 10 000 via `odata.nextLink`), `$skip` only works on the Feed, `$orderby` and filters
 * on topics are silently ignored, and every error is an HTTP 500 with a plain-text body.
 */
import { Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { type SourceUnavailable, type ToolInputError, UpstreamError } from "../../core/errors.ts";
import { getPage, parse, type ODataSpec } from "../../core/http/odata.ts";
import { rowsIn } from "../../core/http/count.ts";
import { Upstream, type RequestSpec } from "../../core/http/upstream.ts";
import type { Memo } from "../../core/memo.ts";
import { atMost } from "../../core/value-limit.ts";
import { odataMessage, qs, type ODataPage, type RawRow } from "../../lib/odata.ts";
import { capAsUpstream, V3_CAP, v3Fetch } from "../cbs/lib.ts";

export const SOURCE = "politie";
export const HOST = "https://dataderden.cbs.nl";
export const API = `${HOST}/ODataApi/OData`;
export const FEED = `${HOST}/ODataFeed/OData`;
export const CATALOG = `${HOST}/ODataCatalog/Tables`;
export const PAPI = "https://api.politie.nl";
/** ODataApi row cap (HTTP 500 above). */
export const CAP = V3_CAP;

export const MINUTE_S = 60;
export const HOUR_S = 3_600;
export const DAY_S = 86_400;
/** The catalog and TableInfos: they carry the `Modified` stamp that the keys below follow, so they stay short. */
export const CATALOG_TTL = 12 * HOUR_S;
/** Code lists and DataProperties: tables are refreshed monthly (the 15th), quarterly for 47025. Keys carry the table's Modified stamp. */
export const META_TTL = 7 * DAY_S;
/**
 * Query results: keys carry the table's Modified stamp, so a republished table never serves old rows. Its only use is
 * `derivedRows` (the `cells:<stamp>:` key). dataderden.cbs.nl is the same CBS platform with the same delivery stamps
 * (a correction is a new delivery with a new `Modified`), and TableInfos is re-read every 12 h (CATALOG_TTL), so a
 * corrected table gets a new key within half a day: 30 days is safe.
 */
export const DATA_TTL = 30 * DAY_S;
/** A day of fallback past the fresh time of DATA_TTL. */
export const DATA_STALE_S = 31 * DAY_S;
/**
 * Query results whose key holds no real stamp (the catalog failed, or lacks the table: NO_STAMP): nothing retires such
 * a row when the table changes, so it keeps the old 1 day, with the default fallback of its TTL class.
 */
export const UNSTAMPED_DATA_TTL = DAY_S;
/** api.politie.nl lists (gezocht, vermist, nieuws). */
export const LIVE_TTL = 10 * MINUTE_S;
/** One case, wijkagenten, politiebureaus: change rarely. */
export const SLOW_TTL = DAY_S;
/** Wanted and missing persons (lists and cases): a stored answer never stands in once it is over an hour old. */
export const PERSON_STALE_S = HOUR_S;

/** Upstream failures of this source (HTTP, breaker). */
export type PolitieError = UpstreamError | SourceUnavailable;

/** What the politie code needs: HTTP, the cache, and the memo behind the CBS catalog. */
export type PolitieServices = Upstream | Cache | Memo;

/** A politie step: upstream failures or bad input, on the politie services. */
export type Pol<A> = Effect.Effect<A, PolitieError | ToolInputError, PolitieServices>;
export type PolFn<A> = Effect.fn.Return<A, PolitieError | ToolInputError, PolitieServices>;

/** Breaker keys: dataderden and PDOK fail on their own, apart from api.politie.nl (the default key `politie`). */
export const DERDEN_BREAKER = "politie-derden";
export const PDOK_BREAKER = "politie-pdok";

/**
 * dataderden calls, attributed to `politie` (own cache file and stats). Filtered calls take 0.35–0.7 s, a Feed page
 * of 10 000 rows ≈ 1.5 s: 60 s leaves room for slow moments; an unexplained 500 is retried once.
 */
const DERDEN: ODataSpec<UpstreamError> = {
  source: SOURCE,
  timeoutMs: 60_000,
  retries: 1,
  breakerKey: DERDEN_BREAKER,
  // the row cap outside `rows` (catalog, metadata): a refusal, never retried (v3Fetch handles it for data)
  refuse: (body, message) => capAsUpstream(SOURCE, body, message),
};
const HEADERS = { accept: "application/json" };

/** Portal link for citing a table. */
export function portal(table: string): string {
  return `https://data.politie.nl/#/Politie/nl/dataset/${table}/table`;
}

export type Params = Record<string, string | number | undefined>;

/** URL with a query string; undefined/empty values are left out. OData calls add `$format=json`. */
export function url(base: string, p: Params = {}, odata = true): string {
  return `${base}${qs(odata ? { ...p, $format: "json" } : p)}`;
}

export type { RawRow } from "../../lib/odata.ts";

function derdenPage<T>(u: string): Effect.Effect<ODataPage<T>, PolitieError, Upstream> {
  return getPage<T, UpstreamError>(u, DERDEN);
}

/** The rows of a list on dataderden that fits in one page (OData errors with the server's message; the row cap is a refusal). */
export function derdenRows<T>(u: string): Effect.Effect<T[], PolitieError, Upstream> {
  return Effect.map(derdenPage<T>(u), (page) => page.value);
}

export interface RowsOptions {
  /** Cache the rows for this many seconds (key = URL, plus `stamp`). */
  ttl?: number;
  /** The table's Modified stamp: part of the cache key. */
  stamp?: string;
  /** Go straight to the ODataFeed. */
  feed?: boolean;
  /** Stop paging once this many rows are in (raw passthrough). */
  max?: number;
}

/** The ODataApi URL of a query: the identity of its rows (cache keys are built on it). */
export function rowsUrl(table: string, entity: string, p: Params): string {
  return url(`${API}/${table}/${entity}`, p);
}

function fetchRows<T>(apiUrl: string, o: RowsOptions): Effect.Effect<T[], PolitieError, Upstream> {
  const { refuse: _refuse, ...spec } = DERDEN;
  return v3Fetch<T>(apiUrl, { ...spec, ...(o.feed ? { feed: true } : {}), ...(o.max === undefined ? {} : { max: o.max }) });
}

/** Every row of a query: ODataApi first (fast); if the result exceeds 10 000 rows, page the ODataFeed. */
export const rows = Effect.fn("politie.rows")(function* <T = RawRow>(table: string, entity: string, p: Params, o: RowsOptions = {}): Effect.fn.Return<T[], PolitieError, Upstream | Cache> {
  const apiUrl = rowsUrl(table, entity, p);
  const fetchAll = fetchRows<T>(apiUrl, o);
  if (!o.ttl) return yield* fetchAll;
  const cache = yield* Cache;
  return yield* cache.cached({ source: SOURCE, key: `rows:${o.feed ? "feed:" : ""}${o.max ?? ""}:${o.stamp ?? ""}:${apiUrl}`, ttlSeconds: o.ttl }, fetchAll);
});

export interface DerivedRoute {
  /** Go straight to the ODataFeed. */
  feed?: boolean;
  staleSeconds?: number;
  /** Most rows read; paging stops past it and `refusal` is the answer. */
  maxRows: number;
  refusal: () => ToolInputError;
}

/**
 * The rows of a query folded into a smaller value, and only that value cached under `key` (the raw rows are about
 * 113 bytes each, a nationwide buurt × months query 18 MB): a hit skips the download, the parse and the fold. More
 * rows than `maxRows` fail inside the stored fetch, so that a part is never stored as the whole.
 */
export function derivedRows<T, A>(apiUrl: string, key: string, ttl: number, derive: (rows: T[]) => A, route: DerivedRoute): Effect.Effect<A, PolitieError | ToolInputError, Upstream | Cache> {
  const { feed = false, staleSeconds, maxRows, refusal } = route;
  const load = Effect.map(atMost(fetchRows<T>(apiUrl, { feed, max: maxRows + 1 }), maxRows, refusal), derive);
  return Effect.flatMap(Cache, (cache) => cache.cached({ source: SOURCE, key, ttlSeconds: ttl, ...(staleSeconds === undefined ? {} : { staleSeconds }) }, load));
}

/** `derdenRows` (TableInfos, catalog), cached: the whole page, as the stored answers of older versions hold it. */
export function derdenCached<T>(u: string, ttl: number): Effect.Effect<T[], PolitieError, Upstream | Cache> {
  const page = Effect.flatMap(Cache, (cache) => cache.cached({ source: SOURCE, key: `json:${u}`, ttlSeconds: ttl }, derdenPage<T>(u)));
  return Effect.map(page, (p) => p.value);
}

export interface PapiOptions<T = unknown> {
  /** The list a 200 must hold: nothing found is a 204, so an answer without it is a refusal. */
  rows?: keyof T;
  /** Cache for this many seconds; 0 or unset = uncached. */
  ttl?: number;
  /** 400/404 → null (a case id of the other kind). */
  missingOk?: boolean;
  /** How long a stored answer may stand in for a failed fetch (person data: 1 h). Default: the TTL's class. */
  staleSeconds?: number;
}

const papiGet = Effect.fn("politie.papiGet")(function* <T>(u: string, path: string, { missingOk, rows }: PapiOptions<T>): Effect.fn.Return<T | null, PolitieError, Upstream> {
  const up = yield* Upstream;
  const { status, body } = yield* up.reply({ source: SOURCE, url: u, headers: HEADERS, timeoutMs: 30_000, allowStatus: [400, 404] });
  if (status === 400 || status === 404) {
    if (missingOk) return null;
    return yield* new UpstreamError({ source: SOURCE, status, message: `api.politie.nl refused ${path}: ${odataMessage(body) || "no reason given"}`, url: u, reason: "status" });
  }
  // a 204 has no body
  if (!body.trim()) return null;
  const answer = yield* parse<T | null>(body, u, SOURCE, status);
  if (rows !== undefined) yield* rowsIn(answer?.[rows] as unknown[] | undefined, u, SOURCE);
  return answer;
});

/**
 * GET api.politie.nl. 204 No Content (nothing found, e.g. no urgent message) → null. `missingOk`: 400/404 → null too
 * (a case id of the other kind). Other 400s are the API's paging rules: maxnumberofitems ≤ 25, offset a multiple of it.
 */
export const papi = Effect.fn("politie.papi")(function* <T>(path: string, p: Params = {}, o: PapiOptions<T> = {}): Effect.fn.Return<T | null, PolitieError, Upstream | Cache> {
  const u = url(`${PAPI}/${path}`, p, false);
  const get = papiGet<T>(u, path, o);
  if (!o.ttl) return yield* get;
  const cache = yield* Cache;
  const { rows } = o;
  const route = {
    source: SOURCE,
    key: `papi:${u}`,
    ttlSeconds: o.ttl,
    ...(o.staleSeconds === undefined ? {} : { staleSeconds: o.staleSeconds }),
    // a null is a 204; an older version stored answers without their list
    valid: (answer: T | null) => answer === null || rows === undefined || Array.isArray(answer?.[rows]),
  };
  return yield* cache.cached(route, get);
});
