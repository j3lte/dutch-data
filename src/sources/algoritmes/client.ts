/**
 * The register's keyless JSON API (`/api/algoritme/NLD`, the one algoritmes.overheid.nl's own pages use; FastAPI
 * "Application API"). Search is a POST with a JSON body (a query, no change), one record a GET. Statuses (probed
 * 2026-12-21): an unknown LARS code is 404 `{"detail":"Kan algoritme niet vinden."}`, a bad body is 422; 404 becomes a
 * ToolInputError inside the fetch, so it is never cached. Nothing here is cached raw: search answers carry whole
 * records (~12 KB each), so each route stores the shaped value (rows, one facet, one detail). Cache keys use the body
 * with sorted keys, so the same query in another key order shares an entry.
 */
import { Effect } from "effect";
import type { Scope } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { inputError, type SourceUnavailable, type ToolInputError, type UpstreamError } from "../../core/errors.ts";
import { parse } from "../../core/http/odata.ts";
import { Upstream, type RequestSpec } from "../../core/http/upstream.ts";
import { cacheKey, canonicalJson } from "../../lib/cache-key.ts";
import type { Body } from "./filters.ts";

export const SOURCE = "algoritmes";
export const ORIGIN = "https://algoritmes.overheid.nl";
const API = `${ORIGIN}/api/algoritme/NLD`;
export const HOUR_S = 3_600;
export const DAY_S = 86_400;
/** Up to 5 requests per second: polite for a keyless site API with no documented limit. */
const THROTTLE = { key: SOURCE, perSecond: 5 } as const;

export type AlgError = UpstreamError | SourceUnavailable | ToolInputError;

const fetchOnce = Effect.fn("algoritmes.fetch")(
  function* <T>(spec: RequestSpec, notFound?: () => ToolInputError): Effect.fn.Return<T, AlgError, Upstream | Scope.Scope> {
    const up = yield* Upstream;
    const res = yield* up.request(spec);
    const body = yield* up.read(res, spec);
    if (res.status === 404 && notFound) return yield* Effect.fail(notFound());
    return yield* parse<T>(body, spec.url, SOURCE, res.status);
  },
  Effect.scoped,
);

/** Run a search body once (POST) and shape the answer before it is cached under `kind` + the body. */
export const query = Effect.fn("algoritmes.query")(function* <A, T>(kind: string, body: Body, shape: (answer: A) => T, ttlSeconds = HOUR_S): Effect.fn.Return<T, AlgError, Upstream | Cache> {
  const cache = yield* Cache;
  const spec: RequestSpec = { source: SOURCE, url: API, method: "POST", body: JSON.stringify(body), throttle: THROTTLE, headers: { accept: "application/json", "content-type": "application/json" } };
  const key = cacheKey("q", canonicalJson({ kind, body }));
  return yield* cache.cached({ source: SOURCE, key, ttlSeconds }, Effect.map(fetchOnce<A>(spec), shape));
});

/** One record by LARS code (GET), shaped and cached a day; an unknown code is an input error and not cached. */
export const getOne = Effect.fn("algoritmes.getOne")(function* <A, T>(lars: string, shape: (record: A) => T): Effect.fn.Return<T, AlgError, Upstream | Cache> {
  const cache = yield* Cache;
  const url = `${API}/${lars}`;
  const spec: RequestSpec = { source: SOURCE, url, throttle: THROTTLE, headers: { accept: "application/json" }, allowStatus: [404] };
  const missing = () => inputError(`no algorithm with LARS code ${lars}`, "Find codes with algoritmes_search (lars).");
  return yield* cache.cached({ source: SOURCE, key: cacheKey("d", lars), ttlSeconds: DAY_S }, Effect.map(fetchOnce<A>(spec, missing), shape));
});
