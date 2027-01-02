/**
 * `GET /download/<code>`: the temporary links of `serve` with `PUBLIC_URL`. A tool offers one document
 * (`Downloads.offer`), and the route streams it from the source with the server's own API key; or a table that it
 * writes itself (`Downloads.offerFile`), which the route streams from a file without a name (files.ts). The code, the
 * limits and the route are the same for both; a file asks no source.
 *
 * The route answers without a bearer token, so the code is the only thing it takes from the caller: 32 random bytes,
 * kept here only as their SHA-256, for 15 minutes and 5 downloads. A link stands for a GET without a body and nothing
 * else. It goes through the source's throttle, and through a breaker of its own. Nothing of the source (URL, headers,
 * error text) and not the code itself reaches a response, a header or a log line.
 *
 * A transfer takes one of 8 slots, at most 3 of them for one client, and lives in a child scope of the request's scope:
 * the fetch and the slot are released together, whether the body ended, the client left, the source failed or the time
 * limit passed.
 */
import { randomBytes } from "node:crypto";
import { Cause, Clock, Effect, Exit, LogLevel, References, Scope, Stream } from "effect";
import type { Context } from "effect";
import { HttpServerError, HttpServerResponse } from "effect/http";
import type { HttpServerRequest } from "effect/http";
import { withDeadline } from "../../core/deadline.ts";
import {
  checkExports,
  checkRequest,
  contentTypeFor,
  copyRequest,
  headerText,
  safeFilename,
  type Downloadable,
  type DownloadFile,
  type DownloadRequest,
  type Downloads,
} from "../../core/downloads.ts";
import { isTooLarge, SourceUnavailable, ToolTimeout, UpstreamError } from "../../core/errors.ts";
import type { Opened, RequestSpec, Upstream } from "../../core/http/upstream.ts";
import { isBun } from "../../runtime/index.ts";
import type { FileLink, HeldFile, HeldFiles } from "./files.ts";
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

/**
 * What a failed body waits before the platform is told. Bun (seen with 1.4.4) can miss a body stream that fails within
 * about 1 ms of the last part it was given: it then neither ends the answer nor closes the connection, not even at its
 * `idleTimeout`, so the client of a cut download waits for ever. From 2 ms on it was never missed.
 */
const CUT_DELAY_MS = 50;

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
  serve(req: Request, path: string, client: string): Effect.Effect<Response, never, Scope.Scope>;
}

/** What a link stands for: a document of a source, or a file that is held here. */
type Item = { downloadable: Downloadable; file?: undefined } | (DownloadFile & { file: HeldFile; downloadable?: undefined });

interface Entry {
  item: Item;
  expiresAt: number;
  left: number;
  /** Ends the timer of a file's link. */
  cancel?: () => void;
}

/** State of one `downloadServer`. */
interface Store {
  base: string;
  upstream: Context.Service.Shape<typeof Upstream>;
  files: HeldFiles | undefined;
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
  /** Held until the transfer ends, for a link to a file. */
  file: HeldFile | undefined;
  started: number;
  bytes: number;
  /** The first ending recorded; without one the request's scope closed under us: the client left, or a shutdown. */
  end?: { result: string; status?: number | undefined };
}

function hashOf(code: string): string {
  return digest(code).toString("base64");
}

/** The one way an entry goes: a link to a file lets go of it. */
function drop(store: Store, hash: string): void {
  const entry = store.codes.get(hash);
  if (!entry) return;
  store.codes.delete(hash);
  entry.cancel?.();
  if (entry.item.file) store.files?.letGo(entry.item.file);
}

/** Make room: what expired goes, and past the limit the oldest. */
function sweep(store: Store, now: number): void {
  for (const [hash, entry] of store.codes) {
    if (entry.expiresAt > now && store.codes.size < DOWNLOAD.maxCodes) return;
    drop(store, hash);
  }
}

/** The links to files, the oldest first: these may go to make room, never a link to a document. */
function fileLinks(store: Store): FileLink[] {
  const links: FileLink[] = [];
  for (const [hash, { item }] of store.codes) {
    if (item.file) links.push({ file: item.file, drop: () => drop(store, hash) });
  }
  return links;
}

/** A new code for `item`. Synchronous: no other fiber sees the store between the sweep and the entry. */
function issue(store: Store, item: Item, now: number) {
  const code = randomBytes(32).toString("base64url");
  const hash = hashOf(code);
  const expiresAt = now + DOWNLOAD.ttlMs;
  sweep(store, now);
  const entry: Entry = { item, expiresAt, left: DOWNLOAD.perCode };
  store.codes.set(hash, entry);
  return { hash, entry, offer: { _tag: "link" as const, url: `${store.base}${PREFIX}${code}`, expiresAt, downloads: DOWNLOAD.perCode } };
}

const offer = Effect.fn("app.downloads.offer")(function* (store: Store, d: Downloadable) {
  yield* checkRequest(d.request);
  const downloadable = { request: copyRequest(d.request), filename: d.filename, licence: d.licence };
  return issue(store, { downloadable }, yield* Clock.currentTimeMillis).offer;
});

/**
 * What the timer of a link runs. Made here, outside `register`: a function made inside a generator can keep all that the
 * generator held, for as long as the timer waits.
 */
function dropper(store: Store, hash: string): () => void {
  return () => drop(store, hash);
}

/** The link of a finished file, with the timer that drops it when nobody asks. */
const register = Effect.fn("app.downloads.register")(function* (store: Store, files: HeldFiles, d: DownloadFile, file: HeldFile) {
  const now = yield* Clock.currentTimeMillis;
  const { hash, entry, offer } = issue(store, { source: d.source, filename: d.filename, licence: d.licence, file }, now);
  entry.cancel = yield* files.later(DOWNLOAD.ttlMs, dropper(store, hash));
  return { ...offer, bytes: file.bytes };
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

function documentHeaders(d: Pick<Downloadable, "filename" | "licence">): { headers: Record<string, string>; contentType: string } {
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
function lookup(store: Store, path: string, now: number): { hash: string; entry: Entry } | undefined {
  const code = path.slice(PREFIX.length);
  if (!CODE.test(code)) return undefined;
  const hash = hashOf(code);
  const entry = store.codes.get(hash);
  if (!entry) return undefined;
  if (now < entry.expiresAt) return { hash, entry };
  drop(store, hash);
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

type Admission = { response: Response; transfer?: undefined } | { item: Item; transfer: Transfer };

/**
 * Everything decided before the source is asked. Synchronous, so the check and the taking of a slot and a use are one
 * step: of two requests for the last download one finds nothing. A file is held in that same step, before the last
 * use drops its entry, which would close it.
 */
function admit(store: Store, method: string, path: string, client: string, now: number): Admission {
  if (method !== "GET" && method !== "HEAD") return { response: plain(405, "method not allowed", { allow: "GET, HEAD" }) };
  const found = lookup(store, path, now);
  if (!found) return { response: plain(404, "This download link is not valid or has expired. Ask for a new one.") };
  // only a working code spends from the bucket: guessing must not lock a client out of its own link
  const wait = store.requests.take(client, 1, now);
  if (wait > 0) return { response: retryLater(429, "Too many download requests. Try again later.", wait) };
  const { hash, entry } = found;
  const { item } = entry;
  if (method === "HEAD") return { response: headOf(item) };
  const refusal = full(store, client);
  if (refusal) return { response: refusal };
  // before the slot: a `hold` that throws must not keep one
  if (item.file) store.files?.hold(item.file);
  take(store, client);
  if (--entry.left === 0) drop(store, hash);
  const source = item.file ? item.source : item.downloadable.request.source;
  return { item, transfer: { source, client, file: item.file, started: now, bytes: 0 } };
}

/** The headers of a link: of a file with its length, of a document without, which only asking the source would tell. */
function headOf(item: Item): Response {
  const { headers, contentType } = documentHeaders(item.downloadable ?? item);
  if (item.file) return HttpServerResponse.empty({ status: 200, headers: { ...headers, "content-length": String(item.file.bytes), "content-type": contentType } });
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
  if (t.file) store.files?.letGo(t.file);
  const ms = Math.round((yield* Clock.currentTimeMillis) - t.started);
  yield* Effect.logInfo("download").pipe(
    Effect.annotateLogs({ source: t.source, kind: t.file ? "file" : undefined, bytes: t.bytes, ms, result: t.end?.result ?? "interrupted", status: t.end?.status }),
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
    // (no colon: that marks a host key, which the breaker drops first)
    breakerKey: `${own.breakerKey ?? own.source}-download`,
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
 * it writes its source and stack to stderr). The transfer's `scope` is closed at once, and the failure is passed on
 * `CUT_DELAY_MS` later. An interrupt is not a failure and passes.
 */
function relay(t: Transfer, scope: Scope.Closeable, body: Stream.Stream<Uint8Array, unknown>): Stream.Stream<Uint8Array, undefined> {
  const cut = Effect.uninterruptible(Scope.close(scope, Exit.void)).pipe(Effect.andThen(Effect.sleep(CUT_DELAY_MS)), Effect.andThen(Effect.fail(undefined)));
  return body.pipe(
    Stream.tap((chunk) => Effect.sync(() => void (t.bytes += chunk.byteLength))),
    Stream.catchCause((cause) => {
      if (Cause.hasInterruptsOnly(cause)) return Stream.failCause(cause as Cause.Cause<never>);
      const failure = Cause.squash(cause);
      if (failure instanceof UpstreamError) ended(t, failure.reason, failure.status || undefined);
      else ended(t, "error");
      return Stream.fromEffect(cut);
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
 * Node keeps the socket of a client that stopped reading open after its body failed; Bun closes it itself, and its
 * request has no socket. `destroy` sends no end of the body, so the client sees a cut.
 */
function disconnect(req: Request): void {
  (req.source as { socket?: { destroy(): void } }).socket?.destroy();
}

/**
 * Cancels the fetch and frees the slot when the transfer takes too long, also for a client that stopped reading and
 * so never pulls again; the body fails on its next pull, and the client's connection goes. The timer lives in the
 * request's scope, so a finished request takes it along: a kept-alive connection is not touched.
 */
const expire = Effect.fn("app.downloads.expire")(function* (req: Request, t: Transfer, scope: Scope.Closeable) {
  yield* Effect.sleep(DOWNLOAD.transferMs);
  ended(t, "time limit");
  // one step: closing the scope can end the request, which would interrupt this fiber before it disconnects
  yield* Effect.uninterruptible(Effect.andThen(Scope.close(scope, Exit.void), Effect.sync(() => disconnect(req))));
});

/**
 * Stream a held file: nothing is asked of a source. It is still open after the time limit while its link has
 * downloads left, so a late pull is refused here.
 */
const sendFile = Effect.fn("app.downloads.sendFile")(function* (files: HeldFiles, req: Request, item: Item & { file: HeldFile }, t: Transfer, scope: Scope.Closeable) {
  yield* Effect.forkScoped(expire(req, t, scope));
  const body = files.read(item.file).pipe(Stream.tap(() => (t.end ? Effect.fail(t.end.result) : Effect.void)));
  const { headers, contentType } = documentHeaders(item);
  return HttpServerResponse.stream(relay(t, scope, body), { status: 200, headers, contentType, contentLength: item.file.bytes });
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
  yield* Effect.forkScoped(expire(req, t, scope));
  const { headers, contentType } = documentHeaders(d);
  return HttpServerResponse.stream(relay(t, scope, body), { status: 200, headers, contentType, ...(length === undefined ? {} : { contentLength: length }) });
});

const respond = Effect.fn("app.downloads.respond")(function* (store: Store, req: Request, path: string, client: string) {
  const now = yield* Clock.currentTimeMillis;
  // the transfer's own scope, so it can be closed before the request's: at the time limit, or on a failure
  const scope = yield* Scope.fork(yield* Effect.scope);
  const admission = yield* Effect.acquireRelease(
    Effect.sync(() => admit(store, req.method, path, client, now)),
    (a) => (a.transfer ? finish(store, a.transfer) : Effect.void),
  ).pipe(Scope.provide(scope));
  if (!admission.transfer) return admission.response;
  const { item, transfer: t } = admission;
  // an entry with a file is only there with a place for files
  const body = item.file ? sendFile(store.files as HeldFiles, req, item, t, scope) : transfer(store, req, item.downloadable, t, scope);
  return yield* body.pipe(Effect.tapDefect(() => Effect.sync(() => ended(t, "error"))));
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

/**
 * Without `files` the server keeps no tables: `offerFile` then dies. `clientOf` names who asks for a file, from within
 * the tool call.
 */
export function downloadServer(base: string, upstream: Context.Service.Shape<typeof Upstream>, files?: HeldFiles, clientOf: Effect.Effect<string> = Effect.succeed("everybody")): DownloadServer {
  const store: Store = { base, upstream, files, codes: new Map(), requests: tokenBuckets(DOWNLOAD.perClientPerMinute), active: 0, atOnce: new Map() };
  const offerFile: Context.Service.Shape<typeof Downloads>["offerFile"] = (file, write, tooLargeHint) =>
    Effect.andThen(
      checkExports,
      files
        ? Effect.flatMap(clientOf, (client) => files.make(write, { client, tooLargeHint, links: () => fileLinks(store), register: (held) => register(store, files, file, held) }))
        : Effect.die(new Error("offerFile on a server without a place for files (a bug)")),
    );
  return {
    downloads: { mode: "link", offer: (d) => offer(store, d), offerFile },
    // interruptible inside the catch: a client that leaves before the source answered stops the exchange
    serve: (req, path, client) => respond(store, req, path, client).pipe(Effect.interruptible, Effect.catchCause(fallback)),
  };
}
