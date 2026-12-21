/**
 * Requests to OpenBesluitvorming's JSON API. Errors are JSON `{code, error, hint}`: we branch on `code` (the Dutch
 * text may change). 400/404/410 come back as ToolInputErrors and are never cached (the fetch runs inside
 * `Cache.cached`, like tenderned): a 410 after a cached 200 must not be answered from the cache once the TTL has passed.
 * A search the API gives up on (503 `search_busy`, 504 `search_timeout`, and 502 for a transcript search over every
 * council) is let through on the search route only, so `Upstream` does not retry it: a retry costs rate-limit units
 * and times out again. It does not count for the cutoff, a stored answer may stand in for it, and without one it is a
 * ToolInputError that says how to search instead. 429 and every other 5xx stay with `Upstream` (retry, Retry-After,
 * stale fallback).
 */
import { Effect } from "effect";
import type { Scope } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { inputError, ToolInputError, UpstreamError, type SourceUnavailable } from "../../core/errors.ts";
import { parse } from "../../core/http/odata.ts";
import type { ThrottleSpec } from "../../core/http/throttle.ts";
import { Upstream, type RequestSpec } from "../../core/http/upstream.ts";
import { API, SOURCE } from "./notes.ts";

/**
 * One shared bucket (60 units a minute upstream; a search of up to 24 rows is 1 unit). overheid_get reuses it for the
 * same host. The spacing counts requests, not units: a quoted phrase (up to 6 units) or a long page can still run into
 * a 429, which `Upstream` waits out by its Retry-After.
 */
export const RAAD_THROTTLE: ThrottleSpec = { key: SOURCE, perSecond: 1 };

export type RaadError = ToolInputError | UpstreamError | SourceUnavailable;

export const DAY_S = 86_400;
export const TTL = { sources: DAY_S, status: 3_600, dcat: DAY_S, search: 900, entity: 1_800 } as const;
/** Entities taken down on request must stop being served soon; searches name them too. Status: freshness is the point. */
export const STALE = { status: DAY_S, search: 3_600, entity: 3_600 } as const;

const ALLOWED = [400, 404, 410] as const;
/** Also let through on the search route: the API gave up on this query, a retry gives up again. */
export const SEARCH_ALLOWED = [...ALLOWED, 503, 504] as const;

export interface ApiBody {
  code?: string;
  error?: string;
  hint?: string;
  reason?: string;
  removedAt?: string;
}

/** The JSON error body, `{}` when the body is empty or not JSON. */
export function apiBody(body: string): ApiBody {
  try {
    const b: unknown = JSON.parse(body);
    return typeof b === "object" && b !== null && !Array.isArray(b) ? (b as ApiBody) : {};
  } catch {
    return {};
  }
}

type Mapper = (b: ApiBody, id: string | undefined) => ToolInputError;

const BAD_INPUT = (what: string): Mapper => () => inputError(`OpenBesluitvorming refused ${what}`, "Check the values; dates are YYYY-MM-DD, limit 1 to 100.");

/** What each documented `code` means for the model. */
const MAPPERS: ReadonlyMap<string, Mapper> = new Map<string, Mapper>([
  ["unknown_organization", () => inputError("organisatie is not a source key", "Use a name or a key from raad_sources; keys are case-sensitive.")],
  ["invalid_date", () => inputError("van/tot must be a real date, YYYY-MM-DD", "No time or time zone behind the date.")],
  ["unsupported_phrase_slop", () => inputError('zoek: proximity ("a b"~N) is not supported', 'Use plain words, or a quoted phrase without ~N.')],
  ["missing_query", () => inputError("give zoek or organisatie", "A search needs words or one council.")],
  ["invalid_limit", BAD_INPUT("the limit")],
  ["invalid_offset", BAD_INPUT("the offset")],
  ["entity_not_found", (_b, id) => inputError(`no item ${id ?? ""}`.trim(), "Use an id from raad_search.")],
  ["entity_removed", (b, id) => inputError(`${id ?? "the item"} was removed (${b.reason ?? "no reason given"}${b.removedAt ? `, ${b.removedAt.slice(0, 10)}` : ""})`, "The source no longer publishes it; ask the griffie.")],
]);

/** 502 without a body: the API's gateway gives up on a transcript search over every council. */
const TRANSCRIPTS_TOO_BROAD = "transcripts_too_broad";

/** Searches the API gave up on, by `code`: an UpstreamError inside the cache (so a stored answer can stand in), then this. */
const GIVEN_UP: ReadonlyMap<string, () => ToolInputError> = new Map([
  ["search_busy", () => inputError("phrase searches are busy right now", "Search the same words without quotes (an ordinary search), or retry in a minute.")],
  ["search_timeout", () => inputError("the search took too long", "Use fewer or rarer words and drop the quotes; narrow with van/tot.")],
  [TRANSCRIPTS_TOO_BROAD, () => inputError("searching the transcripts of every council took too long", "Name one council in organisatie, or give a short recent period with van/tot (a few weeks).")],
]);

function givenUpCode(status: number, b: ApiBody): string | undefined {
  if (status === 502) return TRANSCRIPTS_TOO_BROAD;
  return b.code !== undefined && GIVEN_UP.has(b.code) ? b.code : undefined;
}

function explain(e: RaadError): RaadError {
  return (e instanceof UpstreamError ? GIVEN_UP.get(e.message)?.() : undefined) ?? e;
}

function unexpected(spec: RequestSpec, status: number, b: ApiBody): UpstreamError {
  return new UpstreamError({ source: SOURCE, status, message: b.error ?? b.code ?? "unexpected answer", url: spec.url, reason: "status" });
}

/** The failure for an error answer: a mapped code is input to fix; anything else is the upstream's. */
export const failure = Effect.fn("raad.failure")(function* (spec: RequestSpec, status: number, body: string, id: string | undefined): Effect.fn.Return<ToolInputError | UpstreamError, never, Upstream> {
  const b = apiBody(body);
  const mapper = b.code === undefined ? undefined : MAPPERS.get(b.code);
  if (mapper) return mapper(b, id);
  const code = givenUpCode(status, b);
  if (code) return new UpstreamError({ source: SOURCE, status, message: code, url: spec.url, reason: "status" });
  const err = unexpected(spec, status, b);
  // an allowed 5xx is not counted by the breaker on its own
  if (status >= 500) yield* (yield* Upstream).count(spec, err);
  return status === 400 ? inputError(`OpenBesluitvorming refused the request: ${b.error ?? "no reason given"}`, b.hint) : err;
});

interface Fetched<T> {
  url: string;
  /** Entity id, for the not-found and removed messages. */
  id?: string;
  timeoutMs?: number;
  allowStatus?: readonly number[];
  shape: (raw: unknown) => T;
}

const fetchOnce = Effect.fn("raad.fetchOnce")(
  function* <T>(f: Fetched<T>): Effect.fn.Return<T, RaadError, Upstream | Scope.Scope> {
    const up = yield* Upstream;
    const spec: RequestSpec = { source: SOURCE, url: f.url, throttle: RAAD_THROTTLE, headers: { accept: "application/json" }, allowStatus: f.allowStatus ?? ALLOWED, ...(f.timeoutMs === undefined ? {} : { timeoutMs: f.timeoutMs }) };
    const res = yield* up.request(spec);
    const body = yield* up.read(res, spec);
    if (res.status >= 400) return yield* Effect.fail(yield* failure(spec, res.status, body, f.id));
    return f.shape(yield* parse<unknown>(body, f.url, SOURCE, res.status));
  },
  Effect.scoped,
);

export interface Route {
  key: string;
  ttlSeconds: number;
  staleSeconds: number;
  /** Per-attempt timeout; the catalogue (1.8 MB) needs more than the default. */
  timeoutMs?: number;
  /** Statuses this route handles itself, without a retry (default 400, 404, 410). */
  allowStatus?: readonly number[];
}

/** GET `url`, shaped (only the shaped value is stored), cached under `route.key`. An error answer is never stored. */
export const raadGet = Effect.fn("raad.get")(function* <T>(url: string, route: Route, shape: (raw: unknown) => T, id?: string): Effect.fn.Return<T, RaadError, Upstream | Cache> {
  const cache = yield* Cache;
  const { timeoutMs, allowStatus, ...cacheRoute } = route;
  const fetch = fetchOnce<T>({ url, shape, ...(id === undefined ? {} : { id }), ...(timeoutMs === undefined ? {} : { timeoutMs }), ...(allowStatus === undefined ? {} : { allowStatus }) });
  return yield* cache.cached({ source: SOURCE, ...cacheRoute }, fetch).pipe(Effect.mapError(explain));
});

/** One entity (document, motion, meeting) by id, shaped. 404 `entity_not_found` and 410 `entity_removed` are input errors. */
export const fetchEntity = Effect.fn("raad.fetchEntity")(function* <T>(id: string, shape: (raw: unknown) => T): Effect.fn.Return<T, RaadError, Upstream | Cache> {
  return yield* raadGet(`${API}/entities/${encodeURIComponent(id)}`, { key: `e:${id}`, ttlSeconds: TTL.entity, staleSeconds: STALE.entity }, shape, id);
});
