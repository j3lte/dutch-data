/**
 * Luchtmeetnet open API (api.luchtmeetnet.nl/open_api): JSON, no key. Fair use is 100 requests per 5 minutes for the
 * whole network, so every call goes through one throttle with a sliding window (10 % headroom) and callers cache.
 * All values are unvalidated hourly means. Paged lists answer `{ pagination, data }`; a page past the end is a 200
 * with `last_page: 0` and no data.
 */
import { Effect } from "effect";
import { UpstreamError, type SourceUnavailable } from "../../core/errors.ts";
import { countIn, holding, holds } from "../../core/http/count.ts";
import { Upstream } from "../../core/http/upstream.ts";

export const SOURCE = "lucht";
export const BASE = "https://api.luchtmeetnet.nl/open_api";
/** 100 requests per 5 minutes is the documented fair use; 90 leaves room for another client on the same network. */
export const LUCHT_THROTTLE = { key: "lucht", perSecond: 2, window: { max: 90, ms: 300_000 } } as const;
/** Pages fetched in parallel: the throttle spaces them anyway, this only bounds what is in flight. */
const PAGE_CONCURRENCY = 2;

export interface Pagination {
  first_page: number;
  prev_page: number;
  current_page: number;
  last_page: number;
  next_page: number;
  page_list: number[];
}

export interface Page<T> {
  pagination: Pagination;
  data: T[];
}

/** `/stations?page=N` item. */
export interface StationListItem {
  number: string;
  location: string;
}

/** `/stations/{number}` data. `geometry.coordinates` is [lon, lat]. */
export interface StationDetail {
  type?: string | null;
  components?: string[] | null;
  geometry?: { type?: string; coordinates?: number[] } | null;
  municipality?: string | null;
  province?: string | null;
  organisation?: string | null;
  location?: string | null;
  year_start?: string | number | null;
  description?: { NL?: string | null; EN?: string | null } | null;
}

/** `/measurements` item: `timestamp_measured` is the END of the hourly mean, `…_start` is one hour earlier (UTC). */
export interface Measurement {
  station_number: string;
  formula: string;
  value: number | null;
  timestamp_measured: string;
  timestamp_measured_start?: string;
  timestamp_measured_end?: string;
}

/** `/lki` item: an integer index per station and hour. */
export interface LkiItem {
  station_number?: string;
  value: number | null;
  timestamp_measured: string;
}

/** `/concentrations` item: modelled value at a point for one hour (decimals). */
export interface Concentration {
  formula?: string;
  value: number;
  timestamp_measured: string;
}

export interface CacheSpec<A> {
  key: string;
  ttlSeconds: number;
  staleSeconds?: number;
  /** A stored value failing this is neither a hit nor a fallback (an empty live answer must not replace a good one). */
  valid?: (value: A) => boolean;
}

export interface GetOptions<A> {
  cache?: CacheSpec<A>;
  timeoutMs?: number;
}

export type Query = Record<string, string | number | undefined>;

/** `YYYY-MM-DDTHH:MM:SSZ`, the only start/end format the API accepts (a bare date is a 400). */
export function utcParam(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 19)}Z`;
}

export function apiUrl(path: string, query: Query = {}): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v !== undefined) q.set(k, String(v));
  const qs = q.toString();
  return `${BASE}${path}${qs ? `?${qs}` : ""}`;
}

/** One GET, JSON. Undefined query values are left out; the order of the keys is the order in the URL. */
export const get = Effect.fn("lucht.get")(function* <T>(path: string, query: Query = {}, opts: GetOptions<T> = {}): Effect.fn.Return<T, UpstreamError | SourceUnavailable, Upstream> {
  const up = yield* Upstream;
  return yield* up.json<T>({
    source: SOURCE,
    url: apiUrl(path, query),
    throttle: LUCHT_THROTTLE,
    ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
    ...(opts.cache ? { cache: opts.cache } : {}),
  });
});

function pageOf(query: Query, n: number): Query {
  return { ...query, page: n };
}

function pageCache<T>(opts: GetOptions<Page<T>>, n: number): GetOptions<Page<T>> {
  const { cache, ...rest } = opts;
  if (!cache) return rest;
  // only the first page is asked how many there are
  const valid = (page: Page<T>) => holds(page, ROWS) && (n > 1 || holds(page.pagination, { count: "last_page" })) && (cache.valid?.(page) ?? true);
  return { ...rest, cache: { ...cache, key: `${cache.key}:p${n}`, valid } };
}

/** An empty list has `data: []` and `last_page: 0`. */
const ROWS = { rows: "data" } as const;

/** Page `n` of a paged list, with its rows. */
function getPage<T>(path: string, query: Query, n: number, opts: GetOptions<Page<T>>): Effect.Effect<Page<T>, UpstreamError | SourceUnavailable, Upstream> {
  return Effect.flatMap(get<Page<T>>(path, pageOf(query, n), pageCache(opts, n)), (page) => holding(page, ROWS, apiUrl(path, pageOf(query, n)), SOURCE));
}

/**
 * Every row of a paged list: page 1, then pages 2..last_page two at a time. A `cache` option caches each page under
 * `<key>:p<n>`. The rows come back in page order.
 */
export const pages = Effect.fn("lucht.pages")(function* <T>(path: string, query: Query = {}, opts: GetOptions<Page<T>> = {}): Effect.fn.Return<T[], UpstreamError | SourceUnavailable, Upstream> {
  const first = yield* getPage(path, query, 1, opts);
  const last = yield* countIn(first.pagination?.last_page, apiUrl(path, pageOf(query, 1)), SOURCE);
  if (last <= 1) return first.data;
  const rest = yield* Effect.forEach(
    Array.from({ length: last - 1 }, (_, i) => i + 2),
    (n) => getPage(path, query, n, opts),
    { concurrency: PAGE_CONCURRENCY },
  );
  return [first, ...rest].flatMap((p) => p.data);
});
