/**
 * Generic OData helpers: filter building, error messages, GET and server-driven paging. Every call is attributed to
 * the caller's source (stats, errors; callers cache under their own source). Server-specific behaviour (such as a row
 * cap the caller has a fallback for) is passed in by the caller through `refuse`.
 *
 * Servers differ in how they report errors: some send `{ error: { message } }` (v4) or `{ "odata.error": … }` (v3)
 * with 400/404, others send every error, syntax errors too, as an HTTP 500 with a plain-text body.
 */
import { UpstreamError } from "../errors.ts";
import { readText, request } from "../http-client.ts";
import { parseJson } from "./json.ts";

const QUOTE = /'/g;
const NOT_SUPPORTED = /not (allowed|supported|valid)/i;
/** Statuses whose OData error body we read ourselves (no blind retry). */
const ERROR_BODY_STATUS: readonly number[] = [400, 404, 405, 406, 500];
const HEADERS = { accept: "application/json" };

export type RawRow = Record<string, string | number | boolean | null | undefined>;

export interface ODataPage<T> {
  value: T[];
  "@odata.nextLink"?: string;
  "odata.nextLink"?: string;
  "@odata.count"?: number;
}

export interface ODataOptions {
  /** Source id: error attribution and http stats. */
  source: string;
  /** Per attempt; default the http client's. */
  timeoutMs?: number;
  /** Response size cap; default the http client's. */
  maxBytes?: number;
  /** Retries of an unexplained HTTP 500; default the http client's. */
  retries?: number;
  /**
   * A HTTP 500 the server means as final (a row cap the caller has a fallback for): the error to throw, without a
   * retry; undefined for any other 500. Gets the raw body (it can be longer than the message) and the message.
   */
  refuse?: (body: string, message: string) => Error | undefined;
}

/** OData string literal. */
export function lit(s: string): string {
  return `'${s.replace(QUOTE, "''")}'`;
}

/** Join the truthy filter clauses with ` and ` (empty strings, false, 0, null and undefined are dropped). */
export function and(...xs: (string | false | undefined | null | 0)[]): string {
  const parts: string[] = [];
  for (const x of xs) if (x) parts.push(x);
  return parts.join(" and ");
}

/** OR-ed clauses, parenthesised when more than one. */
export function or(xs: readonly string[]): string {
  return xs.length === 1 ? (xs[0] as string) : `(${xs.join(" or ")})`;
}

/** Query string from params (`?a=b&c=d`); undefined and empty values are left out. */
export function qs(p: Record<string, string | number | undefined>): string {
  const parts: string[] = [];
  for (const k in p) {
    const v = p[k];
    if (v === undefined || v === "") continue;
    parts.push(`${k}=${encodeURIComponent(String(v))}`);
  }
  return parts.length ? `?${parts.join("&")}` : "";
}

/** The server's message from an OData error body (v4 `error.message`, v3 `odata.error.message.value`), else the text. */
export function odataMessage(body: string): string {
  try {
    const j = JSON.parse(body) as { error?: { message?: unknown }; "odata.error"?: { message?: { value?: unknown } } };
    const m = j.error?.message ?? j["odata.error"]?.message?.value;
    if (typeof m === "string" && m) return m;
  } catch {
    // plain text (some servers send every error that way) or an HTML page
  }
  const t = body.trim();
  return t.startsWith("<") ? "(HTML error page)" : t.replace(/\s+/g, " ").slice(0, 400);
}

function shortUrl(url: string): string {
  let u = url;
  try {
    u = decodeURIComponent(url);
  } catch {
    // keep encoded
  }
  return u.length > 300 ? `${u.slice(0, 300)}…` : u;
}

function retryOptions(o: ODataOptions): { retries?: number } {
  return o.retries === undefined ? {} : { retries: o.retries };
}

/**
 * GET JSON. OData errors (400/404/…) come back with the server's message and the decoded URL, so a caller can fix
 * its filter. A 500 the caller's `refuse` recognises is thrown as its error (no retries); any other 500 is retried
 * unless the server says the query is not supported (some servers send bad syntax as a 500 too).
 */
export async function getJson<T>(url: string, o: ODataOptions): Promise<T> {
  const read = { source: o.source, ...(o.maxBytes === undefined ? {} : { maxBytes: o.maxBytes }) };
  const timing = o.timeoutMs === undefined ? {} : { timeoutMs: o.timeoutMs };
  const res = await request(url, { source: o.source, headers: HEADERS, ...timing, allowStatus: ERROR_BODY_STATUS });
  if (res.ok) return parseJson<T>(await readText(res, read), url, o.source, res.status);
  const body = await readText(res, read).catch(() => "");
  const msg = odataMessage(body);
  if (res.status === 500) {
    const refused = o.refuse?.(body, msg);
    if (refused) throw refused;
    if (!NOT_SUPPORTED.test(msg)) {
      const again = await request(url, { source: o.source, headers: HEADERS, ...timing, ...retryOptions(o) });
      return parseJson<T>(await readText(again, read), url, o.source, again.status);
    }
  }
  throw new UpstreamError(o.source, res.status, `${msg} (GET ${shortUrl(url)})`, url);
}

/** A page as followNextLinks reads it (`value` may be missing on an empty page). */
export interface PageLike<T> {
  value?: T[];
  "@odata.nextLink"?: string;
  "odata.nextLink"?: string;
  "@odata.count"?: number;
}

export interface Followed {
  /** The nextLink not followed (row or page cap hit), undefined when the last page was read. */
  next?: string;
  /** `@odata.count` of the first page that carried one. */
  count?: number;
}

/**
 * Server-driven paging: GET `next`, push its rows into `out`, follow `@odata.nextLink` (v4) or `odata.nextLink`
 * (v3) while `out` holds fewer than `max` rows and fewer than `maxPages` pages were read. Sequential: each page names
 * the next. `out` may already hold rows (a first page read elsewhere); they count towards `max`. Rows are not cut
 * to `max`: the last page is kept whole, the caller trims if it must.
 */
export async function followNextLinks<T>(
  next: string | undefined,
  get: (url: string) => Promise<PageLike<T>>,
  out: T[],
  max = Number.POSITIVE_INFINITY,
  maxPages = Number.POSITIVE_INFINITY,
): Promise<Followed> {
  let count: number | undefined;
  let url = next;
  for (let pages = 0; url && out.length < max && pages < maxPages; pages++) {
    const page = await get(url);
    count ??= page["@odata.count"];
    for (const r of page.value ?? []) out.push(r);
    url = page["@odata.nextLink"] ?? page["odata.nextLink"];
  }
  const res: Followed = {};
  if (url !== undefined) res.next = url;
  if (count !== undefined) res.count = count;
  return res;
}
