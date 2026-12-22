/**
 * Rijksdienst voor het Cultureel Erfgoed, dataset "Cultuurhistorische Objecten": the rijksmonumentenregister as linked
 * data, updated daily, keyless SPARQL (probed 2026-12-22). CC BY 4.0: every answer names the RCE.
 *
 * Quirks. The default graph is a union that keeps duplicates, so a monument shows up once per graph: every query is
 * DISTINCT. Only queries built by queries.ts run here; nothing takes SPARQL from the caller.
 */
import { Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { UpstreamError, type SourceUnavailable, type ToolInputError } from "../../core/errors.ts";
import { requestParsed } from "../../core/http/request-parsed.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { cacheKey } from "../../lib/cache-key.ts";
import type { PdokCaller } from "../shared/pdok.ts";

export const SOURCE = "rce";
export const ENDPOINT = "https://api.linkeddata.cultureelerfgoed.nl/datasets/rce/cho/services/cho/sparql";
export const ATTRIBUTION = "Rijksdienst voor het Cultureel Erfgoed (RCE), CC BY 4.0";
/** Said with every list and count, so a total is never read as all monuments. */
export const NATIONAL_NOTE = "Only rijksmonumenten (national): gemeentelijke and provinciale monuments are not in this register.";
export const PDOK_CALLER: PdokCaller = { source: SOURCE, breakerKey: "rce-pdok" };
export const THROTTLE = { key: SOURCE, perSecond: 4 } as const;
export const DAY_S = 86_400;
export const LIST_TTL_S = 30 * DAY_S;
/** The heaviest filters take seconds, an unlucky one tens: one retry, not the default three. */
const TIMEOUT_MS = 30_000;
const RETRIES = 1;

export type RceError = ToolInputError | UpstreamError | SourceUnavailable;
export type RceServices = Upstream | Cache;
/** One result row: variable name to value; an unbound variable is absent. */
export type Row = Partial<Record<string, string>>;

export function pageUrl(nummer: string): string {
  return `https://monumentenregister.cultureelerfgoed.nl/monumenten/${nummer}`;
}

interface Bindings {
  results?: { bindings?: Record<string, { value: string }>[] };
}

function toRows(body: Bindings): Effect.Effect<Row[], UpstreamError> {
  const bindings = body.results?.bindings;
  if (!bindings) return Effect.fail(new UpstreamError({ source: SOURCE, status: 200, reason: "status", message: "the register answered without a result table" }));
  return Effect.succeed(bindings.map((b) => Object.fromEntries(Object.entries(b).map(([k, v]) => [k, v.value]))));
}

const LAST_LIMIT = /LIMIT (\d+)$/;

/** As many rows as the query's LIMIT: there may be more, and facts cut off silently would read as absent. */
function wholeAnswer(rows: Row[], query: string): Effect.Effect<Row[], UpstreamError> {
  const limit = Number(LAST_LIMIT.exec(query)?.[1] ?? Infinity);
  if (rows.length < limit) return Effect.succeed(rows);
  const message = `the register answer reached the query limit of ${limit} rows and would be incomplete; narrow the filters or the radius`;
  return Effect.fail(new UpstreamError({ source: SOURCE, status: 200, reason: "status", message }));
}

/**
 * One SELECT, its rows cached. An answer cut at the LIMIT, or an empty list where the register must have rows
 * (`required`), is an error and never stored.
 */
export const select = Effect.fn("rce.select")(function* (query: string, ttlSeconds: number = DAY_S, required = false): Effect.fn.Return<Row[], RceError, RceServices> {
  const cache = yield* Cache;
  const url = `${ENDPOINT}?query=${encodeURIComponent(query)}`;
  const request = requestParsed<Bindings>({ source: SOURCE, url, throttle: THROTTLE, timeoutMs: TIMEOUT_MS, retries: RETRIES, headers: { accept: "application/sparql-results+json" } });
  const fetch = request.pipe(
    Effect.flatMap(toRows),
    Effect.flatMap((rows) => wholeAnswer(rows, query)),
    Effect.filterOrFail(
      (rows) => !required || rows.length > 0,
      () => new UpstreamError({ source: SOURCE, status: 200, reason: "status", message: "the register returned an empty list; try again later" }),
    ),
  );
  return yield* cache.cached({ source: SOURCE, key: cacheKey("q", url), ttlSeconds }, fetch);
});

/** A count query always answers a total: without one the answer is broken, not zero. */
export function totalOf(rows: readonly Row[], column: "a" | "n"): Effect.Effect<number, UpstreamError> {
  const value = rows.find((r) => r.k === "totaal")?.[column];
  if (value === undefined) return Effect.fail(new UpstreamError({ source: SOURCE, status: 200, reason: "status", message: "the register answered no total; try again later" }));
  return Effect.succeed(Number(value));
}
