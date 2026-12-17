/**
 * The v3 row cap of the CBS OData platform (opendata.cbs.nl, dataderden.cbs.nl): ODataApi answers HTTP 500
 * "…less than 10000 records…" above 10 000 rows; the ODataFeed variant of the same URL pages by 10 000 via
 * `odata.nextLink`. Shared with politie (dataderden) through lib.ts.
 */
import { followNextLinks, getJson, type ODataOptions, type ODataPage, type RawRow } from "../../../lib/odata.ts";

/** v3 ODataApi row cap (HTTP 500 above). */
export const V3_CAP = 10_000;

const CAP_MESSAGE = /less than 10000 records/;

/** v3 ODataApi refused a result over 10 000 rows: retry on the ODataFeed. */
export class CapError extends Error {
  override name = "CapError";
}

/** The row-cap 500 as a CapError (`refuse` of getJson: thrown without a retry, the Feed answers it). */
export function capRefusal(body: string, message: string): Error | undefined {
  // the raw body: dataderden's plain-text cap message can be longer than the parsed message keeps
  return CAP_MESSAGE.test(body) ? new CapError(message) : undefined;
}

export interface V3Options extends ODataOptions {
  /** Go straight to the ODataFeed (needed for $skip and above the cap). */
  feed?: boolean;
  /** Stop following Feed pages once this many rows are in. */
  max?: number;
}

/** Follow v3 `odata.nextLink` pages after a first page. */
async function v3Rest<T>(first: ODataPage<T>, o: ODataOptions, max: number): Promise<T[]> {
  const out: T[] = [];
  for (const r of first.value) out.push(r);
  await followNextLinks(first["odata.nextLink"], (u) => getJson<ODataPage<T>>(u, o), out, max);
  return out;
}

/** Rows of a v3 ODataApi URL; above the row cap (or with `feed`) the ODataFeed pages of 10 000 instead. */
export async function v3Fetch<T = RawRow>(url: string, v: V3Options): Promise<T[]> {
  // the fallback below depends on the cap being recognised, whatever options the caller passes
  const o: ODataOptions = { ...v, refuse: capRefusal };
  const feedUrl = url.replace("/ODataApi/", "/ODataFeed/");
  const max = v.max ?? Number.POSITIVE_INFINITY;
  let first: ODataPage<T>;
  if (v.feed) first = await getJson<ODataPage<T>>(feedUrl, o);
  else {
    try {
      first = await getJson<ODataPage<T>>(url, o);
    } catch (e) {
      if (!(e instanceof CapError)) throw e;
      first = await getJson<ODataPage<T>>(feedUrl, o);
    }
  }
  return v3Rest(first, o, max);
}
