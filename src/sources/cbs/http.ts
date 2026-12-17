/**
 * CBS hosts and v4 paging. GET and OData errors are in src/core/http/odata.ts, the v3 row cap → ODataFeed fallback in
 * v3.ts; every CBS call passes `CBS` (source id, timeout, size cap, the row-cap refusal).
 *  - v4  https://datasets.cbs.nl/odata/v1/CBS/<id>: 100 000 observations per page, `@odata.nextLink`.
 *  - v3  https://opendata.cbs.nl | https://dataderden.cbs.nl: ODataApi answers HTTP 500 above 10 000 rows
 *        ("…less than 10000 records…"); the ODataFeed variant pages by 10 000 via `odata.nextLink`.
 */
import { Effect } from "effect";
import type { SourceUnavailable, UpstreamError } from "../../core/errors.ts";
import { followNextLinks, getJson, type ODataSpec, type PageLike } from "../../core/http/odata.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import type { RawRow } from "../../lib/odata.ts";
import { capAsUpstream } from "./v3.ts";

export const SOURCE_ID = "cbs";
export const V4 = "https://datasets.cbs.nl/odata/v1";
export const V3_CBS = "https://opendata.cbs.nl";
export const V3_DERDEN = "https://dataderden.cbs.nl";
/** v3 host per catalog family. */
export const V3_HOSTS: Readonly<Record<"CBS" | "derden", string>> = { CBS: V3_CBS, derden: V3_DERDEN };
/** v4 server max for $top and the page size. */
export const V4_PAGE = 100_000;

/** Per attempt: big pulls (50+ MB) and $count on 100 M-row tables take seconds to tens of seconds. */
export const CBS_TIMEOUT_MS = 120_000;
/** One v4 page (100 000 observations) of a wide table can pass 64 MB. */
export const CBS_MAX_BYTES = 256 * 1024 * 1024;

/**
 * Request options of every CBS call. A row-cap 500 without a fallback fails as a refusal (no retries); v3Fetch and
 * cbs_raw pass their own `refuse` to act on it.
 */
export const CBS: ODataSpec<UpstreamError> = {
  source: SOURCE_ID,
  timeoutMs: CBS_TIMEOUT_MS,
  maxBytes: CBS_MAX_BYTES,
  refuse: (body, message) => capAsUpstream(SOURCE_ID, body, message),
};

export type CbsError = UpstreamError | SourceUnavailable;

const ORDERBY = /[?&]\$orderby=/;

/** GET JSON from a CBS host with the CBS options. */
export function cbsJson<T>(url: string): Effect.Effect<T, CbsError, Upstream> {
  return getJson<T, UpstreamError>(url, CBS);
}

/** All rows of a v4 collection, following @odata.nextLink (pages depend on each other: sequential). */
export function v4All<T = RawRow>(url: string): Effect.Effect<T[], CbsError, Upstream> {
  return Effect.map(followNextLinks<T, UpstreamError>(url, { ...CBS, max: Number.POSITIVE_INFINITY }), (f) => f.rows);
}

/**
 * v4 result larger than one page: $count with the first page, then the other pages in parallel via $skip (4 at a
 * time). $skip pages are only disjoint under a stable order, so they are sorted on the observation key `Id`
 * (supported on Observations, verified 2026-12) unless the query already orders (ranking with $top).
 */
export function v4Parallel(url: string): Effect.Effect<RawRow[], CbsError, Upstream> {
  return Effect.gen(function* () {
    const ordered = ORDERBY.test(url) ? url : `${url}&$orderby=Id`;
    const first = yield* cbsJson<PageLike<RawRow>>(`${ordered}&$count=true`);
    const firstRows = first.value ?? [];
    const total = first["@odata.count"] ?? 0;
    const page = firstRows.length;
    if (!first["@odata.nextLink"] || !page || total <= page) return firstRows;
    const skips: number[] = [];
    for (let k = page; k < total; k += page) skips.push(k);
    const rest = yield* Effect.forEach(skips, (k) => cbsJson<PageLike<RawRow>>(`${ordered}&$skip=${k}&$top=${page}`), { concurrency: 4 });
    const out: RawRow[] = [];
    for (const r of firstRows) out.push(r);
    for (const p of rest) for (const r of p.value ?? []) out.push(r);
    return out;
  });
}
