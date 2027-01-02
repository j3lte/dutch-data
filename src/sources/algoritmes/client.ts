/**
 * The register's keyless JSON API (`/api/algoritme/NLD`, the one algoritmes.overheid.nl's own pages use; FastAPI
 * "Application API"). Search is a POST with a JSON body (a query, no change), one record a GET. Statuses (probed
 * 2026-12-21): an unknown LARS code is 404 `{"detail":"Kan algoritme niet vinden."}`, a bad body is 422; 404 becomes a
 * ToolInputError inside the fetch, so it is never cached. Nothing here is cached raw: search answers carry whole
 * records (~12 KB each), so each route stores the shaped value (rows, facets, one detail). The body itself is the cache key:
 * filters.ts builds it in one fixed key order, whatever the order of the tool's arguments.
 */
import { Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { inputError, type SourceUnavailable, type ToolInputError, type UpstreamError } from "../../core/errors.ts";
import { holding, lacking } from "../../core/http/count.ts";
import { requestParsed } from "../../core/http/request-parsed.ts";
import type { Upstream, RequestSpec } from "../../core/http/upstream.ts";
import { cacheKey } from "../../lib/cache-key.ts";
import type { Body } from "./filters.ts";
import type { Answer } from "./shape.ts";

export const SOURCE = "algoritmes";
export const ORIGIN = "https://algoritmes.overheid.nl";
const API = `${ORIGIN}/api/algoritme/NLD`;
export const HOUR_S = 3_600;
export const DAY_S = 86_400;
/** Up to 5 requests per second: polite for a keyless site API with no documented limit. */
const THROTTLE = { key: SOURCE, perSecond: 5 } as const;

export type AlgError = UpstreamError | SourceUnavailable | ToolInputError;

const ask = Effect.fn("algoritmes.ask")(function* (spec: RequestSpec): Effect.fn.Return<Answer, AlgError, Upstream> {
  const answer = yield* holding(yield* requestParsed<Partial<Answer>>(spec), { rows: "results", count: "total_count" }, API, SOURCE);
  const { filter_data } = answer;
  return filter_data ? { ...answer, filter_data } : yield* lacking("no facets", API, SOURCE);
});

/** Run a search body once (POST) and shape the answer before it is cached under `kind` + the body. */
export const query = Effect.fn("algoritmes.query")(function* <T>(kind: string, body: Body, shape: (answer: Answer) => T, ttlSeconds = HOUR_S): Effect.fn.Return<T, AlgError, Upstream | Cache> {
  const cache = yield* Cache;
  const json = JSON.stringify(body);
  const spec: RequestSpec = { source: SOURCE, url: API, method: "POST", body: json, throttle: THROTTLE, headers: { accept: "application/json", "content-type": "application/json" } };
  const key = cacheKey(kind, json);
  return yield* cache.cached({ source: SOURCE, key, ttlSeconds }, Effect.map(ask(spec), shape));
});

/** One record by LARS code (GET), shaped and cached a day; an unknown code is an input error and not cached. */
export const getOne = Effect.fn("algoritmes.getOne")(function* <A, T>(lars: string, shape: (record: A) => T): Effect.fn.Return<T, AlgError, Upstream | Cache> {
  const cache = yield* Cache;
  const url = `${API}/${lars}`;
  const spec: RequestSpec = { source: SOURCE, url, throttle: THROTTLE, headers: { accept: "application/json" }, allowStatus: [404] };
  const missing = () => inputError(`no algorithm with LARS code ${lars}`, "Find codes with algoritmes_search (lars).");
  return yield* cache.cached({ source: SOURCE, key: cacheKey("d", lars), ttlSeconds: DAY_S }, Effect.map(requestParsed<A>(spec, (status) => (status === 404 ? missing() : undefined)), shape));
});
