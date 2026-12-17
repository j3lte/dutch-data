/**
 * HTTP for the Politie open data: the CBS "derden" OData v3 API on dataderden.cbs.nl (catalog `Politie`;
 * data.politie.nl is only an Angular viewer of it) and api.politie.nl (live content). UA, timeout, retries and backoff
 * come from src/http-client.ts.
 *
 * dataderden quirks (verified 2026-12-15): ODataApi answers HTTP 500 "…less than 10000 records…" above 10 000 rows
 * (the ODataFeed variant pages by 10 000 via `odata.nextLink`), `$skip` only works on the Feed, `$orderby` and filters
 * on topics are silently ignored, and every error is an HTTP 500 with a plain-text body.
 */
import { cached } from "../../cache.ts";
import { UpstreamError } from "../../errors.ts";
import { readText, request, type RequestOptions } from "../../http-client.ts";
import { parseJson } from "../../lib/json.ts";
import { getJson, odataMessage, qs, type ODataOptions, type RawRow } from "../../lib/odata.ts";
import { capRefusal, V3_CAP, v3Fetch } from "../cbs/legacy/lib.ts";

export const SOURCE = "politie";
export const HOST = "https://dataderden.cbs.nl";
export const API = `${HOST}/ODataApi/OData`;
export const FEED = `${HOST}/ODataFeed/OData`;
export const CATALOG = `${HOST}/ODataCatalog/Tables`;
export const PAPI = "https://api.politie.nl";
/** ODataApi row cap (HTTP 500 above). */
export const CAP = V3_CAP;

export const MINUTE_S = 60;
export const HOUR_S = 3_600;
export const DAY_S = 86_400;
/** Code lists, DataProperties, TableInfos, catalog: tables are refreshed monthly (the 15th), quarterly for 47025. */
export const META_TTL = 12 * HOUR_S;
/** Query results: same rhythm, but recent months get revised; a few hours keeps a session's repeat calls free. */
export const DATA_TTL = 6 * HOUR_S;
/** api.politie.nl lists (gezocht, vermist, nieuws). */
export const LIVE_TTL = 10 * MINUTE_S;
/** One case, wijkagenten, politiebureaus: change rarely. */
export const SLOW_TTL = DAY_S;

/**
 * dataderden calls, attributed to `politie` (own cache file and stats). Filtered calls take 0.35–0.7 s, a Feed page
 * of 10 000 rows ≈ 1.5 s: 60 s leaves room for slow moments; an unexplained 500 is retried once.
 */
const DERDEN: ODataOptions = { source: SOURCE, timeoutMs: 60_000, retries: 1, refuse: capRefusal };
const HEADERS = { accept: "application/json" };

/** Portal link for citing a table. */
export function portal(table: string): string {
  return `https://data.politie.nl/#/Politie/nl/dataset/${table}/table`;
}

export type Params = Record<string, string | number | undefined>;

/** URL with a query string; undefined/empty values are left out. OData calls add `$format=json`. */
export function url(base: string, p: Params = {}, odata = true): string {
  return `${base}${qs(odata ? { ...p, $format: "json" } : p)}`;
}

export type { RawRow } from "../../lib/odata.ts";

/** GET JSON from dataderden (OData errors with the server's message; the row cap throws CapError). */
export function derdenJson<T>(u: string): Promise<T> {
  return getJson<T>(u, DERDEN);
}

export interface RowsOptions {
  /** Cache the rows for this many seconds (key = URL). */
  ttl?: number;
  /** Go straight to the ODataFeed. */
  feed?: boolean;
  /** Stop paging once this many rows are in (raw passthrough). */
  max?: number;
}

/** Every row of a query: ODataApi first (fast); if the result exceeds 10 000 rows, page the ODataFeed. */
export async function rows<T = RawRow>(table: string, entity: string, p: Params, o: RowsOptions = {}): Promise<T[]> {
  const apiUrl = url(`${API}/${table}/${entity}`, p);
  const opts = { ...DERDEN, ...(o.feed ? { feed: true } : {}), ...(o.max === undefined ? {} : { max: o.max }) };
  function fetchAll(): Promise<T[]> {
    return v3Fetch<T>(apiUrl, opts);
  }
  if (!o.ttl) return fetchAll();
  return cached(SOURCE, `rows:${o.feed ? "feed:" : ""}${o.max ?? ""}:${apiUrl}`, o.ttl, fetchAll);
}

/** One OData document (TableInfos, catalog), cached. */
export function derdenCached<T>(u: string, ttl: number): Promise<T> {
  return cached(SOURCE, `json:${u}`, ttl, () => derdenJson<T>(u));
}

/**
 * GET api.politie.nl. 204 No Content (nothing found, e.g. no urgent message) → null. `missingOk`: 400/404 → null too
 * (a case id of the other kind). Other 400s are the API's paging rules: maxnumberofitems ≤ 25, offset a multiple of it.
 */
export async function papi<T>(path: string, p: Params = {}, ttl = 0, missingOk = false): Promise<T | null> {
  const u = url(`${PAPI}/${path}`, p, false);
  async function get(): Promise<T | null> {
    const o: RequestOptions = { source: SOURCE, headers: HEADERS, timeoutMs: 30_000, allowStatus: [400, 404] };
    const res = await request(u, o);
    if (res.status === 204) {
      await res.body?.cancel();
      return null;
    }
    const body = await readText(res, o);
    if (res.status === 400 || res.status === 404) {
      if (missingOk) return null;
      throw new UpstreamError(SOURCE, res.status, `api.politie.nl refused ${path}: ${odataMessage(body)}`, u);
    }
    if (!body.trim()) return null;
    return parseJson<T>(body, u, SOURCE, res.status);
  }
  if (!ttl) return get();
  return cached(SOURCE, `papi:${u}`, ttl, get);
}
