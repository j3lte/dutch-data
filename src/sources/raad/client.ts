/**
 * Requests to OpenBesluitvorming's JSON API. Errors are JSON `{code, error, hint}`: we branch on `code` (the Dutch
 * text may change). 400/404/410 come back as ToolInputErrors and are never cached (the fetch runs inside
 * `Cache.cached`, like tenderned): a 410 after a cached 200 must not be answered from the cache once the TTL has passed.
 * A search the API gives up on (503 `search_busy`, 504 `search_timeout`, and 502 for a transcript search over every
 * council) is let through on the search route only, so `Upstream` does not retry it: a retry costs rate-limit units
 * and times out again. It does not count for the cutoff, a stored answer may stand in for it, and without one it is a
 * ToolInputError that says how to search instead. A 503/504 there without one of those codes is an ordinary source
 * failure: counted, not retried. 429 and every other 5xx stay with `Upstream` (retry, Retry-After, stale fallback).
 */
import { Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { inputError, ToolInputError, UpstreamError, type SourceUnavailable } from "../../core/errors.ts";
import { holding, type Need } from "../../core/http/count.ts";
import { parse } from "../../core/http/odata.ts";
import type { ThrottleSpec } from "../../core/http/throttle.ts";
import { Upstream, type RequestSpec } from "../../core/http/upstream.ts";
import { API, SOURCE } from "./notes.ts";

/**
 * One shared bucket (60 units a minute upstream; a search of up to 24 rows is 1 unit). overheid_get reuses it for the
 * same host. A short burst (4 a second), so the two or three requests of one search don't wait for each other; the
 * window keeps the minute budget, with room to spare. Both count requests, not units: a quoted phrase (up to 6 units)
 * or a long page can still run into a 429, which `Upstream` waits out by its Retry-After.
 */
export const RAAD_THROTTLE: ThrottleSpec = { key: SOURCE, perSecond: 4, window: { max: 50, ms: 60_000 } };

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

interface GivenUp {
  message: string;
  hint: string;
}

/** 502 without a body: what the API's gateway answers to a transcript search over every council (or when it is down). */
const TRANSCRIPTS_FAILED: GivenUp = {
  message: "the search in the transcripts of every council failed, as it does for all but short, recent periods",
  hint: "Name one council in organisatie, or a shorter recent period with van/tot (a few weeks). If that fails too, the source is down: try later.",
};

/** Searches the API gave up on, by `code`. */
const GIVEN_UP: ReadonlyMap<string, GivenUp> = new Map([
  ["search_busy", { message: "phrase searches are busy right now", hint: "Search the same words without quotes (an ordinary search), or retry in a minute." }],
  ["search_timeout", { message: "the search took too long", hint: "Use fewer or rarer words and drop the quotes; narrow with van/tot." }],
]);
const GIVEN_UP_HINTS: ReadonlyMap<string, string> = new Map([TRANSCRIPTS_FAILED, ...GIVEN_UP.values()].map((g) => [g.message, g.hint]));

function givenUp(status: number, b: ApiBody): GivenUp | undefined {
  return status === 502 ? TRANSCRIPTS_FAILED : GIVEN_UP.get(b.code ?? "");
}

/** A search given up on is an UpstreamError inside the cache, so a stored answer can stand in; without one it is input to fix. */
function explain(e: RaadError): RaadError {
  const hint = e instanceof UpstreamError ? GIVEN_UP_HINTS.get(e.message) : undefined;
  return hint === undefined ? e : inputError(e.message, hint);
}

function unexpected(spec: RequestSpec, status: number, b: ApiBody): UpstreamError {
  return new UpstreamError({ source: SOURCE, status, message: b.error ?? b.code ?? "unexpected answer", url: spec.url, reason: "status" });
}

/** The failure for an error answer: a mapped code is input to fix; anything else is the upstream's. */
export const failure = Effect.fn("raad.failure")(function* (spec: RequestSpec, status: number, body: string, id: string | undefined): Effect.fn.Return<ToolInputError | UpstreamError, never, Upstream> {
  const b = apiBody(body);
  const mapper = b.code === undefined ? undefined : MAPPERS.get(b.code);
  if (mapper) return mapper(b, id);
  const stopped = givenUp(status, b);
  if (stopped) return new UpstreamError({ source: SOURCE, status, message: stopped.message, url: spec.url, reason: "status" });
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
  need?: Need<string, string>;
  shape: (raw: unknown) => T;
}

const fetchOnce = Effect.fn("raad.fetchOnce")(function* <T>(f: Fetched<T>): Effect.fn.Return<T, RaadError, Upstream> {
  const up = yield* Upstream;
  const spec: RequestSpec = { source: SOURCE, url: f.url, throttle: RAAD_THROTTLE, headers: { accept: "application/json" }, allowStatus: f.allowStatus ?? ALLOWED, ...(f.timeoutMs === undefined ? {} : { timeoutMs: f.timeoutMs }) };
  const { status, body } = yield* up.reply(spec);
  if (status >= 400) return yield* Effect.fail(yield* failure(spec, status, body, f.id));
  const raw = yield* parse<Record<string, unknown>>(body, f.url, SOURCE, status);
  return f.shape(f.need ? yield* holding(raw, f.need, f.url, SOURCE) : raw);
});

export interface Route {
  key: string;
  ttlSeconds: number;
  staleSeconds: number;
  /** Per-attempt timeout; the catalogue (1.8 MB) needs more than the default. */
  timeoutMs?: number;
  /** Statuses this route handles itself, without a retry (default 400, 404, 410). */
  allowStatus?: readonly number[];
  /** The fields that an answer of this route must hold (a list, its total). */
  need?: Need<string, string>;
}

/** GET `url`, shaped (only the shaped value is stored), cached under `route.key`. An error answer is never stored. */
export const raadGet = Effect.fn("raad.get")(function* <T>(url: string, route: Route, shape: (raw: unknown) => T, id?: string): Effect.fn.Return<T, RaadError, Upstream | Cache> {
  const cache = yield* Cache;
  const { timeoutMs, allowStatus, need, ...cacheRoute } = route;
  const fetch = fetchOnce<T>({ url, shape, ...(id === undefined ? {} : { id }), ...(timeoutMs === undefined ? {} : { timeoutMs }), ...(allowStatus === undefined ? {} : { allowStatus }), ...(need === undefined ? {} : { need }) });
  return yield* cache.cached({ source: SOURCE, ...cacheRoute }, fetch).pipe(Effect.mapError(explain));
});

/** One entity (document, motion, meeting) by id, shaped. 404 `entity_not_found` and 410 `entity_removed` are input errors. */
export const fetchEntity = Effect.fn("raad.fetchEntity")(function* <T>(id: string, shape: (raw: unknown) => T): Effect.fn.Return<T, RaadError, Upstream | Cache> {
  return yield* raadGet(`${API}/entities/${encodeURIComponent(id)}`, { key: `e:${id}`, ttlSeconds: TTL.entity, staleSeconds: STALE.entity }, shape, id);
});
