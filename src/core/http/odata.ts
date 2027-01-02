/**
 * OData GET and server-driven paging on `Upstream` (the pure builders `lit/and/or/qs/odataMessage` are in
 * `src/lib/odata.ts`). Every call is attributed to the caller's source.
 *
 * Servers differ in how they report errors: some send `{ error: { message } }` (v4) or `{ "odata.error": … }` (v3)
 * with 400/404, others send every error, syntax errors too, as an HTTP 500 with a plain-text body. So these statuses
 * are read here (capped like any body) instead of failing blind inside Upstream.
 */
import { Effect } from "effect";
import type { SourceUnavailable } from "../errors.ts";
import { UpstreamError } from "../errors.ts";
import { odataMessage, type ODataPage } from "../../lib/odata.ts";
import { NO_ROWS, rowsIn } from "./count.ts";
import { INVALID_JSON, Upstream, type RequestSpec } from "./upstream.ts";

const NOT_SUPPORTED = /not (allowed|supported|valid)/i;
/** Statuses whose OData error body we read ourselves (no blind retry). */
const ERROR_BODY_STATUS: readonly number[] = [400, 404, 405, 406, 500];
const HEADERS = { accept: "application/json" };

/** What a caller may tune per call; everything else is Upstream's default. */
export interface ODataSpec<E = never> extends Pick<RequestSpec, "timeoutMs" | "maxBytes" | "retries" | "throttle" | "breakerKey"> {
  /** Source id: error attribution and http stats. */
  source: string;
  /** Request headers, instead of `accept: application/json` (a server that wants another media type). */
  headers?: Record<string, string>;
  /**
   * A HTTP 500 the server means as final (a row cap the caller has a fallback for): the error to fail with, without a
   * retry; undefined for any other 500. Gets the raw body (it can be longer than the message) and the message.
   */
  refuse?: (body: string, message: string) => E | undefined;
  /**
   * A HTTP 400 the caller maps to its own error (a bad query is the client's, not an outage): the error to fail with,
   * without a retry and without counting for the cutoff; undefined keeps the `UpstreamError`. Gets the raw body and the
   * message, like `refuse`. `followNextLinks` applies it to every page, so a 400 on page N fails the whole call with
   * no partial rows.
   */
  badRequest?: (body: string, message: string) => E | undefined;
}

type Errors = UpstreamError | SourceUnavailable;

/** How the message of an answer without any data starts. */
const NO_DATA = "no data in the answer from";
/** How the message of an error in a body with status 200 starts. */
const ERROR_IN_ANSWER = "error in the answer from";

export interface Followed<T> {
  rows: T[];
  /** The nextLink not followed (row or page cap hit), undefined when the last page was read. */
  next?: string;
  /** `@odata.count` of the first page that carried one. */
  count?: number;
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

/** The per-call knobs as a RequestSpec fragment (no undefined values: exactOptionalPropertyTypes). */
function tuning(o: ODataSpec<unknown>): Omit<RequestSpec, "url" | "source"> {
  const t: Omit<RequestSpec, "url" | "source"> = {};
  if (o.timeoutMs !== undefined) t.timeoutMs = o.timeoutMs;
  if (o.maxBytes !== undefined) t.maxBytes = o.maxBytes;
  if (o.retries !== undefined) t.retries = o.retries;
  if (o.throttle !== undefined) t.throttle = o.throttle;
  if (o.breakerKey !== undefined) t.breakerKey = o.breakerKey;
  return t;
}

/** JSON.parse, or a refusal naming the host when the body is not JSON (an HTML error page). */
export function parse<T>(body: string, url: string, source: string, status: number): Effect.Effect<T, UpstreamError> {
  try {
    return Effect.succeed(JSON.parse(body) as T);
  } catch {
    const message = `${INVALID_JSON} ${new URL(url).host}`;
    return Effect.fail(new UpstreamError({ source, status, message, url, reason: "refused" }));
  }
}

/** A reply with status 200 that is no answer: not JSON, an error, nothing at all, or a page without its rows. The next try may be fine. */
export function isMalformed(e: unknown): boolean {
  return e instanceof UpstreamError && e.reason === "refused" && [INVALID_JSON, NO_DATA, NO_ROWS, ERROR_IN_ANSWER].some((start) => e.message.startsWith(start));
}

/** The body of a 200, or a refusal when it holds an error: a server that fails while it answers can send one in place of rows or after them. */
function withoutError<T>(body: T, url: string, source: string): Effect.Effect<T, UpstreamError> {
  const { error, "odata.error": v3 } = Object(body) as { error?: unknown; "odata.error"?: unknown };
  const found = error ?? v3;
  if (found === undefined || found === null) return Effect.succeed(body);
  const said = typeof found === "string" ? found : odataMessage(JSON.stringify({ error, "odata.error": v3 }));
  const message = `${ERROR_IN_ANSWER} ${new URL(url).host}: ${said}`;
  return Effect.fail(new UpstreamError({ source, status: 200, message, url, reason: "refused" }));
}

const askJson = Effect.fn("core.askJson")(function* <T, E = never>(url: string, o: ODataSpec<E>): Effect.fn.Return<T, Errors | E, Upstream> {
  const up = yield* Upstream;
  const spec: RequestSpec = { source: o.source, url, headers: o.headers ?? HEADERS, ...tuning(o) };
  // `reply` gives the body of an error, and asks again for a 2xx body that breaks off, as `Upstream.json` does
  const got = yield* up.reply({ ...spec, allowStatus: ERROR_BODY_STATUS, laxErrors: true });
  if (got.status >= 200 && got.status < 300) return yield* parse<T>(got.body, url, o.source, got.status);
  const message = odataMessage(got.body);
  if (got.status === 400) {
    const mapped = o.badRequest?.(got.body, message);
    if (mapped !== undefined) return yield* Effect.fail(mapped);
  }
  if (got.status === 500) {
    const refused = o.refuse?.(got.body, message);
    if (refused !== undefined) return yield* Effect.fail(refused);
    // other 500s: retried by Upstream's own policy (this time without reading the body ourselves); the first 500 was
    // inconclusive for the cutoff, this exchange is the one it counts. A follow-up the deadline cuts counts nothing,
    // so the 500 is counted here: else an outage under tight deadlines would never open the cutoff. Tries that a
    // broken body took before the 500 are not given again.
    if (!NOT_SUPPORTED.test(message)) {
      const error = new UpstreamError({ source: o.source, status: got.status, message, url, reason: "status" });
      return yield* up.json<T>({ ...spec, retries: got.retriesLeft }).pipe(Effect.tapError((e) => (e instanceof UpstreamError && e.reason === "deadline" ? up.count(spec, error) : Effect.void)));
    }
  }
  const detail = `${message} (GET ${shortUrl(url)})`;
  return yield* Effect.fail(new UpstreamError({ source: o.source, status: got.status, message: detail, url, reason: "status" }));
});

/** The body of an answer that holds no error. */
function askAnswer<T, E>(url: string, o: ODataSpec<E>): Effect.Effect<T, Errors | E, Upstream> {
  return Effect.flatMap(askJson<T, E>(url, o), (body) => withoutError(body, url, o.source));
}

/** `null`, `{}`, or an object with nothing but the address of its description (v4 and v3). */
function isEmpty(body: unknown): boolean {
  return body === null || (typeof body === "object" && Object.keys(body).every((k) => k === "@odata.context" || k === "odata.metadata"));
}

/**
 * GET JSON. OData errors (400/404/…) come back with the server's message and the decoded URL, so a caller can fix
 * its filter. A 500 the caller's `refuse` recognises fails as its error (no retries); any other 500 is retried
 * unless the server says the query is not supported (some servers send bad syntax as a 500 too). An error in a body
 * with status 200 is a refusal, as a body that is not JSON is, and one that holds nothing (`null`, `{}`).
 */
export function getJson<T, E = never>(url: string, o: ODataSpec<E>): Effect.Effect<T, Errors | E, Upstream> {
  return Effect.flatMap(askAnswer<T, E>(url, o), (body) => {
    if (!isEmpty(body)) return Effect.succeed(body);
    return Effect.fail(new UpstreamError({ source: o.source, status: 200, message: `${NO_DATA} ${new URL(url).host}`, url, reason: "refused" }));
  });
}

/**
 * GET one page of a collection. A body without a `value` list is a refusal: taken for an empty page it would end an
 * answer early without a word. The servers send `"value":[]` for an empty page (tk, CBS v3 and v4, dataderden; asked
 * 2027-01-02).
 */
export function getPage<T, E = never>(url: string, o: ODataSpec<E>): Effect.Effect<ODataPage<T>, Errors | E, Upstream> {
  return Effect.flatMap(askAnswer<ODataPage<T> | null, E>(url, o), (page) => Effect.map(rowsIn(page?.value, url, o.source), (value) => ({ ...page, value })));
}

/**
 * Server-driven paging: GET `first`, collect its rows, follow `@odata.nextLink` (v4) or `odata.nextLink` (v3) while
 * fewer than `max` rows were collected and fewer than `maxPages` pages were read. Sequential: each page names the
 * next. `seed` rows (a first page read elsewhere) lead the result and count towards `max`. Rows are not cut to `max`:
 * the last page is kept whole, the caller trims if it must.
 */
export const followNextLinks = Effect.fn("core.followNextLinks")(function* <T, E = never>(
  first: string | undefined,
  o: ODataSpec<E> & { max: number; maxPages?: number; seed?: readonly T[] },
): Effect.fn.Return<Followed<T>, Errors | E, Upstream> {
  const rows: T[] = o.seed ? [...o.seed] : [];
  const maxPages = o.maxPages ?? Number.POSITIVE_INFINITY;
  let count: number | undefined;
  let url = first;
  for (let pages = 0; url !== undefined && rows.length < o.max && pages < maxPages; pages++) {
    const page: ODataPage<T> = yield* getPage<T, E>(url, o);
    count ??= page["@odata.count"];
    for (const r of page.value) rows.push(r);
    url = page["@odata.nextLink"] ?? page["odata.nextLink"];
  }
  const res: Followed<T> = { rows };
  if (url !== undefined) res.next = url;
  if (count !== undefined) res.count = count;
  return res;
});
