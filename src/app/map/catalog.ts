/**
 * What cartomap publishes, as the tool needs it: the years of each region type (from cartomap's index.csv, cached for a
 * day), and whether one file exists and how big it is (one cached HEAD per file). Without the site and without a cached
 * copy the recorded index (recorded-index.ts) answers instead, and the catalog says so.
 *
 * Cached under the meta source `dutch-data` (no cache or HTTP code changed for it): the stored index is kept 90 days as a
 * fallback, the HEAD answers 1 day.
 */
import { Clock, Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { UpstreamError } from "../../core/errors.ts";
import { Upstream } from "../../core/http/upstream.ts";
import { CARTOMAP_BASE, expandYears, parseIndex } from "./index-csv.ts";
import { RECORDED, RECORDED_DATE } from "./recorded-index.ts";

const SOURCE = "dutch-data";
/** Breaker key: cartomap's failures never cut off another source. */
const BREAKER = "cartomap";
const DAY = 86_400;
const INDEX_URL = `${CARTOMAP_BASE}/index.csv`;
const MAX_INDEX_BYTES = 1_000_000;

export interface Catalog {
  /** Years per region type, ascending. */
  years: ReadonlyMap<string, readonly number[]>;
  /** True: from cartomap's index. False: the recorded copy, because the site could not be reached. */
  live: boolean;
  /** Date (UTC, yyyy-mm-dd) the index was fetched, or of the recorded copy. */
  datum: string;
}

/** The index text and when it was fetched, as stored in the cache. */
interface StoredIndex {
  csv: string;
  datum: string;
}

function dayOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

const fetchIndex = Effect.fn("app.map.fetchIndex")(function* () {
  const up = yield* Upstream;
  const csv = yield* up.text({ source: SOURCE, url: INDEX_URL, maxBytes: MAX_INDEX_BYTES, breakerKey: BREAKER });
  // a 200 that is no index (an error page) is not cached and not trusted
  if (parseIndex(csv).size === 0) {
    return yield* new UpstreamError({ source: SOURCE, status: 200, message: "index.csv holds no usable rows", url: INDEX_URL, reason: "refused" });
  }
  const datum = dayOf(yield* Clock.currentTimeMillis);
  return { csv, datum } satisfies StoredIndex;
});

/** The recorded index as a catalog: every type's years, no request. */
export function recordedCatalog(): Catalog {
  const years = new Map(Object.entries(RECORDED).map(([regio, r]) => [regio, expandYears(r.jaren)]));
  return { years, live: false, datum: RECORDED_DATE };
}

/** The live catalog (cached for a day, a stored copy stands in for 90 days), else the recorded one. Never fails. */
export const loadCatalog = Effect.fn("app.map.loadCatalog")(function* () {
  const cache = yield* Cache;
  return yield* cache.cached({ source: SOURCE, key: "cartomap:index.csv", ttlSeconds: DAY, staleSeconds: 90 * DAY }, fetchIndex()).pipe(
    Effect.map((s): Catalog => ({ years: parseIndex(s.csv), live: true, datum: s.datum })),
    Effect.catch(() => Effect.succeed(recordedCatalog())),
  );
});

/** Whether a file exists on the site and, when the HEAD says, its size in bytes. */
export interface Head {
  bestaat: boolean;
  bytes?: number;
}

/**
 * GitHub Pages sends the content-length of the gzip body when the request accepts gzip: asking for `identity` makes it
 * the file's size. A 404 is an answer, not a failure.
 */
const requestHead = Effect.fn("app.map.requestHead")(function* (path: string) {
  const up = yield* Upstream;
  const res = yield* up.request({ source: SOURCE, url: `${CARTOMAP_BASE}/${path}`, method: "HEAD", headers: { "accept-encoding": "identity" }, allowStatus: [404], breakerKey: BREAKER });
  if (res.status === 404) return { bestaat: false } satisfies Head;
  const bytes = Number(res.headers["content-length"]);
  return Number.isFinite(bytes) && bytes > 0 ? ({ bestaat: true, bytes } satisfies Head) : ({ bestaat: true } satisfies Head);
});

/** One cached HEAD per file (`wgs84/gemeente_2025.geojson`). Fails with the upstream error when the site cannot say. */
export const headFile = Effect.fn("app.map.headFile")(function* (path: string) {
  const cache = yield* Cache;
  return yield* cache.cached({ source: SOURCE, key: `cartomap:head:${path}`, ttlSeconds: DAY }, Effect.scoped(requestHead(path)));
});
