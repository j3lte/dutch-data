/**
 * RDW open data (Socrata SODA 2, opendata.rdw.nl): one GET per query, SoQL in the query string. Every value is a
 * string and null fields are left out of a row. No joins and no subqueries: callers join in memory. An optional app
 * token raises the limit; it goes in a header, never in the URL, and is never logged.
 */
import { Effect } from "effect";
import { AppConfig, type Config } from "../../core/config.ts";
import { UpstreamError, type SourceUnavailable } from "../../core/errors.ts";
import { Upstream } from "../../core/http/upstream.ts";
import { keyRefused, keyUsable, withOptionalKey } from "../../core/keys.ts";
import { DATASETS, type DatasetKey } from "./datasets.ts";
import { toNum } from "./fields.ts";
import { RDW_APP_TOKEN } from "./keys.ts";

export const SOURCE = "rdw";
const HOST = "https://opendata.rdw.nl";
/** Socrata answers about 5 req/s per client without a token before it throttles. */
const PER_SECOND = 5;
export const DEFAULT_TIMEOUT_MS = 30_000;

export type Row = Record<string, unknown>;

/** SoQL clauses; each value is a ready SoQL expression (literals through `sqlString`). */
export interface SoqlParams {
  select?: string;
  where?: string;
  group?: string;
  order?: string;
  limit?: number;
  offset?: number;
}

export interface SoqlOptions {
  /** The column with `count(*)`: every row must hold a number there. */
  counted?: string;
  /** Cache the answer under this key (per source) for `ttlSeconds`. */
  cache?: { key: string; ttlSeconds: number; staleSeconds?: number };
  /** Per attempt; the default fits a lookup by plate, a grouped count over millions of rows needs more. */
  timeoutMs?: number;
  retries?: number;
}

/** `$select`, `$where`, `$group`, `$order`, `$limit`, `$offset`, in that fixed order (stable cache keys and tests). */
export function soqlUrl(dataset: DatasetKey, p: SoqlParams): string {
  const q = new URLSearchParams();
  if (p.select !== undefined) q.set("$select", p.select);
  if (p.where !== undefined) q.set("$where", p.where);
  if (p.group !== undefined) q.set("$group", p.group);
  if (p.order !== undefined) q.set("$order", p.order);
  if (p.limit !== undefined) q.set("$limit", String(p.limit));
  if (p.offset !== undefined) q.set("$offset", String(p.offset));
  const qs = q.toString();
  return `${HOST}/resource/${DATASETS[dataset].id}.json${qs ? `?${qs}` : ""}`;
}

function isRows(v: unknown, counted: string | undefined): v is Row[] {
  return Array.isArray(v) && (counted === undefined || v.every((r: Row) => toNum(r[counted]) !== null));
}

const WITHOUT_TOKEN = "The rdw tools also work without a token.";

/**
 * Socrata answers a bad app token with 403 "Invalid app_token specified". Only with a token (ours or a proxy's) is that
 * about the key; no retry without it, so that the user learns it is wrong.
 */
function tokenRefused(config: Config, e: UpstreamError): boolean {
  return e.status === 403 && keyUsable(config, RDW_APP_TOKEN.name) && e.message.includes("app_token");
}

/** Rows of one SoQL query. A 200 that is not an array (an error object), or lacks a count, is refused, not cached. */
export const soql = Effect.fn("rdw.soql")(function* (dataset: DatasetKey, params: SoqlParams, opts: SoqlOptions = {}): Effect.fn.Return<Row[], UpstreamError | SourceUnavailable, Upstream | AppConfig> {
  const up = yield* Upstream;
  const url = soqlUrl(dataset, params);
  const spec = yield* withOptionalKey({
    source: SOURCE,
    url,
    throttle: { key: SOURCE, perSecond: PER_SECOND },
    timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    ...(opts.retries === undefined ? {} : { retries: opts.retries }),
    ...(opts.cache ? { cache: { ...opts.cache, valid: (v: unknown) => isRows(v, opts.counted) } } : {}),
  }, RDW_APP_TOKEN);
  const config = yield* AppConfig;
  const rows = yield* up.json<unknown>(spec).pipe(
    Effect.catchTag("UpstreamError", (e) => Effect.fail(tokenRefused(config, e) ? keyRefused(config, RDW_APP_TOKEN, spec, e.status, WITHOUT_TOKEN) : e)),
  );
  if (!isRows(rows, opts.counted)) {
    return yield* new UpstreamError({ source: SOURCE, status: 200, message: `unexpected answer: expected a list of rows${opts.counted === undefined ? "" : " with their counts"}`, url, reason: "refused" });
  }
  return rows;
});
