/**
 * Upstream: every HTTP call a source makes (spec "A tool call", step 3), on Effect `HttpClient`:
 *
 * - User-Agent on every request; tracing headers are never sent upstream.
 * - Optional per-key throttle (`throttle.ts`), waited for before the attempt's timeout starts. With `maxInFlight` a
 *   try holds its place until it failed or its body was read, a `request` response until its scope closes.
 * - Per attempt the route's timeout (default `UpstreamSettings.timeoutMs`) capped by `attemptBudget`: an attempt the
 *   deadline cuts short fails `reason: "deadline"` (no retry, the time is gone), so `Cache` can fall back to stale
 *   data. A full route timeout fails `reason: "timeout"` and is retried.
 * - Retries on network errors, timeouts, 429 and 5xx: backoff `backoffMs × 2^i × [0.75, 1.25)`, or `Retry-After`
 *   (seconds or HTTP date) up to `maxRetryAfterMs`; a longer one fails at once. A wait that would end past the
 *   deadline's margin is not started (`reason: "deadline"`).
 * - The whole exchange, retries included, runs inside the source's `Breaker`. A 429 or 5xx handed back through
 *   `allowStatus` is inconclusive for it: no success, no counted failure (a caller that reads the body of such a
 *   reply decides itself, and can `count` it).
 * - Redirects are followed by hand (`redirect: "manual"`), at most `maxRedirects`: caller headers (API keys) never
 *   reach another origin, 303 (and 301/302 after POST) continue as GET without body, an invalid `Location` or a
 *   non-http(s) target is refused. With `publicOnly` every hop passes `checkPublicUrl` first and is pinned to the
 *   addresses it checked (`pinnedWire`: DNS rebinding cannot send the connection elsewhere).
 * - A spec's `secret` (an API key) is replaced by `***` in every error message and in every body read as text, and
 *   overwritten with `*` in the body `open` streams (`secret.ts`).
 * - `json`, `text`, `bytes` and `reply` stream the body within what is left of the attempt's budget, refusing more than
 *   `maxBytes` (a declared `content-length` over it before reading). A failing read (reset, timeout) retries the whole
 *   exchange like a network error; a read the deadline cuts short fails `reason: "deadline"`.
 * - `open` is `request` plus the body as a stream, read only as fast as the consumer pulls: one reader, one chunk in
 *   hand, nothing buffered. It asks for an unencoded body (`accept-encoding: identity`) and refuses, before any chunk,
 *   all but a whole document: a status other than 200, a `content-encoding` other than `identity` (the decoder hides a
 *   cut), a declared `content-length` over `maxBytes`, or an HTTP/1 answer without `content-length` or chunked framing,
 *   whose end looks like a cut connection. The stream fails past `maxBytes` bytes (`refused`), when no chunk arrives
 *   within the route timeout while the consumer is pulling (`timeout`), on a reset (`network`), when it ends with other than the declared bytes (`network`) and
 *   once the caller's `Scope` closed (`network`). It is read once: a failure stays, and a second run fails. No retry
 *   once it is handed out. Two limits remain: an HTTP/1 answer over https without those headers and without
 *   `connection` cannot be told from HTTP/2 (whose end is framed), and a body the source itself cut before framing it
 *   looks whole.
 * - With `cache`, `json` and `text` go through `Cache.cached`, the whole exchange being the fetch.
 *
 * Refusals (invalid URL, SSRF, bad or too many redirects, oversized body, invalid JSON) fail `reason: "refused"` at
 * once: never retried, never counted, no stale fallback. A full throttle queue fails `reason: "overloaded"` at once:
 * never retried, never counted, but a stored value may answer it (stale fallback).
 *
 * Interruption reaches the fetch (its abort signal), the body read (the stream is cancelled), DNS lookups, backoff
 * sleeps and throttle waits. `request` hands back the response with its body unread: it stays open until the
 * caller's `Scope` closes.
 */
import { Clock, Context, Effect, Exit, Layer, Option, Random, Scope, Stream } from "effect";
import { FetchHttpClient, HttpBody, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import type { HttpClientError } from "effect/http";
import { USER_AGENT } from "../../version.ts";
import { Breaker } from "../breaker.ts";
import { Cache, type CacheRoute } from "../cache/cache.ts";
import { attemptBudget, fitsBudget } from "../deadline.ts";
import { SourceUnavailable, UpstreamError, type UpstreamReason } from "../errors.ts";
import { checkPublicUrl, completingChain, detectPinning, HostResolver, isNotPublicRefusal, pinnedWire, type Pinning, type Wire } from "./public-url.ts";
import { byteMask, redact, redactCut, type ByteMask } from "./secret.ts";
import { UpstreamSettings, type UpstreamSettingsShape } from "./settings.ts";
import { takePlace, throttleWait, type Places, type Slots, type ThrottleSpec, type Windows } from "./throttle.ts";

export interface RequestSpec {
  /** Source id: error attribution, stats, breaker key by default. */
  source: string;
  url: string;
  method?: "GET" | "POST" | "HEAD";
  headers?: Record<string, string>;
  body?: string;
  /**
   * A value to keep out of what this call gives back (an API key, see keys.ts): replaced by `***` in every error
   * message and in every body read as text (`json`, `text`, `read`, and so what the cache stores). `open` overwrites it
   * in the streamed body with as many `*` as it has bytes. It looks at the bytes as they are: a key inside a compressed
   * or encrypted body (a zip, some PDFs) is not found, and neither is a key in another encoding (base64, HTML
   * entities). `bytes` and `scan` do not touch the body. Not replaced under 8 characters: that would mangle ordinary
   * text.
   */
  secret?: string;
  /** Per attempt, before the deadline cap. Default `UpstreamSettings.timeoutMs`. */
  timeoutMs?: number;
  /** Retries after the first attempt. Default `UpstreamSettings.retries`. */
  retries?: number;
  throttle?: ThrottleSpec;
  /** PEM intermediate certificates a server leaves out of its TLS chain (`completingChain`). */
  intermediates?: readonly string[];
  /** Refuse non-public targets (caller-supplied URLs), checked on every redirect hop. */
  publicOnly?: boolean;
  /** Which redirect targets are followed; another one is refused before it is requested. Default: any http(s). */
  allowRedirect?: (url: URL) => boolean;
  /** Status codes returned instead of failed (e.g. a 404 the caller handles). */
  allowStatus?: readonly number[];
  /** `json`/`text`/`bytes` refuse bodies larger than this. Default `UpstreamSettings.maxBytes`. */
  maxBytes?: number;
  /** Breaker key; default `source`. */
  breakerKey?: string;
  /**
   * Only `Upstream.text` and `reply` apply it; ignored by json/bytes/request. A 2xx body that fails this check (an HTML page
   * where data was promised) fails the exchange inside the breaker's guard as `reason: "status"`, status 503: counted,
   * stale-fallback-eligible, and NOT retried (the same page would come back). A status let through by `allowStatus`
   * is never checked. The message is `acceptBodyMessage`.
   */
  acceptBody?: (body: string) => boolean;
  acceptBodyMessage?: string;
  /**
   * The server's own error text in a body, such as an XML exception report; undefined for any other body, which keeps
   * the usual message. Asked for an error status (it gets the first ERROR_BODY_BYTES) and by `Upstream.json` for a body
   * that is no JSON (it gets the whole). It caps its own text, and must not throw. Only the message differs: retries,
   * reason and breaker are those of the status or the refusal.
   */
  report?: (body: string) => string | undefined;
}

export type CacheOption<A> = Omit<CacheRoute<A>, "source">;

/**
 * What `reply` gives of one exchange; header names are in lower case. `headers` are as they came: only the body is
 * checked for the spec's `secret`, so a caller must not copy a header value into an error or a result.
 */
export interface Reply {
  status: number;
  headers: Readonly<Record<string, string>>;
  body: string;
  /** Retries of the spec this exchange did not use, for a caller that asks again itself. */
  retriesLeft: number;
}

/**
 * The body of an answer without a 2xx status (`allowStatus`) is only there for a message: one that breaks off or is too
 * large is "", and not asked again; the deadline still ends the exchange. `wholeErrors` is for a caller to whom an error
 * without a body means something of its own: one that breaks off is asked again then, as a 2xx is.
 */
export type ReplySpec = RequestSpec & { wholeErrors?: boolean };

/** What `scan` read: bytes pushed, whether `push` stopped it, whether it stopped past `maxBytes`. */
export interface Scanned {
  bytes: number;
  stopped: boolean;
  over: boolean;
}

/** How the message of an unreadable reply starts: a source that reads such a page as an outage matches on it. */
export const INVALID_JSON = "invalid JSON from";

/** An accepted response whose body is read only as fast as the consumer pulls. */
export interface Opened {
  /** The upstream Content-Type, "" when absent. */
  contentType: string;
  /** Body size in bytes, only when the source declared it. */
  length: number | undefined;
  body: Stream.Stream<Uint8Array, UpstreamError>;
}

export interface HttpStats {
  calls: number;
  bytes: number;
  retries: number;
}

type Errors = UpstreamError | SourceUnavailable;

export class Upstream extends Context.Service<
  Upstream,
  {
    request(spec: RequestSpec): Effect.Effect<HttpClientResponse.HttpClientResponse, Errors, Scope.Scope>;
    json<A>(spec: RequestSpec & { cache?: CacheOption<A> }): Effect.Effect<A, Errors>;
    text(spec: RequestSpec & { cache?: CacheOption<string> }): Effect.Effect<string, Errors>;
    bytes(spec: RequestSpec): Effect.Effect<Uint8Array, Errors>;
    /**
     * The body of a `request()` response as text, under the same caps and deadline rules as `text`: `maxBytes`, a
     * read budget of the route timeout (starting now) capped by the deadline. A failing read is final here (the
     * response is already in hand, the exchange cannot be retried): reset -> `network`, stall -> `timeout`.
     */
    read(res: HttpClientResponse.HttpClientResponse, spec: RequestSpec): Effect.Effect<string, UpstreamError>;
    /**
     * The body of a `request()` response streamed chunk by chunk into `push` (true = stop reading), under `read`'s
     * read budget and failure rules, for a body read only as far as the answer needs (a CSV scan, a capped text).
     * Unlike `read`, more than `maxBytes` is no refusal: reading stops with `over`, and the caller answers from what
     * arrived. `push` must not throw (a thrown error is a defect).
     */
    scan(res: HttpClientResponse.HttpClientResponse, spec: RequestSpec, push: (chunk: Uint8Array) => boolean): Effect.Effect<Scanned, UpstreamError>;
    /**
     * `request()` with its body as a single-use stream, for a document passed on as it arrives. Sends
     * `accept-encoding: identity` unless the spec sets that header. Fails `refused` before any chunk on a status other
     * than 200 (`allowStatus` ones included), on a `content-encoding` other than empty or `identity` (a decoder hides
     * a cut), on a `content-length` over `maxBytes` (spec, else settings; an `isTooLarge` one) and on an answer with no
     * declared end (no `content-length`, and a `transfer-encoding` not ending in `chunked`, or none with `http:` or a
     * `connection` header). The stream fails `refused` past `maxBytes` bytes, `timeout` when no chunk arrives within the route timeout
     * (`spec.timeoutMs`, else settings) while the consumer is pulling, and `network` on a reset, on a body that ends
     * with other than `length` bytes, when the scope closed (which cancels the fetch body) or on a second run. A
     * failed or interrupted body stays failed. Not detectable: an HTTP/1 cut over https that shows none of those
     * headers, and a body the source cut before framing it.
     *
     * The spec's `secret` is overwritten in the chunks with as many `*` as it has bytes, also where a chunk edge cuts
     * it, so `length` stays true. To that end the end of a chunk that could be its start is held until the next one (at
     * most its longest spelling less one byte); a failed body gives nothing more, that end included. `length`,
     * `maxBytes` and the byte count are about what the source sent. A key inside a compressed or encrypted body (a zip,
     * some PDFs) is not found, nor one in another encoding (base64, HTML entities). `contentType` has it as `***`.
     */
    open(spec: RequestSpec): Effect.Effect<Opened, Errors, Scope.Scope>;
    /**
     * The status, headers and body as text of one exchange, for a caller that reads them all and must judge the body:
     * `acceptBody` runs inside the breaker's guard, so that a page with status 200 is counted and does not pass as a
     * success. A body that breaks off is asked again, as by `json` and `text`.
     */
    reply(spec: ReplySpec): Effect.Effect<Reply, Errors>;
    stats(): Effect.Effect<Record<string, HttpStats>>;
    /**
     * Count `error` for the spec's breaker key as if an exchange had failed with it: for a failure seen outside one
     * (an allowed 5xx whose follow-up the deadline cut, or an allowed 429). Not counted while the breaker is open or probing.
     */
    count(spec: RequestSpec, error: UpstreamError): Effect.Effect<void>;
  }
>()("dutch-data/Upstream") {}

/** How much of an error response body is read for the error message. */
const ERROR_BODY_BYTES = 4096;

const NO_TIME = "no time left within the tool's deadline";

/** State of one `Upstream` instance. */
interface Ctx {
  client: HttpClient.HttpClient.With<HttpClientError.HttpClientError, Scope.Scope>;
  slots: Slots;
  windows: Windows;
  places: Places;
  stats: Map<string, HttpStats>;
  /** How `publicOnly` requests are pinned, per resolver (one in practice; tests bring their own). */
  pins: Map<HostResolver, Pinning>;
  /** Fetch options per `intermediates` list, so its connections are pooled. */
  chains: Map<readonly string[], Record<string, unknown>>;
}

/** One request of a redirect chain. */
interface Hop {
  url: string;
  method: Method;
  body: string | undefined;
  headers: Record<string, string>;
}

type Method = NonNullable<RequestSpec["method"]>;

/** What one exchange carries across its tries. */
interface Exchange {
  spec: ReplySpec;
  first: Hop;
  routeMs: number;
  retries: number;
  /** Retries still to go after the current try. */
  retriesLeft: number;
  stats: HttpStats;
  /** Clock time the current try's budget started: the body read gets what is left of it. */
  started: number;
  /** Status of the response handed back (an `allowStatus` 429 or 5xx included), for the breaker's verdict. */
  status?: number;
}

/** Why a try produced no usable response; retried. */
interface Failed {
  _tag: "failed";
  reason: "network" | "timeout";
  message: string;
}

/** One try's outcome: a response (any status), or why there is none. Refusals and deadline cut-offs fail instead. */
type Outcome = { _tag: "response"; res: HttpClientResponse.HttpClientResponse } | Failed;

/** What reading an accepted response gave: the value, or a failure that retries the exchange. */
type Read<A> = { _tag: "value"; value: A } | Failed;

/** Reads an accepted response. Its errors (refusals, deadline cut-offs) end the exchange. */
type Consume<A> = (x: Exchange, res: HttpClientResponse.HttpClientResponse) => Effect.Effect<Read<A>, UpstreamError>;

function fail(spec: RequestSpec, reason: UpstreamReason, message: string, status = 0): Effect.Effect<never, UpstreamError> {
  return Effect.fail(new UpstreamError({ source: spec.source, status, message: redact(message, spec.secret), url: spec.url, reason }));
}

function statFor(stats: Map<string, HttpStats>, source: string): HttpStats {
  let s = stats.get(source);
  if (!s) {
    s = { calls: 0, bytes: 0, retries: 0 };
    stats.set(source, s);
  }
  return s;
}

/** Why `url` is refused (malformed or not http(s)), or undefined. Retrying can't fix either. */
function targetProblem(url: string): string | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "not a valid URL";
  }
  return u.protocol === "https:" || u.protocol === "http:" ? undefined : `only http(s) URLs are supported, got ${u.protocol}`;
}

function firstHop(spec: RequestSpec): Hop {
  return { url: spec.url, method: spec.method ?? "GET", body: spec.body, headers: { "user-agent": USER_AGENT, ...spec.headers } };
}

function buildRequest(hop: Hop): HttpClientRequest.HttpClientRequest {
  let req = HttpClientRequest.make(hop.method)(hop.url);
  // the caller's headers (set after the body) decide the content type, as with plain fetch
  if (hop.body !== undefined) req = HttpClientRequest.setBody(req, HttpBody.text(hop.body, "text/plain;charset=UTF-8"));
  return HttpClientRequest.setHeaders(req, hop.headers);
}

/** Headers that may follow a redirect to another origin; everything else (API keys, auth) is dropped. */
const CROSS_ORIGIN_SAFE = new Set(["user-agent", "accept", "accept-encoding", "accept-language"]);

function crossOriginHeaders(headers: Record<string, string>): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const k in headers) if (CROSS_ORIGIN_SAFE.has(k.toLowerCase())) kept[k] = headers[k] as string;
  return kept;
}

/** The Location of a 3xx response; undefined when `res` is the final response. */
function redirectLocation(res: HttpClientResponse.HttpClientResponse): string | undefined {
  return res.status >= 300 && res.status < 400 ? res.headers.location : undefined;
}

/**
 * The hop a redirect leads to: caller headers never reach another origin, 303 (and 301/302 after POST) continue as
 * GET without body. An invalid Location or a non-http(s) target is a refusal, never retried.
 */
function redirectHop(spec: RequestSpec, hop: Hop, status: number, location: string): Effect.Effect<Hop, UpstreamError> {
  let next: URL;
  try {
    next = new URL(location, hop.url);
  } catch {
    return fail(spec, "refused", "redirect with an invalid Location header", status);
  }
  if (next.protocol !== "https:" && next.protocol !== "http:")
    return fail(spec, "refused", `redirect to an unsupported scheme (${next.protocol})`, status);
  if (spec.allowRedirect && !spec.allowRedirect(next)) return fail(spec, "refused", `redirect to ${next.origin} is not followed`, status);
  const headers = next.origin === new URL(hop.url).origin ? hop.headers : crossOriginHeaders(hop.headers);
  const asGet = status === 303 || ((status === 301 || status === 302) && hop.method === "POST");
  const url = next.toString();
  return Effect.succeed(asGet ? { url, method: "GET", body: undefined, headers } : { ...hop, url, headers });
}

/** What Bun adds to the reason of a failed fetch, for whoever wrote the fetch: no use to who reads the message. */
const ADVICE = / For more information, pass `verbose: true` in the second argument to fetch\(\)/;

/** The fetch error's own message, as the old client reported it. */
function transportMessage(e: HttpClientError.HttpClientError, completed: boolean): Outcome {
  const cause = transportCause(e);
  const err = cause instanceof Error ? cause : undefined;
  if (err?.name === "TimeoutError" || err?.name === "AbortError") return { _tag: "failed", reason: "timeout", message: "timeout" };
  const message = certificateMessage(err, completed) ?? (err?.message || String(cause ?? e.message)).replace(ADVICE, "");
  return { _tag: "failed", reason: "network", message };
}

const CERTIFICATE_CODE = /CERT|UNABLE_TO_|SELF_SIGNED/;

/** A failed certificate check, which Node hides behind "fetch failed"; undefined for other failures. */
function certificateMessage(err: Error | undefined, completed: boolean): string | undefined {
  const inner = (err?.cause instanceof Error ? err.cause : err) as (Error & { code?: unknown }) | undefined;
  if (!inner || typeof inner.code !== "string" || !CERTIFICATE_CODE.test(inner.code)) return undefined;
  // `completed`: the spec brings the intermediate its server leaves out, so the server's chain is what changed
  const changed = completed ? "; the site's certificate chain changed: update dutch-data or report it" : "";
  return `TLS certificate check failed (${inner.code}: ${inner.message})${changed}`;
}

/** The fetch's own error behind a transport failure. */
function transportCause(e: HttpClientError.HttpClientError): unknown {
  return "cause" in e.reason ? e.reason.cause : undefined;
}

/**
 * One request of the chain, no redirect handling. `wire` (a `publicOnly` hop) says where it really goes: a connection
 * the connect-time check refuses (DNS rebinding) is a refusal like the first check's.
 */
function sendHop(ctx: Ctx, spec: RequestSpec, hop: Hop, wire: Wire | undefined, chain: Record<string, unknown> | undefined): Effect.Effect<Outcome, UpstreamError, Scope.Scope> {
  const sent = wire ? { ...hop, url: wire.url, headers: wire.headers } : hop;
  return ctx.client.execute(buildRequest(sent)).pipe(
    Effect.map((res): Outcome => ({ _tag: "response", res })),
    Effect.catchTag("HttpClientError", (e) =>
      isNotPublicRefusal(transportCause(e))
        ? fail({ ...spec, url: hop.url }, "refused", `host ${new URL(hop.url).hostname} resolves to a non-public address`)
        : Effect.succeed(transportMessage(e, chain !== undefined)),
    ),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual", ...chain, ...wire?.init }),
  );
}

/** The fetch options for a spec with `intermediates`, built once per list. */
const chainFor = Effect.fn("core.chainFor")(function* (ctx: Ctx, intermediates: readonly string[] | undefined): Effect.fn.Return<Record<string, unknown> | undefined> {
  if (!intermediates) return undefined;
  const known = ctx.chains.get(intermediates);
  if (known) return known;
  const chain = yield* completingChain(intermediates);
  ctx.chains.set(intermediates, chain);
  return chain;
});

/** This instance's pinning for the current `HostResolver`, detected once. */
const pinningFor = Effect.fn("core.pinningFor")(function* (ctx: Ctx): Effect.fn.Return<Pinning> {
  const resolve = yield* HostResolver;
  const known = ctx.pins.get(resolve);
  if (known) return known;
  const pin = yield* detectPinning(resolve);
  ctx.pins.set(resolve, pin);
  return pin;
});

/** Check a `publicOnly` hop and pin it to what was checked; undefined for other requests. */
const guardHop = Effect.fn("core.guardHop")(function* (ctx: Ctx, x: Exchange, hop: Hop): Effect.fn.Return<Wire | undefined, UpstreamError> {
  if (!x.spec.publicOnly) return undefined;
  const target = yield* checkPublicUrl(hop.url, x.spec.source);
  return pinnedWire(target, yield* pinningFor(ctx), hop.headers);
});

/** One fetch, following redirects by hand (see `redirectHop`); with `publicOnly` every hop is checked first. */
const follow = Effect.fn("core.follow")(function* (ctx: Ctx, x: Exchange): Effect.fn.Return<Outcome, UpstreamError, Scope.Scope> {
  const { maxRedirects } = yield* UpstreamSettings;
  let hop = x.first;
  for (let n = 0; n <= maxRedirects; n++) {
    const wire = yield* guardHop(ctx, x, hop);
    // the extra certificates are for the server that was asked: a redirect to another host gets the normal trust
    const sameHost = new URL(hop.url).host === new URL(x.first.url).host;
    const out = yield* sendHop(ctx, x.spec, hop, wire, sameHost ? yield* chainFor(ctx, x.spec.intermediates) : undefined);
    if (out._tag === "failed") return out;
    const location = redirectLocation(out.res);
    if (location === undefined) return out;
    yield* discard(out.res);
    hop = yield* redirectHop(x.spec, hop, out.res.status, location);
  }
  return yield* fail(x.spec, "refused", "too many redirects");
});

/** One try: throttle place and slot, deadline-capped budget, send (all hops and SSRF checks within the budget). */
const attempt = Effect.fn("core.attempt")(function* (ctx: Ctx, x: Exchange): Effect.fn.Return<Outcome, UpstreamError, Scope.Scope> {
  const { spec } = x;
  if (spec.throttle) {
    const queued = yield* takePlace(ctx.places, spec.throttle, spec.source, spec.url);
    yield* throttleWait(ctx.slots, ctx.windows, spec.throttle, spec.source, spec.url, queued);
  }
  const budget = yield* attemptBudget(x.routeMs);
  if (budget === undefined) return yield* fail(spec, "deadline", NO_TIME);
  x.stats.calls++;
  x.started = yield* Clock.currentTimeMillis;
  yield* Effect.logDebug("http").pipe(Effect.annotateLogs({ source: spec.source, method: x.first.method, url: spec.url }));
  const send = follow(ctx, x);
  const cut = budget < x.routeMs;
  const out = yield* send.pipe(
    Effect.timeoutOrElse({
      duration: budget,
      orElse: () =>
        cut
          ? fail(spec, "deadline", `timeout after ${Math.round(budget)} ms; ${NO_TIME}`)
          : Effect.succeed<Outcome>({ _tag: "failed", reason: "timeout", message: "timeout" }),
    }),
  );
  // a fetch that failed with its own timeout/abort reports the attempt's budget, like the old AbortSignal.timeout
  return out._tag === "failed" && out.reason === "timeout" ? { ...out, message: `timeout after ${Math.round(budget)} ms` } : out;
});

function webOf(res: HttpClientResponse.HttpClientResponse): Response | undefined {
  return Option.getOrUndefined(HttpClientResponse.toWeb(res));
}

/** Release a response that is not handed back (its body unread). */
function discard(res: HttpClientResponse.HttpClientResponse | undefined): Effect.Effect<void> {
  return Effect.sync(() => {
    const web = res ? webOf(res) : undefined;
    web?.body?.cancel().catch(() => undefined);
  });
}

/** A bounded read: what arrived, whether it went past the limit, and the stream's error if it failed. */
interface Drained {
  chunks: Uint8Array[];
  size: number;
  over: boolean;
  error?: unknown;
}

/**
 * Read `body` to its end, or until more than `limit` bytes arrived, it fails, or `signal` aborts (interruption, a
 * timeout). The stream is cancelled whenever the read stops early, so an oversized or abandoned body is never
 * buffered and its source learns it is no longer wanted. Never rejects.
 */
async function readUpTo(body: ReadableStream<Uint8Array>, limit: number, signal: AbortSignal): Promise<Drained> {
  const reader = body.getReader();
  const stop = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener("abort", stop, { once: true });
  const d: Drained = { chunks: [], size: 0, over: false };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return d;
      d.chunks.push(value);
      d.size += value.byteLength;
      if (d.size > limit) return { ...d, over: true };
    }
  } catch (error) {
    return { ...d, error };
  } finally {
    signal.removeEventListener("abort", stop);
    stop();
  }
}

/** A bounded scan: what `readUpTo` reports, without keeping the chunks, plus a `push` that threw. */
interface ScanState extends Scanned {
  error?: unknown;
  thrown?: { error: unknown };
}

/**
 * Feed `body` to `push` until it ends, `push` returns true, more than `limit` bytes arrived, it fails, or `signal`
 * aborts. The stream is cancelled whenever the scan stops early. Never rejects.
 */
async function scanUpTo(body: ReadableStream<Uint8Array>, limit: number, signal: AbortSignal, push: (chunk: Uint8Array) => boolean): Promise<ScanState> {
  const reader = body.getReader();
  const stop = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener("abort", stop, { once: true });
  const s: ScanState = { bytes: 0, stopped: false, over: false };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return s;
      s.bytes += value.byteLength;
      try {
        if (push(value)) return { ...s, stopped: true };
      } catch (error) {
        return { ...s, thrown: { error } };
      }
      if (s.bytes > limit) return { ...s, over: true };
    }
  } catch (error) {
    return { ...s, error };
  } finally {
    signal.removeEventListener("abort", stop);
    stop();
  }
}

/** The chunks as one buffer; a single chunk is wrapped, not copied. */
function joined(d: Drained): Uint8Array {
  const only = d.chunks.length === 1 ? d.chunks[0] : undefined;
  return only ?? Buffer.concat(d.chunks, d.size);
}

/** The first ERROR_BODY_BYTES of an error body, for the message; never the whole (maybe endless) body. */
async function readErrorText(web: Response, signal: AbortSignal, secret: string | undefined): Promise<string> {
  if (!web.body) return "";
  // a failed read still leaves what arrived, enough for a message
  const d = await readUpTo(web.body, ERROR_BODY_BYTES, signal);
  const body = Buffer.from(joined(d)).subarray(0, ERROR_BODY_BYTES).toString("utf8");
  // redacted before any cut, so that a later one cannot leave part of the key
  return d.over || d.error !== undefined ? redactCut(body, secret) : redact(body, secret);
}

/**
 * `<status> <statusText>: <the server's report, else the first 300 chars of the body>`; the body read is bounded by
 * what the deadline leaves.
 */
const statusMessage = Effect.fn("core.statusMessage")(function* (x: Exchange, res: HttpClientResponse.HttpClientResponse): Effect.fn.Return<string> {
  const web = webOf(res);
  const head = `${res.status} ${web?.statusText ?? ""}`.trim();
  const budget = yield* attemptBudget(x.routeMs);
  if (!web || budget === undefined) return head;
  const read = Effect.promise((signal) => readErrorText(web, signal, x.spec.secret));
  const body = yield* read.pipe(Effect.timeoutOrElse({ duration: budget, orElse: () => Effect.succeed("") }));
  return body ? `${head}: ${x.spec.report?.(body) ?? body.slice(0, 300).replace(/\s+/g, " ")}` : head;
});

/** The error a failed exchange ends with. */
const finalError = Effect.fn("core.finalError")(function* (x: Exchange, out: Outcome): Effect.fn.Return<never, UpstreamError> {
  if (out._tag === "failed") return yield* fail(x.spec, out.reason, out.message);
  return yield* fail(x.spec, "status", yield* statusMessage(x, out.res), out.res.status);
});

/** `Retry-After` in ms: seconds or an HTTP date (relative to the Effect clock). */
export function retryAfterMs(header: string | undefined, now: number): number | undefined {
  if (!header) return undefined;
  if (/^\d+$/.test(header)) return Number(header) * 1000;
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

function isOk(status: number): boolean {
  return status >= 200 && status < 300;
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function outcomeText(out: Outcome): string {
  return out._tag === "failed" ? out.message : `${out.res.status}`;
}

/** After failed try `i`: fail when it is final, else how long to wait (Retry-After or backoff), if the deadline allows it. */
const backoffOrFail = Effect.fn("core.backoffOrFail")(function* (x: Exchange, out: Outcome, i: number): Effect.fn.Return<number, UpstreamError> {
  const res = out._tag === "response" ? out.res : undefined;
  const status = res?.status ?? 0;
  if ((res && !isRetryableStatus(status)) || i >= x.retries) return yield* finalError(x, out);
  const settings = yield* UpstreamSettings;
  const after = retryAfterMs(res?.headers["retry-after"], yield* Clock.currentTimeMillis);
  yield* discard(res);
  if (after !== undefined && after > settings.maxRetryAfterMs)
    return yield* fail(x.spec, "status", `rate limited; retry after ${Math.round(after / 1000)} s`, status);
  const wait = after ?? Math.round(settings.backoffMs * 2 ** i * (0.75 + (yield* Random.next) * 0.5));
  if (!(yield* fitsBudget(wait))) return yield* fail(x.spec, "deadline", `${outcomeText(out)}; ${NO_TIME} for a retry`, status);
  x.stats.retries++;
  return wait;
});

function accepted(spec: RequestSpec, out: Outcome): HttpClientResponse.HttpClientResponse | undefined {
  if (out._tag !== "response") return undefined;
  const { status } = out.res;
  return isOk(status) || spec.allowStatus?.includes(status) ? out.res : undefined;
}

type Tried<A> = { _tag: "value"; value: A } | { _tag: "retry"; waitMs: number };

/** Try `i`, read included; a final failure fails. */
const tryOnce = Effect.fn("core.tryOnce")(function* <A>(ctx: Ctx, x: Exchange, consume: Consume<A>, i: number): Effect.fn.Return<Tried<A>, UpstreamError, Scope.Scope> {
  x.retriesLeft = x.retries - i;
  const out = yield* attempt(ctx, x);
  const res = accepted(x.spec, out);
  const read = res ? yield* consume(x, res) : out;
  if (read._tag !== "value") return { _tag: "retry", waitMs: yield* backoffOrFail(x, read, i) };
  if (res) x.status = res.status;
  return read;
});

/**
 * The retry loop: a failed try, or a failed read of an accepted response, retries the whole exchange. Each try has its
 * own scope, closed before the backoff so that it holds no throttle place while asleep; the last one stays open with
 * the caller's scope (`request` hands its response back unread).
 */
const exchange = Effect.fn("core.exchange")(function* <A>(ctx: Ctx, x: Exchange, consume: Consume<A>): Effect.fn.Return<A, UpstreamError, Scope.Scope> {
  const outer = yield* Effect.scope;
  for (let i = 0; ; i++) {
    const scope = yield* Scope.fork(outer);
    const tried = yield* tryOnce(ctx, x, consume, i).pipe(
      Scope.provide(scope),
      Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
    );
    if (tried._tag === "value") return tried.value;
    yield* Scope.close(scope, Exit.void);
    yield* Effect.sleep(tried.waitMs);
  }
});

/** One exchange's state; `read`/`scan` start it with the clock and no retries, `run` with its own retries. */
function exchangeFor(ctx: Ctx, spec: RequestSpec, settings: Pick<UpstreamSettingsShape, "timeoutMs">, started: number, retries: number): Exchange {
  return {
    spec,
    first: firstHop(spec),
    routeMs: spec.timeoutMs ?? settings.timeoutMs,
    retries,
    retriesLeft: retries,
    stats: statFor(ctx.stats, spec.source),
    started,
  };
}

const run = Effect.fn("core.upstream.run")(function* <A>(ctx: Ctx, breaker: Context.Service.Shape<typeof Breaker>, spec: RequestSpec, consume: Consume<A>) {
  const problem = targetProblem(spec.url);
  if (problem) return yield* fail(spec, "refused", problem);
  const settings = yield* UpstreamSettings;
  const x = exchangeFor(ctx, spec, settings, 0, spec.retries ?? settings.retries);
  // An allowed 5xx handed back as a value is not a success: it must not wipe the source's counted failures
  return yield* breaker.guard(spec.breakerKey ?? spec.source, spec.source, exchange(ctx, x, consume), () => isRetryableStatus(x.status ?? 200));
});

function keep(_x: Exchange, res: HttpClientResponse.HttpClientResponse): Effect.Effect<Read<HttpClientResponse.HttpClientResponse>> {
  return Effect.succeed({ _tag: "value", value: res });
}

const READ = "while reading the response body";

/** A failing body read, as a retryable failure (the old client's wording). */
function readFailure(error: unknown, secret: string | undefined): Failed {
  const e = error instanceof Error ? error : undefined;
  if (e?.name === "TimeoutError" || e?.name === "AbortError") return { _tag: "failed", reason: "timeout", message: `timeout ${READ}` };
  const why = e?.message ? `: ${redact(e.message.replace(ADVICE, ""), secret).slice(0, 200)}` : "";
  return { _tag: "failed", reason: "network", message: `connection failed ${READ}${why}` };
}

/** What is left of the try's budget for reading the body, and whether the deadline (not the route) set it. */
const readBudget = Effect.fn("core.readBudget")(function* (x: Exchange): Effect.fn.Return<{ ms: number; cut: boolean }, UpstreamError> {
  const routeLeft = Math.max(0, x.routeMs - ((yield* Clock.currentTimeMillis) - x.started));
  const ms = yield* attemptBudget(routeLeft);
  if (ms === undefined) return yield* fail(x.spec, "deadline", `timeout ${READ}; ${NO_TIME}`);
  return { ms, cut: ms < routeLeft };
});

/** The body stream: the fetch's own, or (another HttpClient) the response's Effect stream. */
function bodyOf(res: HttpClientResponse.HttpClientResponse): ReadableStream<Uint8Array> | null {
  const web = webOf(res);
  return web ? web.body : Stream.toReadableStream(res.stream);
}

/** A response that is not read: released, then `refused`. */
function refuseUnread(spec: RequestSpec, res: HttpClientResponse.HttpClientResponse, message: string): Effect.Effect<never, UpstreamError> {
  return Effect.andThen(discard(res), fail(spec, "refused", message, res.status));
}

/** The declared body size; undefined when the source did not say. */
function declaredLength(res: HttpClientResponse.HttpClientResponse): number | undefined {
  const header = res.headers["content-length"];
  return header !== undefined && /^\d+$/.test(header) ? Number(header) : undefined;
}

/** A declared size over `max` is refused before anything is read. */
function refuseOversized(spec: RequestSpec, res: HttpClientResponse.HttpClientResponse, max: number): Effect.Effect<void, UpstreamError> {
  const declared = declaredLength(res);
  if (declared === undefined || declared <= max) return Effect.void;
  return refuseUnread(spec, res, `response too large (${declared} bytes, limit ${max})`);
}

/**
 * The body of an accepted response, capped at `maxBytes` (a declared length over it is refused unread) and bounded by
 * what is left of the try's budget. A read the deadline cuts fails `deadline`; a reset or route timeout is a retryable
 * failure; too many bytes is a refusal.
 */
const readBody = Effect.fn("core.readBody")(function* (x: Exchange, res: HttpClientResponse.HttpClientResponse): Effect.fn.Return<Read<Uint8Array>, UpstreamError> {
  const max = x.spec.maxBytes ?? (yield* UpstreamSettings).maxBytes;
  yield* refuseOversized(x.spec, res, max);
  const body = bodyOf(res);
  if (!body) return { _tag: "value", value: new Uint8Array(0) };
  const { ms, cut } = yield* readBudget(x);
  const d = yield* Effect.promise((signal) => readUpTo(body, max, signal)).pipe(
    Effect.timeoutOrElse({
      duration: ms,
      orElse: () => (cut ? fail(x.spec, "deadline", `timeout ${READ}; ${NO_TIME}`) : Effect.succeed(undefined)),
    }),
  );
  if (!d) return { _tag: "failed", reason: "timeout", message: `timeout ${READ}` };
  if (d.error !== undefined) return readFailure(d.error, x.spec.secret);
  if (d.over) return yield* fail(x.spec, "refused", `response too large (over ${max} bytes)`, res.status);
  x.stats.bytes += d.size;
  return { _tag: "value", value: joined(d) };
});

/** Keeps a BOM like the old client's `Buffer.toString`; callers that care strip it. */
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

function readText(x: Exchange, res: HttpClientResponse.HttpClientResponse): Effect.Effect<Read<string>, UpstreamError> {
  return readBody(x, res).pipe(Effect.map((r) => (r._tag === "value" ? { _tag: "value", value: redact(decoder.decode(r.value), x.spec.secret) } : r)));
}

/** `text`: the body, then the spec's `acceptBody` check (2xx only); a refused body is a counted 503-like failure that ends the exchange. */
function readChecked(x: Exchange, res: HttpClientResponse.HttpClientResponse): Effect.Effect<Read<string>, UpstreamError> {
  return Effect.flatMap(readText(x, res), (r) => {
    const { acceptBody, acceptBodyMessage } = x.spec;
    const ok = isOk(res.status);
    if (r._tag !== "value" || !ok || !acceptBody || acceptBody(r.value)) return Effect.succeed(r);
    return fail(x.spec, "status", acceptBodyMessage ?? "2xx response body not accepted (unexpected content)", 503);
  });
}

/** An error body for a message: an unreadable one counts as empty, but a spent deadline stays a deadline. */
function readErrorBody(x: Exchange, res: HttpClientResponse.HttpClientResponse): Effect.Effect<Read<string>, UpstreamError> {
  const empty: Read<string> = { _tag: "value", value: "" };
  return readText(x, res).pipe(
    Effect.map((r) => (r._tag === "value" ? r : empty)),
    Effect.catchIf((e) => e.reason !== "deadline", () => Effect.succeed(empty)),
  );
}

/** `reply`: `readChecked`, with the status and headers of the response beside the body. */
function readReply(x: Exchange, res: HttpClientResponse.HttpClientResponse): Effect.Effect<Read<Reply>, UpstreamError> {
  const read = isOk(res.status) || x.spec.wholeErrors ? readChecked(x, res) : readErrorBody(x, res);
  const { status, headers } = res;
  return Effect.map(read, (r) => (r._tag === "value" ? { _tag: "value", value: { status, headers, body: r.value, retriesLeft: x.retriesLeft } } : r));
}

/** Invalid JSON (an HTML error page) is a refusal naming the host, as `src/lib/json.ts` words it. */
function readJson<A>(x: Exchange, res: HttpClientResponse.HttpClientResponse): Effect.Effect<Read<A>, UpstreamError> {
  return Effect.flatMap(readText(x, res), (r) => {
    if (r._tag !== "value") return Effect.succeed(r);
    try {
      // a route's JSON is the caller's A; validation is the route's job (CacheRoute.valid, Schema in the tool)
      return Effect.succeed<Read<A>>({ _tag: "value", value: JSON.parse(r.value) as A });
    } catch {
      const { host } = new URL(x.spec.url);
      const report = x.spec.report?.(r.value);
      return fail(x.spec, "refused", report === undefined ? `${INVALID_JSON} ${host}` : `${host}: ${report}`, res.status);
    }
  });
}

/** `read`: a fresh budget for a response `request()` handed back; a failed read cannot retry, so it fails. */
const readResponse = Effect.fn("core.readResponse")(function* (ctx: Ctx, res: HttpClientResponse.HttpClientResponse, spec: RequestSpec): Effect.fn.Return<string, UpstreamError> {
  const settings = yield* UpstreamSettings;
  const x = exchangeFor(ctx, spec, settings, yield* Clock.currentTimeMillis, 0);
  const r = yield* readText(x, res);
  return r._tag === "value" ? r.value : yield* fail(spec, r.reason, r.message, res.status);
});

/** `scan`: like `readResponse`, but streamed into `push` and never refused for its size. */
const scanResponse = Effect.fn("core.scanResponse")(function* (
  ctx: Ctx,
  res: HttpClientResponse.HttpClientResponse,
  spec: RequestSpec,
  push: (chunk: Uint8Array) => boolean,
): Effect.fn.Return<Scanned, UpstreamError> {
  const settings = yield* UpstreamSettings;
  const x = exchangeFor(ctx, spec, settings, yield* Clock.currentTimeMillis, 0);
  const body = bodyOf(res);
  if (!body) return { bytes: 0, stopped: false, over: false };
  const max = spec.maxBytes ?? settings.maxBytes;
  const { ms, cut } = yield* readBudget(x);
  const d = yield* Effect.promise((signal) => scanUpTo(body, max, signal, push)).pipe(
    Effect.timeoutOrElse({
      duration: ms,
      orElse: () => (cut ? fail(spec, "deadline", `timeout ${READ}; ${NO_TIME}`) : Effect.succeed(undefined)),
    }),
  );
  if (!d) return yield* fail(spec, "timeout", `timeout ${READ}`, res.status);
  if (d.thrown) return yield* Effect.die(d.thrown.error);
  if (d.error !== undefined) {
    const f = readFailure(d.error, spec.secret);
    return yield* fail(spec, f.reason, f.message, res.status);
  }
  x.stats.bytes += d.bytes;
  return { bytes: d.bytes, stopped: d.stopped, over: d.over };
});

/** One opened body between its pulls. */
interface Pulled {
  spec: RequestSpec;
  reader: ReturnType<typeof readerOf>;
  length: number | undefined;
  max: number;
  /** Set when the spec has a secret to keep out of the chunks. */
  mask: ByteMask | undefined;
  /** How long one chunk may take. */
  ms: number;
  stats: HttpStats;
  total: number;
  /** The scope closed: `reader.cancel()` resolves a pending `read()` with `done`, which is not the document's end. */
  closed: boolean;
  /** A run of the body started. */
  started: boolean;
  /** The first thing that went wrong: every later pull gives it, so a broken body never ends normally. */
  failure?: UpstreamError;
}

/** One `read()`, never rejecting; a `Failed` for a reset or for no answer within `ms`. */
function readChunk(b: Pulled) {
  const read = Effect.promise(() =>
    b.reader.read().then(
      (result) => ({ _tag: "read" as const, result }),
      (error: unknown) => readFailure(error, b.spec.secret),
    ),
  );
  return read.pipe(Effect.timeoutOrElse({ duration: b.ms, orElse: () => Effect.succeed<Failed>({ _tag: "failed", reason: "timeout", message: `timeout ${READ}` }) }));
}

/** The body's end: an error unless what arrived is what was declared. */
function ended(b: Pulled): Effect.Effect<undefined, UpstreamError> {
  if (b.length === undefined || b.total === b.length) return Effect.succeed(undefined);
  return fail(b.spec, "network", `connection failed ${READ}: ended early`);
}

/** The source's next chunk, counted; undefined when the body is complete. */
const nextChunk = Effect.fn("core.nextChunk")(function* (b: Pulled): Effect.fn.Return<Uint8Array | undefined, UpstreamError> {
  const out = yield* readChunk(b);
  // asked after the read: the scope may have closed while it was pending
  if (b.closed) return yield* fail(b.spec, "network", `connection failed ${READ}: closed`);
  if (out._tag === "failed") return yield* fail(b.spec, out.reason, out.message);
  if (out.result.done) return yield* ended(b);
  const chunk = out.result.value;
  b.total += chunk.byteLength;
  if (b.total > b.max) return yield* fail(b.spec, "refused", `response too large (over ${b.max} bytes)`);
  b.stats.bytes += chunk.byteLength;
  return chunk;
});

/** The next chunk as an `unfold` step, the secret masked; undefined ends the stream. */
const readNext = Effect.fn("core.readNext")(function* (b: Pulled): Effect.fn.Return<readonly [Uint8Array, Pulled] | undefined, UpstreamError> {
  for (;;) {
    const chunk = yield* nextChunk(b);
    if (!b.mask) return chunk && ([chunk, b] as const);
    const out = chunk ? b.mask.push(chunk) : b.mask.end();
    if (out.byteLength > 0) return [out, b] as const;
    if (!chunk) return undefined;
  }
});

/** Why the body broke off without the source saying so: kept like a failure of its own. */
function brokenOff(b: Pulled, why: string): UpstreamError {
  return new UpstreamError({ source: b.spec.source, status: 0, message: redact(`connection failed ${READ}: ${why}`, b.spec.secret), url: b.spec.url, reason: "network" });
}

function pullChunk(b: Pulled) {
  return Effect.suspend(() => (b.failure ? Effect.fail(b.failure) : readNext(b))).pipe(
    Effect.tapError((error) => Effect.sync(() => void (b.failure = error))),
    // the chunk an interrupted read would have given is lost
    Effect.onInterrupt(() => Effect.sync(() => void (b.failure ??= brokenOff(b, "interrupted")))),
  );
}

/** The single run of the body: a second one would go on where the first stopped and look like a whole document. */
function bodyStream(b: Pulled): Stream.Stream<Uint8Array, UpstreamError> {
  return Stream.suspend(() => {
    if (b.started) b.failure ??= brokenOff(b, "already read");
    b.started = true;
    return Stream.unfold(b, pullChunk);
  });
}

/** Node's decoder can end a cut body as if it were whole, so only an unencoded one is opened. */
function isEncoded(res: HttpClientResponse.HttpClientResponse): boolean {
  return !["", "identity"].includes((res.headers["content-encoding"] ?? "").trim().toLowerCase());
}

/** A reader on the body, an ended one when there is none. Its type is inferred: Node's and the DOM's readers differ. */
function readerOf(res: HttpClientResponse.HttpClientResponse) {
  return (bodyOf(res) ?? new ReadableStream<Uint8Array>({ start: (c) => c.close() })).getReader();
}

const CHUNKED_LAST = /(^|,)\s*chunked\s*$/i;

/**
 * Whether a cut connection can be told from the body's end. HTTP/2 frames the end without any header; an answer is
 * HTTP/1 for certain over `http:`, or with a `connection` header, which HTTP/2 forbids.
 */
function hasDeclaredEnd(res: HttpClientResponse.HttpClientResponse): boolean {
  if (declaredLength(res) !== undefined) return true;
  // only chunked as the last coding frames the end; any other value ends where the connection does (HTTP/2 forbids
  // the header altogether)
  const coding = res.headers["transfer-encoding"];
  if (coding !== undefined) return CHUNKED_LAST.test(coding);
  // the request of the last hop: where the answer really came from
  return res.headers.connection === undefined && new URL(res.request.url).protocol !== "http:";
}

/** Only a whole document within the cap, with an end that can be trusted, is opened. */
const checkDocument = Effect.fn("core.checkDocument")(function* (spec: RequestSpec, res: HttpClientResponse.HttpClientResponse, max: number): Effect.fn.Return<void, UpstreamError> {
  if (res.status !== 200) return yield* refuseUnread(spec, res, `HTTP ${res.status} is not a whole document`);
  if (isEncoded(res)) return yield* refuseUnread(spec, res, "response is content-encoded although identity was asked for");
  yield* refuseOversized(spec, res, max);
  if (!hasDeclaredEnd(res)) return yield* refuseUnread(spec, res, "response has no declared end (no content-length, not chunked)");
});

/** `accept-encoding: identity` unless the caller chose; an encoded answer is refused either way. */
function unencoded(spec: RequestSpec): RequestSpec {
  const chosen = Object.keys(spec.headers ?? {}).some((name) => name.toLowerCase() === "accept-encoding");
  return chosen ? spec : { ...spec, headers: { ...spec.headers, "accept-encoding": "identity" } };
}

/** `open`: the response of `request()`, its body tied to the caller's scope. */
const openBody = Effect.fn("core.openBody")(function* (ctx: Ctx, res: HttpClientResponse.HttpClientResponse, spec: RequestSpec): Effect.fn.Return<Opened, UpstreamError, Scope.Scope> {
  const settings = yield* UpstreamSettings;
  const max = spec.maxBytes ?? settings.maxBytes;
  yield* checkDocument(spec, res, max);
  const length = declaredLength(res);
  const b = yield* Effect.acquireRelease(
    Effect.sync((): Pulled => {
      const reader = readerOf(res);
      return { spec, reader, length, max, mask: byteMask(spec.secret), ms: spec.timeoutMs ?? settings.timeoutMs, stats: statFor(ctx.stats, spec.source), total: 0, closed: false, started: false };
    }),
    (open) =>
      Effect.sync(() => {
        open.closed = true;
        open.reader.cancel().catch(() => undefined);
      }),
  );
  return { contentType: redact(res.headers["content-type"] ?? "", spec.secret), length, body: bodyStream(b) };
});

function routed<A>(cache: Context.Service.Shape<typeof Cache>, spec: RequestSpec, route: CacheOption<A> | undefined, fetch: Effect.Effect<A, Errors>) {
  return route ? cache.cached({ ...route, source: spec.source }, fetch) : fetch;
}

const make = Effect.gen(function* () {
  const client = HttpClient.withScope(yield* HttpClient.HttpClient);
  const breaker = yield* Breaker;
  const cache = yield* Cache;
  const ctx: Ctx = { client, slots: new Map(), windows: new Map(), places: new Map(), stats: new Map(), pins: new Map(), chains: new Map() };
  // the response lives until the read is done: then the scope closes and the fetch is released
  function body<A>(spec: RequestSpec, consume: Consume<A>): Effect.Effect<A, Errors> {
    return Effect.scoped(run(ctx, breaker, spec, consume));
  }
  return Upstream.of({
    request: (spec) => run(ctx, breaker, spec, keep),
    open: (spec) => {
      const asked = unencoded(spec);
      return Effect.flatMap(run(ctx, breaker, asked, keep), (res) => openBody(ctx, res, asked));
    },
    json: <A>(spec: RequestSpec & { cache?: CacheOption<A> }) => {
      const s = { ...spec, headers: { accept: "application/json", ...spec.headers } };
      return routed(cache, s, spec.cache, body(s, readJson<A>));
    },
    text: (spec) => routed(cache, spec, spec.cache, body(spec, readChecked)),
    bytes: (spec) => body(spec, readBody),
    reply: (spec) => body(spec, readReply),
    read: (res, spec) => readResponse(ctx, res, spec),
    scan: (res, spec, push) => scanResponse(ctx, res, spec, push),
    stats: () => Effect.sync(() => Object.fromEntries([...ctx.stats].map(([k, v]) => [k, { ...v }]))),
    count: (spec, error) => Effect.ignore(breaker.guard(spec.breakerKey ?? spec.source, spec.source, Effect.fail(error))),
  });
});

export const upstreamLayer: Layer.Layer<Upstream, never, HttpClient.HttpClient | Breaker | Cache> = Layer.effect(Upstream, make);
