/**
 * TenderNed's keyless JSON API (`/papi/tenderned-rs-tns/v2`), the one www.tenderned.nl's own pages use. GET only, one
 * cached route per URL. Status handling (probed 2026-12-21): an unknown publication is 404; an unknown filter code is
 * 422 with a JSON `message`; a malformed CPV is 400 with a `message`; an unknown but well-formed buyer id is 400 with
 * an empty body. Those three come back as ToolInputErrors and are never cached; 5xx is retried and can fall back to a
 * stored answer. The API ignores unknown parameters (filters are validated in filters.ts) and sends
 * `Cache-Control: no-cache`, so there is nothing to revalidate against: TTLs here are ours.
 *
 * Privacy: list and detail descriptions can hold e-mail addresses and phone numbers, and a notice names contact
 * persons. Those routes are stored for at most PERSON_S, and a notice only after it was reduced to what the tool shows.
 */
import { Clock, Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { ToolInputError, UpstreamError, inputError, type SourceUnavailable } from "../../core/errors.ts";
import { holding, holds, type Need } from "../../core/http/count.ts";
import { requestParsed } from "../../core/http/request-parsed.ts";
import type { Upstream, RequestSpec } from "../../core/http/upstream.ts";
import { dayAt } from "../../lib/dates.ts";
import { queryString, type Entries } from "./filters.ts";

export const SOURCE = "tenderned";
export const ORIGIN = "https://www.tenderned.nl";
export const BASE = `${ORIGIN}/papi/tenderned-rs-tns/v2`;
export const DAY_S = 86_400;
/** The longest a stored answer that can hold data about people is kept or served. */
export const PERSON_S = 3_600;
/** Up to 5 requests per second per source: polite for a keyless site API with no documented limit (the count groups run four at a time). */
const THROTTLE = { key: SOURCE, perSecond: 5 } as const;

export type TnError = UpstreamError | SourceUnavailable | ToolInputError;

export interface GetOptions {
  ttlSeconds: number;
  /** Fallback limit; default by TTL class. */
  staleSeconds?: number;
  /** Store `shape(body)` instead of the body, under keys that start with `prefix`. */
  stored?: { prefix: string; shape: (body: unknown) => unknown };
  /** The fields that an answer of this route must hold (a list with its total). */
  need?: Need<string, string>;
  /** The input error for a 404 (an unknown id). Default: an UpstreamError. */
  notFound?: () => ToolInputError;
  /** The input error for a 400 or 422, given the upstream message (empty body → undefined). */
  badRequest?: (message: string | undefined) => ToolInputError;
}

/** One page of a list route. */
export interface Page<T> {
  content: T[];
  totalElements: number;
}

/** TenderNed sends both for an empty list too (`"content":[]`, `"totalElements":0`). */
export const PAGE_NEEDS = { rows: "content", count: "totalElements" } as const;

/** `{ "message": "…" }` of an error body, or undefined (empty or not JSON). */
export function upstreamMessage(body: string): string | undefined {
  try {
    const m = (JSON.parse(body) as { message?: unknown }).message;
    return typeof m === "string" && m !== "" ? m.slice(0, 300) : undefined;
  } catch {
    return undefined;
  }
}

function refused(message: string | undefined): ToolInputError {
  return inputError(message ?? "TenderNed refused the query", "Check the filter values (codes from the tool description); tenderned_buyers finds an opdrachtgever id.");
}

export function absolute(href: string | null | undefined): string | null {
  if (!href) return null;
  return href.startsWith("/") ? `${ORIGIN}${href}` : href;
}

/** Today in Amsterdam from Effect's clock (tests move it). */
export const tnToday = Effect.fn("tenderned.today")(function* () {
  return dayAt(yield* Clock.currentTimeMillis);
});

function refusal(url: string, o: GetOptions, status: number, body: string): ToolInputError | UpstreamError | undefined {
  if (status === 404) return o.notFound?.() ?? new UpstreamError({ source: SOURCE, status: 404, message: "not found", url, reason: "status" });
  if (status === 400 || status === 422) return (o.badRequest ?? refused)(upstreamMessage(body));
  return undefined;
}

/** GET `path` (relative to the v2 base) with the query entries, cached by URL for `ttlSeconds`; T is what is stored. */
export const tnGet = Effect.fn("tenderned.get")(function* <T>(path: string, entries: Entries, o: GetOptions): Effect.fn.Return<T, TnError, Upstream | Cache> {
  const cache = yield* Cache;
  const qs = queryString(entries);
  const url = `${BASE}${path}${qs ? `?${qs}` : ""}`;
  const spec: RequestSpec = { source: SOURCE, url, throttle: THROTTLE, headers: { accept: "application/json" }, allowStatus: [400, 404, 422] };
  const { stored, staleSeconds, need } = o;
  const asked = requestParsed<Record<string, unknown>>(spec, (status, body) => refusal(url, o, status, body));
  const request = need ? Effect.flatMap(asked, (j) => holding(j, need, url, SOURCE)) : asked;
  const fetch = (stored ? request.pipe(Effect.map(stored.shape)) : request) as Effect.Effect<T, Effect.Error<typeof request>, Effect.Services<typeof request>>;
  const route = { source: SOURCE, key: stored ? `${stored.prefix}:${url}` : url, ttlSeconds: o.ttlSeconds, ...(staleSeconds === undefined ? {} : { staleSeconds }), ...(need ? { valid: (v: T) => holds(v as Record<string, unknown>, need) } : {}) };
  return yield* cache.cached(route, fetch);
});
