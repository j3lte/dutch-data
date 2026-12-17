/**
 * CBS hosts and v4 paging. GET and OData errors are in src/lib/odata.ts, the v3 row cap → ODataFeed fallback in
 * v3.ts; every CBS call passes `CBS` (source id, timeout, size cap, the row-cap refusal).
 *  - v4  https://datasets.cbs.nl/odata/v1/CBS/<id>: 100 000 observations per page, `@odata.nextLink`.
 *  - v3  https://opendata.cbs.nl | https://dataderden.cbs.nl: ODataApi answers HTTP 500 above 10 000 rows
 *        ("…less than 10000 records…"); the ODataFeed variant pages by 10 000 via `odata.nextLink`.
 */
import { pool } from "../../../lib/concurrency.ts";
import { followNextLinks, getJson, type ODataOptions, type ODataPage, type RawRow } from "../../../lib/odata.ts";
import { capRefusal } from "./v3.ts";

export const SOURCE_ID = "cbs";
export const V4 = "https://datasets.cbs.nl/odata/v1";
export const V3_CBS = "https://opendata.cbs.nl";
export const V3_DERDEN = "https://dataderden.cbs.nl";
/** v3 host per catalog family. */
export const V3_HOSTS: Readonly<Record<"CBS" | "derden", string>> = { CBS: V3_CBS, derden: V3_DERDEN };
/** v4 server max for $top and the page size. */
export const V4_PAGE = 100_000;

/**
 * Request options of every CBS call. Big pulls (50+ MB) and $count on 100 M-row tables take seconds to tens of
 * seconds; one v4 page (100 000 observations) of a wide table can pass 64 MB.
 */
export const CBS: ODataOptions = { source: SOURCE_ID, timeoutMs: 120_000, maxBytes: 256 * 1024 * 1024, refuse: capRefusal };

const ORDERBY = /[?&]\$orderby=/;

/** All rows of a v4 collection, following @odata.nextLink (pages depend on each other: sequential). */
export async function v4All<T = RawRow>(url: string): Promise<T[]> {
  const out: T[] = [];
  await followNextLinks(url, (u) => getJson<ODataPage<T>>(u, CBS), out);
  return out;
}

/**
 * v4 result larger than one page: $count with the first page, then the other pages in parallel via $skip (4 at a
 * time). $skip pages are only disjoint under a stable order, so they are sorted on the observation key `Id`
 * (supported on Observations, verified 2026-12) unless the query already orders (ranking with $top).
 */
export async function v4Parallel(url: string): Promise<RawRow[]> {
  const ordered = ORDERBY.test(url) ? url : `${url}&$orderby=Id`;
  const first = await getJson<ODataPage<RawRow>>(`${ordered}&$count=true`, CBS);
  const total = first["@odata.count"] ?? 0;
  const page = first.value.length;
  if (!first["@odata.nextLink"] || !page || total <= page) return first.value;
  const skips: number[] = [];
  for (let k = page; k < total; k += page) skips.push(k);
  const rest = await pool(skips, (k) => getJson<ODataPage<RawRow>>(`${ordered}&$skip=${k}&$top=${page}`, CBS), 4);
  const out: RawRow[] = [];
  for (const r of first.value) out.push(r);
  for (const p of rest) for (const r of p.value) out.push(r);
  return out;
}
