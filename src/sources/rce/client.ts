/**
 * Rijksdienst voor het Cultureel Erfgoed, dataset "Cultuurhistorische Objecten": the rijksmonumentenregister as linked
 * data, updated daily, keyless SPARQL (probed 2026-12-22). CC BY 4.0: every answer names the RCE.
 *
 * Quirks. The default graph is a union that keeps duplicates, so a monument shows up once per graph: every query is
 * DISTINCT. Only queries built by queries.ts run here; nothing takes SPARQL from the caller.
 */
import { Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { inputError, UpstreamError, type SourceUnavailable, type ToolInputError } from "../../core/errors.ts";
import { parse } from "../../core/http/odata.ts";
import { Upstream } from "../../core/http/upstream.ts";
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
/** The heaviest filters take seconds, an unlucky one more: one retry, not the default three, both within a tool's 60 s. */
export const TIMEOUT_MS = 20_000;
const RETRIES = 1;

export type RceError = ToolInputError | UpstreamError | SourceUnavailable;
export type RceServices = Upstream | Cache;
/** One result row: variable name to value; an unbound variable is absent. */
export type Row = Partial<Record<string, string>>;

export function pageUrl(nummer: string): string {
  return `https://monumentenregister.cultureelerfgoed.nl/monumenten/${nummer}`;
}

export function complexPageUrl(nummer: string): string {
  return `https://monumentenregister.cultureelerfgoed.nl/complexen/${nummer}`;
}

interface Bindings {
  results?: { bindings?: Record<string, { value: string }>[] };
  /** Virtuoso's error, sent instead of a result. */
  message?: string;
}

function toRows(body: Bindings): Effect.Effect<Row[], UpstreamError> {
  const bindings = body.results?.bindings;
  if (!bindings) return Effect.fail(new UpstreamError({ source: SOURCE, status: 200, reason: "status", message: "the register answered without a result table" }));
  return Effect.succeed(bindings.map((b) => Object.fromEntries(Object.entries(b).map(([k, v]) => [k, v.value]))));
}

const LAST_LIMIT = /LIMIT (\d+)$/;
const NARROW = "Add a filter (gemeente, woonplaats, functie) or a smaller radius.";

/** As many rows as the query's LIMIT: there may be more, and facts cut off silently would read as absent. */
function wholeAnswer(rows: Row[], query: string, narrow: string): Effect.Effect<Row[], ToolInputError> {
  const limit = Number(LAST_LIMIT.exec(query)?.[1] ?? Infinity);
  if (rows.length < limit) return Effect.succeed(rows);
  return Effect.fail(inputError(`the register answer reached the query limit of ${limit} rows and would be incomplete`, narrow));
}

function isJson(body: string): boolean {
  try {
    JSON.parse(body);
    return true;
  } catch {
    return false;
  }
}

function cannotRun(): ToolInputError {
  return inputError("the register could not run this query", "Use fewer words or filters.");
}

/**
 * The body of a 400 is Virtuoso's compile error, not a result: a query this input makes it cannot run. It comes as
 * JSON with only a `message`, or as plain text.
 */
function bindings(body: string, url: string): Effect.Effect<Bindings, ToolInputError | UpstreamError> {
  if (!isJson(body)) return Effect.fail(cannotRun());
  return parse<Bindings>(body, url, SOURCE, 200).pipe(
    Effect.filterOrFail((b) => b.results !== undefined || !b.message?.startsWith("Virtuoso"), cannotRun),
  );
}

export interface SelectOptions {
  ttlSeconds?: number;
  /** The register must have rows: an empty answer is an error. */
  required?: boolean;
  /** What to do when the answer does not fit the query's LIMIT. */
  narrow?: string;
  /** What must hold of the rows: an answer that fails it is an error and never stored. */
  check?: (rows: readonly Row[]) => Effect.Effect<unknown, UpstreamError>;
}

/**
 * One SELECT, its rows cached. An answer cut at the LIMIT, or an empty list where the register must have rows
 * (`required`), is an error and never stored. A 2xx body that is no JSON (a maintenance page) is an outage.
 */
export const select = Effect.fn("rce.select")(function* (query: string, o: SelectOptions = {}): Effect.fn.Return<Row[], RceError, RceServices> {
  const cache = yield* Cache;
  const up = yield* Upstream;
  const url = `${ENDPOINT}?query=${encodeURIComponent(query)}`;
  const request = up.text({
    source: SOURCE,
    url,
    throttle: THROTTLE,
    timeoutMs: TIMEOUT_MS,
    retries: RETRIES,
    headers: { accept: "application/sparql-results+json" },
    allowStatus: [400],
    acceptBody: isJson,
    acceptBodyMessage: "the register answered something that is not data; try again in a few minutes",
  });
  const fetch = request.pipe(
    Effect.flatMap((body) => bindings(body, url)),
    Effect.flatMap(toRows),
    Effect.flatMap((rows) => wholeAnswer(rows, query, o.narrow ?? NARROW)),
    Effect.filterOrFail(
      (rows) => !o.required || rows.length > 0,
      () => new UpstreamError({ source: SOURCE, status: 200, reason: "status", message: "the register returned an empty list; try again later" }),
    ),
    Effect.tap((rows) => o.check?.(rows) ?? Effect.void),
  );
  return yield* cache.cached({ source: SOURCE, key: cacheKey("q", url), ttlSeconds: o.ttlSeconds ?? DAY_S }, fetch);
});

/** A count query always answers a total: without one the answer is broken, not zero. */
export function totalOf(rows: readonly Row[], column: "a" | "n"): Effect.Effect<number, UpstreamError> {
  const value = rows.find((r) => r.k === "totaal")?.[column];
  if (value === undefined) return Effect.fail(new UpstreamError({ source: SOURCE, status: 200, reason: "status", message: "the register answered no total; try again later" }));
  return Effect.succeed(Number(value));
}

/**
 * A group in two rows means the register grouped wrongly. Its figure would be too low, and adding the rows is no way
 * out: the same monument could be in both.
 */
export function eachOnce(rows: readonly Row[], nameOf: (r: Row) => string): Effect.Effect<void, UpstreamError> {
  const seen = new Set<string>();
  for (const r of rows) {
    const naam = nameOf(r);
    const group = `${r.k}|${naam}`;
    if (seen.has(group)) return Effect.fail(new UpstreamError({ source: SOURCE, status: 200, reason: "status", message: `the register answered "${naam}" twice; try other filters` }));
    seen.add(group);
  }
  return Effect.void;
}
