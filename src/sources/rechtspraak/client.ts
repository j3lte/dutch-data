/**
 * HTTP access for Open Data van de Rechtspraak (data.rechtspraak.nl, XML) and Open Rechtspraak
 * (openrechtspraak.nl, JSON). Retries, backoff and the User-Agent come from src/core/http/upstream.ts.
 *
 * Service rules (rechtspraak.nl open-data page): "niet mogelijk meer dan 10 requests/calls per seconde" and no
 * full-set downloads. One throttle key (8/s) covers every request of this source, Open Rechtspraak
 * included (it documents no limit; sharing the throttle keeps us polite), and the tools cap pages and documents
 * per call (SCAN_MAX, DOC_MAX).
 */
import { Effect, type Scope } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { countIn, rowsIn } from "../../core/http/count.ts";
import { Upstream, type RequestSpec } from "../../core/http/upstream.ts";
import { type SourceUnavailable, UpstreamError } from "../../core/errors.ts";

export const SOURCE = "rechtspraak";
export const BASE = "https://data.rechtspraak.nl";
export const ORS_BASE = "https://openrechtspraak.nl/api/v1";

/** Server maximum for `max` on /uitspraken/zoeken. */
export const PAGE_MAX = 1000;
/** Max search pages per call (5 000 ECLIs; up to 6 aligned page fetches from an unaligned offset): no bulk downloads. */
export const SCAN_MAX = 5;
/** Max documents fetched per call. */
export const DOC_MAX = 50;
/** Open Rechtspraak's maximum `limit`. */
export const ORS_PAGE_MAX = 100;
/** Requests per second, under the service's 10/s. */
export const REQUESTS_PER_SECOND = 8;
/**
 * In-flight requests per tool call (`pool` limit); the throttle spaces their starts. The service is not sized for
 * spikes. The pool only keeps the throttle queue short: a request's timeout starts before it waits for its slot.
 */
export const CONCURRENCY = 4;

export const HOUR_S = 3_600;
export const DAY_S = 86_400;
/** Value lists change a few times a year. */
export const LIST_TTL = 30 * DAY_S;
/** A ruling's metadata and text rarely change after publication. */
export const DOC_TTL = 30 * DAY_S;
/**
 * A ruling can be withdrawn or republished with changes, and the by-ECLI call sees no modified date, so the fresh
 * time stays at 30 days and only the fallback (served with a stale note) grows: 30 days past it.
 */
export const DOC_STALE_S = DOC_TTL + 30 * DAY_S;
/** Search pages and counts: new rulings arrive daily. */
export const SEARCH_TTL = HOUR_S;
/**
 * A count for a period that is over (ended before this year): only late publications move it. On an outage the
 * default 30-day stale fallback (with stale note) still applies.
 */
export const CLOSED_COUNT_TTL = DAY_S;
/** Open Rechtspraak (judges, linked rulings) lags months behind anyway. */
export const ORS_TTL = DAY_S;

/** Deep `from` offsets take 7–10 s and a page of 1000 entries is ~550 KB: more than the 15 s default allows. */
const TIMEOUT_MS = 60_000;

/** One throttle key for every request of this source, Open Rechtspraak included. */
export const THROTTLE = { key: SOURCE, perSecond: REQUESTS_PER_SECOND } as const;

export type RechtspraakError = UpstreamError | SourceUnavailable;

const BOM = /^\uFEFF/;

/** `application/problem+json` body of a 400 → its validation messages ("The value '2024-13-45' is not valid."). */
function problemMessage(body: string): string {
  try {
    const j = JSON.parse(body) as { errors?: Record<string, string[]>; title?: string };
    if (j.errors) return Object.values(j.errors).flat().join("; ");
    if (j.title) return j.title;
  } catch {
    // not JSON
  }
  return body.trim().slice(0, 300);
}

/**
 * GET an XML resource of data.rechtspraak.nl. Fails with UpstreamError (status 404 for an unknown ECLI; 400 with the
 * service's validation message).
 */
export const getXml = Effect.fn("rechtspraak.getXml")(
  function* (url: string): Effect.fn.Return<string, RechtspraakError, Upstream | Scope.Scope> {
    const upstream = yield* Upstream;
    const spec: RequestSpec = {
      source: SOURCE,
      url,
      throttle: THROTTLE,
      timeoutMs: TIMEOUT_MS,
      headers: { accept: "application/xml, application/atom+xml" },
      allowStatus: [400],
    };
    const res = yield* upstream.request(spec);
    const body = yield* upstream.read(res, spec);
    if (res.status === 400) return yield* new UpstreamError({ source: SOURCE, status: 400, message: problemMessage(body), url, reason: "status" });
    return body.replace(BOM, "");
  },
  Effect.scoped,
);

/** One page of a list of Open Rechtspraak, and how many items there are in all. */
export interface OrsList<T> {
  count: number;
  data: T[];
}

/** GET a list route of Open Rechtspraak (`path` relative to /api/v1). Uncached: callers cache parsed results. */
export const getOrsList = Effect.fn("rechtspraak.getOrsList")(function* <T>(path: string): Effect.fn.Return<OrsList<T>, RechtspraakError, Upstream> {
  const upstream = yield* Upstream;
  const url = `${ORS_BASE}/${path}`;
  const answer = yield* upstream.json<{ count?: number; data?: T[] | null } | null>({ source: SOURCE, url, throttle: THROTTLE, timeoutMs: TIMEOUT_MS });
  const count = yield* countIn(answer?.count, url, SOURCE);
  // a search without judges sends []; a judge without rulings was never seen, and a count of 0 needs no list
  return { count, data: count === 0 ? [] : yield* rowsIn(answer?.data, url, SOURCE) };
});

export function isNotFound(err: unknown): boolean {
  return err instanceof UpstreamError && err.status === 404;
}

/** `fetch` through the cache under this source's `key`, fresh for `ttlSeconds` (fallback limit `staleSeconds`, else from the TTL's class). */
export const cachedFor = Effect.fn("rechtspraak.cachedFor")(function* <A, E, R>(key: string, ttlSeconds: number, fetch: Effect.Effect<A, E, R>, staleSeconds?: number): Effect.fn.Return<A, E | UpstreamError, R | Cache> {
  const cache = yield* Cache;
  return yield* cache.cached({ source: SOURCE, key, ttlSeconds, ...(staleSeconds === undefined ? {} : { staleSeconds }) }, fetch);
});
