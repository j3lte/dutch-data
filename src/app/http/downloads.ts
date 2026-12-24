/**
 * `GET /download/<code>`: the temporary links of `serve` with `PUBLIC_URL`. A tool offers one document
 * (`Downloads.offer`), and the route streams it from the source with the server's own API key.
 *
 * The route answers without a bearer token, so the code is the only thing it takes from the caller: 32 random bytes,
 * kept here only as their SHA-256, for 15 minutes and 5 downloads. A link stands for a GET without a body and nothing
 * else. It goes through the source's throttle, and through a breaker of its own. Nothing of the source (URL, headers, error text, the code itself) reaches a response, a header or a log line.
 *
 * A transfer takes one of 8 slots, at most 3 of them for one client, and lives in a child scope of the request's scope: the fetch and the slot are
 * released together, whether the body ended, the client left, the source failed or the time limit passed.
 */
import { randomBytes } from "node:crypto";
import { Cause, Clock, Effect, Exit, LogLevel, References, Scope, Stream } from "effect";
import type { Context } from "effect";
import { HttpServerError, HttpServerResponse } from "effect/http";
import type { HttpServerRequest } from "effect/http";
import { withDeadline } from "../../core/deadline.ts";
import { contentTypeFor, headerText, safeFilename, type Downloadable, type DownloadRequest, type Downloads } from "../../core/downloads.ts";
import { isTooLarge, SourceUnavailable, ToolTimeout, UpstreamError } from "../../core/errors.ts";
import type { Opened, RequestSpec, Upstream } from "../../core/http/upstream.ts";
import { isBun } from "../../runtime/index.ts";
import { digest, tokenBuckets, type Buckets } from "./guards.ts";

type Response = HttpServerResponse.HttpServerResponse;
type Request = HttpServerRequest.HttpServerRequest;

export const DOWNLOAD = {
  ttlMs: 900_000,
  perCode: 5,
  maxBytes: 64 * 1024 * 1024,
  simultaneous: 8,
  perClientAtOnce: 3,
  perClientPerMinute: 20,
  maxCodes: 1000,
  openSeconds: 60,
  transferMs: 300_000,
} as const;

const PREFIX = "/download/";

export function isDownloadPath(path: string): boolean {
  return path.startsWith(PREFIX);
}

// any case and behind any prefix: a proxy that does not strip its own must not get a code into the log
const DOWNLOAD_PATH = /(\/download\/)[^\s"'`?#]*/gi;
const CODE_RUN = /[A-Za-z0-9_-]{43,}/g;

/** `text` (a path, an error text) without anything that could be a download code. */
export function redactCodes(text: string): string {
  return text.replace(DOWNLOAD_PATH, "$1<code>").replace(CODE_RUN, "<code>");
}

export interface DownloadServer {
  /** Given to the tools: they can offer a link, never redeem a code. */
  downloads: Context.Service.Shape<typeof Downloads>;
  serve(req: Request, client: string): Effect.Effect<Response, never, Scope.Scope>;
}

interface Entry {
  downloadable: Downloadable;
  expiresAt: number;
  left: number;
}

/** State of one `downloadServer`. */
interface Store {
  base: string;
  upstream: Context.Service.Shape<typeof Upstream>;
  /** By the SHA-256 of the code; insertion order is expiry order. */
  codes: Map<string, Entry>;
  requests: Buckets;
  active: number;
  /** Transfers under way per client; a client with none is not in it. */
  atOnce: Map<string, number>;
}

/** One transfer that holds a slot, as its log line will tell it. */
interface Transfer {
  source: string;
  client: string;
  started: number;
  bytes: number;
  /** The first ending recorded; without one the request's scope closed under us: the client left, or a shutdown. */
  end?: { result: string; status?: number | undefined };
}

function hashOf(code: string): string {
  return digest(code).toString("base64");
}

/** The named fields only: whatever else the caller's object carries (a method, a body) is not kept. */
function copyRequest(r: DownloadRequest): DownloadRequest {
  return {
    source: r.source,
    url: r.url,
    throttle: { ...r.throttle, ...(r.throttle.window === undefined ? {} : { window: { ...r.throttle.window } }) },
    ...(r.headers === undefined ? {} : { headers: { ...r.headers } }),
    ...(r.secret === undefined ? {} : { secret: r.secret }),
    ...(r.timeoutMs === undefined ? {} : { timeoutMs: r.timeoutMs }),
    ...(r.retries === undefined ? {} : { retries: r.retries }),
    ...(r.intermediates === undefined ? {} : { intermediates: r.intermediates }),
    ...(r.allowRedirect === undefined ? {} : { allowRedirect: r.allowRedirect }),
    ...(r.breakerKey === undefined ? {} : { breakerKey: r.breakerKey }),
    ...(r.maxBytes === undefined ? {} : { maxBytes: r.maxBytes }),
  };
}

/** Make room: what expired goes, and past the limit the oldest. */
function sweep(codes: Map<string, Entry>, now: number): void {
  for (const [hash, entry] of codes) {
    if (entry.expiresAt > now && codes.size < DOWNLOAD.maxCodes) return;
    codes.delete(hash);
  }
}

const offer = Effect.fn("app.downloads.offer")(function* (store: Store, d: Downloadable) {
  const code = yield* Effect.sync(() => randomBytes(32).toString("base64url"));
  const now = yield* Clock.currentTimeMillis;
  const expiresAt = now + DOWNLOAD.ttlMs;
  sweep(store.codes, now);
  const downloadable = { request: copyRequest(d.request), filename: d.filename, licence: d.licence };
  store.codes.set(hashOf(code), { downloadable, expiresAt, left: DOWNLOAD.perCode });
  return { _tag: "link" as const, url: `${store.base}${PREFIX}${code}`, expiresAt, downloads: DOWNLOAD.perCode };
});

/** On every answer of the route. */
const BASE_HEADERS = {
  "x-content-type-options": "nosniff",
  "cache-control": "no-store",
  "x-robots-tag": "noindex",
  // a browser that shows one of our text answers asks for /favicon.ico with the live link as Referer
  "referrer-policy": "no-referrer",
};

function plain(status: number, message: string, headers: Record<string, string> = {}): Response {
  return HttpServerResponse.text(message, { status, headers: { ...BASE_HEADERS, ...headers }, contentType: "text/plain; charset=utf-8" });
}

function retryLater(status: number, message: string, seconds: number): Response {
  return plain(status, message, { "retry-after": String(seconds) });
}

function documentHeaders(d: Downloadable): { headers: Record<string, string>; contentType: string } {
  const filename = safeFilename(d.filename);
  return {
    headers: {
      ...BASE_HEADERS,
      "content-disposition": `attachment; filename="${filename}"`,
      "content-security-policy": "default-src 'none'; sandbox",
      "x-attribution": headerText(d.licence),
    },
    contentType: contentTypeFor(filename),
  };
}

const CODE = /^[A-Za-z0-9_-]{43}$/;

/** The live entry of the code in `path`; an expired one is dropped on the way. */
function lookup(codes: Map<string, Entry>, path: string, now: number): { hash: string; entry: Entry } | undefined {
  const code = path.slice(PREFIX.length);
  if (!CODE.test(code)) return undefined;
  const hash = hashOf(code);
  const entry = codes.get(hash);
  if (!entry) return undefined;
  if (now < entry.expiresAt) return { hash, entry };
  codes.delete(hash);
  return undefined;
}

/** The refusal when there is no room for one more transfer, the client's own share first. */
function full(store: Store, client: string): Response | undefined {
  if ((store.atOnce.get(client) ?? 0) >= DOWNLOAD.perClientAtOnce)
    return retryLater(429, "Too many downloads at once from your address. Try again in 30 seconds.", 30);
  if (store.active >= DOWNLOAD.simultaneous) return retryLater(503, "Too many downloads at once. Try again in 30 seconds.", 30);
  return undefined;
}

function take(store: Store, client: string): void {
  store.active++;
  store.atOnce.set(client, (store.atOnce.get(client) ?? 0) + 1);
}

function giveBack(store: Store, client: string): void {
  store.active--;
  const left = (store.atOnce.get(client) ?? 1) - 1;
  if (left > 0) store.atOnce.set(client, left);
  else store.atOnce.delete(client);
}

type Admission = { response: Response; transfer?: undefined } | { downloadable: Downloadable; transfer: Transfer };

/**
 * Everything decided before the source is asked. Synchronous, so the check and the taking of a slot and a use are one
 * step: of two requests for the last download one finds nothing.
 */
function admit(store: Store, method: string, path: string, client: string, now: number): Admission {
  if (method !== "GET" && method !== "HEAD") return { response: plain(405, "method not allowed", { allow: "GET, HEAD" }) };
  const found = lookup(store.codes, path, now);
  if (!found) return { response: plain(404, "This download link is not valid or has expired. Ask for a new one.") };
  // only a working code spends from the bucket: guessing must not lock a client out of its own link
  const wait = store.requests.take(client, 1, now);
  if (wait > 0) return { response: retryLater(429, "Too many download requests. Try again later.", wait) };
  const { hash, entry } = found;
  const { downloadable } = entry;
  if (method === "HEAD") return { response: headOf(downloadable) };
  const refusal = full(store, client);
  if (refusal) return { response: refusal };
  take(store, client);
  if (--entry.left === 0) store.codes.delete(hash);
  return { downloadable, transfer: { source: downloadable.request.source, client, started: now, bytes: 0 } };
}

/** The document's headers without a length, which only asking the source would tell. */
function headOf(d: Downloadable): Response {
  const { headers, contentType } = documentHeaders(d);
  // Bun announces `content-length: 0` for a bodiless answer unless the framing is named
  const framing: Record<string, string> = isBun() ? { "transfer-encoding": "chunked" } : {};
  return HttpServerResponse.empty({ status: 200, headers: { ...headers, ...framing, "content-type": contentType } });
}

function ended(t: Transfer, result: string, status?: number): void {
  t.end ??= { result, status };
}

/** The slot's finalizer: it runs once, so a transfer gives its slot back and is logged exactly once. */
const finish = Effect.fn("app.downloads.finish")(function* (store: Store, t: Transfer) {
  giveBack(store, t.client);
  const ms = Math.round((yield* Clock.currentTimeMillis) - t.started);
  yield* Effect.logInfo("download").pipe(
    Effect.annotateLogs({ source: t.source, bytes: t.bytes, ms, result: t.end?.result ?? "interrupted", status: t.end?.status }),
  );
});

/** The GET the link stands for, built from a copy of the named fields: nothing else on the object can change it. */
function specFor(r: DownloadRequest): RequestSpec {
  const own = copyRequest(r);
  return {
    ...own,
    method: "GET",
    // one download is one request to the source: whoever holds a link must not multiply it
    retries: own.retries ?? 0,
    // its own breaker: anyone with a link can make downloads fail, which must not take the source's tools down
    breakerKey: `${own.breakerKey ?? own.source}:download`,
    maxBytes: Math.min(own.maxBytes ?? DOWNLOAD.maxBytes, DOWNLOAD.maxBytes),
    // the key is only for the server that was asked (lazily: an invalid URL is `Upstream`'s to refuse)
    allowRedirect: own.allowRedirect ?? ((to) => to.origin === new URL(own.url).origin),
  };
}

const PAGES = new Set(["text/html", "application/xhtml+xml"]);

/** A source that answers with a page (a login, an error) did not send the document. */
function refusePage(spec: RequestSpec, opened: Opened): Effect.Effect<Opened, UpstreamError> {
  const type = opened.contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (!PAGES.has(type)) return Effect.succeed(opened);
  return Effect.fail(new UpstreamError({ source: spec.source, status: 0, message: "a page instead of the document", reason: "refused" }));
}

/** `Upstream` logs the URL it asks at debug level; a download's stays out of the log. */
const withoutDebug = Effect.fn("app.downloads.withoutDebug")(function* <A, E, R>(self: Effect.Effect<A, E, R>): Effect.fn.Return<A, E, R> {
  const level = yield* References.MinimumLogLevel;
  return yield* Effect.provideService(self, References.MinimumLogLevel, LogLevel.isLessThan(level, "Info") ? "Info" : level);
});

interface Failure {
  status: number;
  message: string;
  retryAfter?: number;
  result: string;
  upstreamStatus?: number | undefined;
}

const BUSY = "The source is busy or unavailable. Try again later.";
const LATE = "The source did not answer in time.";
const UNDELIVERED = "The source did not deliver the document.";

function upstreamFailure(e: UpstreamError): Failure {
  const seen = { result: e.reason, upstreamStatus: e.status || undefined };
  if (e.status === 429 || e.reason === "overloaded") return { status: 503, message: BUSY, retryAfter: 30, ...seen };
  if (e.reason === "timeout" || e.reason === "deadline") return { status: 504, message: LATE, ...seen };
  if (isTooLarge(e)) return { status: 502, message: "The document is larger than this server passes on.", ...seen };
  return { status: 502, message: UNDELIVERED, ...seen };
}

/** A fixed answer for each way the source can fail, never its own words. */
function failureOf(error: UpstreamError | SourceUnavailable | ToolTimeout, now: number): Failure {
  if (error instanceof UpstreamError) return upstreamFailure(error);
  if (error instanceof ToolTimeout) return { status: 504, message: LATE, result: "timeout" };
  return { status: 503, message: BUSY, retryAfter: Math.max(1, Math.ceil((error.until - now) / 1000)), result: "unavailable" };
}

/** Close the transfer and answer with the failure's fixed text. */
const refused = Effect.fn("app.downloads.refused")(function* (t: Transfer, scope: Scope.Closeable, error: UpstreamError | SourceUnavailable | ToolTimeout) {
  const f = failureOf(error, yield* Clock.currentTimeMillis);
  ended(t, f.result, f.upstreamStatus);
  yield* Effect.uninterruptible(Scope.close(scope, Exit.void));
  return f.retryAfter === undefined ? plain(f.status, f.message) : retryLater(f.status, f.message, f.retryAfter);
});

/**
 * The body as the platform gets it. Every failure, a defect too, becomes a failure with `undefined`: the connection is
 * cut (a broken document never looks complete), the platform has no URL to log, and Bun prints nothing (for an Error
 * it writes its source and stack to stderr). An interrupt is not a failure and passes.
 */
function relay(t: Transfer, body: Opened["body"]): Stream.Stream<Uint8Array, undefined> {
  return body.pipe(
    Stream.tap((chunk) => Effect.sync(() => void (t.bytes += chunk.byteLength))),
    Stream.catchCause((cause) => {
      if (Cause.hasInterruptsOnly(cause)) return Stream.failCause(cause as Cause.Cause<never>);
      const failure = Cause.squash(cause);
      if (failure instanceof UpstreamError) ended(t, failure.reason, failure.status || undefined);
      else ended(t, "error");
      return Stream.fail(undefined);
    }),
    Stream.onExit((exit) => Effect.sync(() => void (Exit.isSuccess(exit) && ended(t, "complete")))),
  );
}

/**
 * A body without a length ends for an HTTP/1.0 client when the connection closes, and Node closes a failed response
 * with a normal FIN: a cut document would look whole, so such a request is refused. Bun has the same gap: it answers
 * an HTTP/1.0 client without a length and ends the answer by closing, and when that client has paused and the process
 * stops, the close can be a normal FIN. `Bun.serve` does not tell the HTTP version, so the route cannot refuse it
 * there; docs/self-hosting.md therefore asks for HTTP/1.1 from the proxy.
 */
function isHttp10(req: Request): boolean {
  return (req.source as { httpVersion?: string }).httpVersion === "1.0";
}

/**
 * Cancels the fetch and frees the slot when the transfer takes too long, also for a client that stopped reading and
 * so never pulls again; the body fails on its next pull.
 */
const expire = Effect.fn("app.downloads.expire")(function* (t: Transfer, scope: Scope.Closeable) {
  yield* Effect.sleep(DOWNLOAD.transferMs);
  ended(t, "time limit");
  yield* Effect.uninterruptible(Scope.close(scope, Exit.void));
});

/** Ask the source and stream its answer; `scope` owns the fetch and the slot. */
const transfer = Effect.fn("app.downloads.transfer")(function* (store: Store, req: Request, d: Downloadable, t: Transfer, scope: Scope.Closeable) {
  const spec = specFor(d.request);
  const opened = yield* store.upstream.open(spec).pipe(
    Effect.flatMap((o) => refusePage(spec, o)),
    withDeadline("download", DOWNLOAD.openSeconds),
    withoutDebug,
    Scope.provide(scope),
    Effect.result,
  );
  if (opened._tag === "Failure") return yield* refused(t, scope, opened.failure);
  const { body, length } = opened.success;
  if (length === undefined && isHttp10(req)) {
    ended(t, "http/1.0");
    yield* Effect.uninterruptible(Scope.close(scope, Exit.void));
    return plain(505, "This download needs HTTP/1.1.");
  }
  yield* Effect.forkScoped(expire(t, scope));
  const { headers, contentType } = documentHeaders(d);
  return HttpServerResponse.stream(relay(t, body), { status: 200, headers, contentType, ...(length === undefined ? {} : { contentLength: length }) });
});

const respond = Effect.fn("app.downloads.respond")(function* (store: Store, req: Request, client: string) {
  const path = new URL(req.url, "http://localhost").pathname;
  const now = yield* Clock.currentTimeMillis;
  // the transfer's own scope, so it can be closed before the request's: at the time limit, or on a failure
  const scope = yield* Scope.fork(yield* Effect.scope);
  const admission = yield* Effect.acquireRelease(
    Effect.sync(() => admit(store, req.method, path, client, now)),
    (a) => (a.transfer ? finish(store, a.transfer) : Effect.void),
  ).pipe(Scope.provide(scope));
  if (!admission.transfer) return admission.response;
  const t = admission.transfer;
  return yield* transfer(store, req, admission.downloadable, t, scope).pipe(Effect.tapDefect(() => Effect.sync(() => ended(t, "error"))));
});

/** A bug: a fixed answer, and no more in the log than the kind of error (its text could name the source). */
const crashed = Effect.fn("app.downloads.crashed")(function* (cause: Cause.Cause<never>) {
  const defect = Cause.squash(cause);
  yield* Effect.logError("download failed").pipe(Effect.annotateLogs({ error: defect instanceof Error ? defect.name : typeof defect }));
  return plain(500, "internal error");
});

/** The client left: nothing can reach it, so the exchange just ends. */
function clientLeft(cause: Cause.Cause<unknown>): boolean {
  return cause.reasons.some((r) => Cause.isInterruptReason(r) && r.annotations.has(HttpServerError.ClientAbort.key));
}

/** How the route ends when `respond` did not answer: a shutdown still gets the route's headers. */
function fallback(cause: Cause.Cause<never>): Effect.Effect<Response> {
  if (!Cause.hasInterruptsOnly(cause)) return crashed(cause);
  return clientLeft(cause) ? Effect.failCause(cause) : Effect.succeed(plain(503, "The server is shutting down."));
}

export function downloadServer(base: string, upstream: Context.Service.Shape<typeof Upstream>): DownloadServer {
  const store: Store = { base, upstream, codes: new Map(), requests: tokenBuckets(DOWNLOAD.perClientPerMinute), active: 0, atOnce: new Map() };
  return {
    downloads: { offer: (d) => offer(store, d) },
    // interruptible inside the catch: a client that leaves before the source answered stops the exchange
    serve: (req, client) => respond(store, req, client).pipe(Effect.interruptible, Effect.catchCause(fallback)),
  };
}
