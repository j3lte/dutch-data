/**
 * Upstream: every HTTP call a source makes (spec "A tool call", step 3), on Effect `HttpClient`:
 *
 * - User-Agent on every request; tracing headers are never sent upstream.
 * - Optional per-key throttle (`throttle.ts`), waited for before the attempt's timeout starts.
 * - Per attempt the route's timeout (default `UpstreamSettings.timeoutMs`) capped by `attemptBudget`: an attempt the
 *   deadline cuts short fails `reason: "deadline"` (no retry, the time is gone), so `Cache` can fall back to stale
 *   data. A full route timeout fails `reason: "timeout"` and is retried.
 * - Retries on network errors, timeouts, 429 and 5xx: backoff `backoffMs × 2^i × [0.75, 1.25)`, or `Retry-After`
 *   (seconds or HTTP date) up to `maxRetryAfterMs`; a longer one fails at once. A wait that would end past the
 *   deadline's margin is not started (`reason: "deadline"`).
 * - The whole exchange, retries included, runs inside the source's `Breaker`.
 *
 * Interruption reaches the fetch (its abort signal), backoff sleeps and throttle waits. `request` hands back the
 * response with its body unread: it stays open until the caller's `Scope` closes.
 *
 * Task 11 adds redirects by hand, the SSRF guard, body caps and body-read retries to `json`, `text` and `bytes`.
 */
import { Clock, Context, Effect, Layer, Option, Random } from "effect";
import type { Scope } from "effect";
import { HttpBody, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import type { HttpClientError } from "effect/http";
import { USER_AGENT } from "../../version.ts";
import { Breaker } from "../breaker.ts";
import { Cache, type CacheRoute } from "../cache/cache.ts";
import { attemptBudget, fitsBudget } from "../deadline.ts";
import { SourceUnavailable, UpstreamError, type UpstreamReason } from "../errors.ts";
import { UpstreamSettings } from "./settings.ts";
import { throttleWait, type Slots, type ThrottleSpec } from "./throttle.ts";

export interface RequestSpec {
  /** Source id: error attribution, stats, breaker key by default. */
  source: string;
  url: string;
  method?: "GET" | "POST" | "HEAD";
  headers?: Record<string, string>;
  body?: string;
  /** Per attempt, before the deadline cap. Default `UpstreamSettings.timeoutMs`. */
  timeoutMs?: number;
  /** Retries after the first attempt. Default `UpstreamSettings.retries`. */
  retries?: number;
  throttle?: ThrottleSpec;
  /** Refuse non-public targets (caller-supplied URLs). Task 11. */
  publicOnly?: boolean;
  /** Status codes returned instead of failed (e.g. a 404 the caller handles). */
  allowStatus?: readonly number[];
  /** Refuse bodies larger than this. Default `UpstreamSettings.maxBytes`. Task 11. */
  maxBytes?: number;
  /** Breaker key; default `source`. */
  breakerKey?: string;
}

export type CacheOption<A> = Omit<CacheRoute<A>, "source">;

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
    stats(): Effect.Effect<Record<string, HttpStats>>;
  }
>()("dutch-data/Upstream") {}

/** How much of an error response body is read for the error message. */
const ERROR_BODY_BYTES = 4096;

const NO_TIME = "no time left within the tool's deadline";

/** State of one `Upstream` instance. */
interface Ctx {
  client: HttpClient.HttpClient.With<HttpClientError.HttpClientError, Scope.Scope>;
  slots: Slots;
  stats: Map<string, HttpStats>;
}

/** What one exchange carries across its tries. */
interface Exchange {
  spec: RequestSpec;
  request: HttpClientRequest.HttpClientRequest;
  routeMs: number;
  retries: number;
  stats: HttpStats;
}

/** One try's outcome: a response (any status), or why there is none. Refusals and deadline cut-offs fail instead. */
type Outcome =
  | { _tag: "response"; res: HttpClientResponse.HttpClientResponse }
  | { _tag: "failed"; reason: "network" | "timeout"; message: string };

function fail(spec: RequestSpec, reason: UpstreamReason, message: string, status = 0): Effect.Effect<never, UpstreamError> {
  return Effect.fail(new UpstreamError({ source: spec.source, status, message, url: spec.url, reason }));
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

function buildRequest(spec: RequestSpec): HttpClientRequest.HttpClientRequest {
  let req = HttpClientRequest.make(spec.method ?? "GET")(spec.url);
  // the caller's headers (set after the body) decide the content type, as with plain fetch
  if (spec.body !== undefined) req = HttpClientRequest.setBody(req, HttpBody.text(spec.body, "text/plain;charset=UTF-8"));
  return HttpClientRequest.setHeaders(req, { "user-agent": USER_AGENT, ...spec.headers });
}

/** The fetch error's own message, as the old client reported it. */
function transportMessage(e: HttpClientError.HttpClientError): Outcome {
  const cause: unknown = "cause" in e.reason ? e.reason.cause : undefined;
  const err = cause instanceof Error ? cause : undefined;
  if (err?.name === "TimeoutError" || err?.name === "AbortError") return { _tag: "failed", reason: "timeout", message: "timeout" };
  return { _tag: "failed", reason: "network", message: err?.message || String(cause ?? e.message) };
}

/** One try: throttle slot, deadline-capped budget, send. */
function attempt(ctx: Ctx, x: Exchange): Effect.Effect<Outcome, UpstreamError, Scope.Scope> {
  return Effect.gen(function* () {
    const { spec } = x;
    if (spec.throttle) yield* throttleWait(ctx.slots, spec.throttle, spec.source, spec.url);
    const budget = yield* attemptBudget(x.routeMs);
    if (budget === undefined) return yield* fail(spec, "deadline", NO_TIME);
    x.stats.calls++;
    yield* Effect.logDebug("http").pipe(Effect.annotateLogs({ source: spec.source, method: x.request.method, url: spec.url }));
    const send = ctx.client.execute(x.request).pipe(
      Effect.map((res): Outcome => ({ _tag: "response", res })),
      Effect.catchTag("HttpClientError", (e) => Effect.succeed(transportMessage(e))),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    );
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
}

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

/** The first ERROR_BODY_BYTES of an error body, for the message; never the whole (maybe endless) body. */
async function readErrorText(web: Response, signal: AbortSignal): Promise<string> {
  if (!web.body) return "";
  const reader = web.body.getReader();
  const stop = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener("abort", stop, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < ERROR_BODY_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
  } catch {
    // what arrived is enough for a message
  } finally {
    signal.removeEventListener("abort", stop);
    stop();
  }
  return Buffer.concat(chunks, size).subarray(0, ERROR_BODY_BYTES).toString("utf8");
}

/** `<status> <statusText>: <first 300 chars of the body>`; the body read is bounded by what the deadline leaves. */
function statusMessage(x: Exchange, res: HttpClientResponse.HttpClientResponse): Effect.Effect<string> {
  return Effect.gen(function* () {
    const web = webOf(res);
    const head = `${res.status} ${web?.statusText ?? ""}`.trim();
    const budget = yield* attemptBudget(x.routeMs);
    if (!web || budget === undefined) return head;
    const read = Effect.promise((signal) => readErrorText(web, signal));
    const body = yield* read.pipe(Effect.timeoutOrElse({ duration: budget, orElse: () => Effect.succeed("") }));
    return body ? `${head}: ${body.slice(0, 300).replace(/\s+/g, " ")}` : head;
  });
}

/** The error a failed exchange ends with. */
function finalError(x: Exchange, out: Outcome): Effect.Effect<never, UpstreamError> {
  return Effect.gen(function* () {
    if (out._tag === "failed") return yield* fail(x.spec, out.reason, out.message);
    return yield* fail(x.spec, "status", yield* statusMessage(x, out.res), out.res.status);
  });
}

/** `Retry-After` in ms: seconds or an HTTP date (relative to the Effect clock). */
export function retryAfterMs(header: string | undefined, now: number): number | undefined {
  if (!header) return undefined;
  if (/^\d+$/.test(header)) return Number(header) * 1000;
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function outcomeText(out: Outcome): string {
  return out._tag === "failed" ? out.message : `${out.res.status}`;
}

/** After failed try `i`: fail when it is final, else wait (Retry-After or backoff) if the deadline allows it. */
function backoffOrFail(x: Exchange, out: Outcome, i: number): Effect.Effect<void, UpstreamError> {
  return Effect.gen(function* () {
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
    yield* Effect.sleep(wait);
  });
}

function accepted(spec: RequestSpec, out: Outcome): HttpClientResponse.HttpClientResponse | undefined {
  if (out._tag !== "response") return undefined;
  const { status } = out.res;
  return (status >= 200 && status < 300) || spec.allowStatus?.includes(status) ? out.res : undefined;
}

/** The retry loop. */
function exchange(ctx: Ctx, x: Exchange): Effect.Effect<HttpClientResponse.HttpClientResponse, UpstreamError, Scope.Scope> {
  return Effect.gen(function* () {
    for (let i = 0; ; i++) {
      const out = yield* attempt(ctx, x);
      const res = accepted(x.spec, out);
      if (res) return res;
      yield* backoffOrFail(x, out, i);
    }
  });
}

function request(ctx: Ctx, breaker: Context.Service.Shape<typeof Breaker>, spec: RequestSpec) {
  return Effect.gen(function* () {
    const problem = targetProblem(spec.url);
    if (problem) return yield* fail(spec, "refused", problem);
    const settings = yield* UpstreamSettings;
    const x: Exchange = {
      spec,
      request: buildRequest(spec),
      routeMs: spec.timeoutMs ?? settings.timeoutMs,
      retries: spec.retries ?? settings.retries,
      stats: statFor(ctx.stats, spec.source),
    };
    return yield* breaker.guard(spec.breakerKey ?? spec.source, spec.source, exchange(ctx, x));
  });
}

/** The body as bytes. Task 11 replaces this with the streamed, capped read. */
function readAll(ctx: Ctx, spec: RequestSpec, res: HttpClientResponse.HttpClientResponse): Effect.Effect<Uint8Array, UpstreamError> {
  return res.arrayBuffer.pipe(
    Effect.map((buf) => {
      statFor(ctx.stats, spec.source).bytes += buf.byteLength;
      return new Uint8Array(buf);
    }),
    Effect.catchTag("HttpClientError", () => fail(spec, "network", "connection failed while reading the response body", res.status)),
  );
}

function fetchBytes(ctx: Ctx, breaker: Context.Service.Shape<typeof Breaker>, spec: RequestSpec): Effect.Effect<Uint8Array, Errors> {
  return Effect.scoped(request(ctx, breaker, spec).pipe(Effect.flatMap((res) => readAll(ctx, spec, res))));
}

const decoder = new TextDecoder();

function parseJson<A>(spec: RequestSpec, text: string): Effect.Effect<A, UpstreamError> {
  return Effect.try({
    // a route's JSON is the caller's A; validation is the route's job (CacheRoute.valid, Schema in the tool)
    try: () => JSON.parse(text) as A,
    catch: () => new UpstreamError({ source: spec.source, status: 0, message: `invalid JSON from ${new URL(spec.url).host}`, url: spec.url, reason: "refused" }),
  });
}

function routed<A>(cache: Context.Service.Shape<typeof Cache>, spec: RequestSpec, route: CacheOption<A> | undefined, fetch: Effect.Effect<A, Errors>) {
  return route ? cache.cached({ ...route, source: spec.source }, fetch) : fetch;
}

const make = Effect.gen(function* () {
  const client = HttpClient.withScope(yield* HttpClient.HttpClient);
  const breaker = yield* Breaker;
  const cache = yield* Cache;
  const ctx: Ctx = { client, slots: new Map(), stats: new Map() };
  const text = (spec: RequestSpec) => fetchBytes(ctx, breaker, spec).pipe(Effect.map((b) => decoder.decode(b)));
  return Upstream.of({
    request: (spec) => request(ctx, breaker, spec),
    json: <A>(spec: RequestSpec & { cache?: CacheOption<A> }) => {
      const s = { ...spec, headers: { accept: "application/json", ...spec.headers } };
      return routed(cache, s, spec.cache, text(s).pipe(Effect.flatMap((t) => parseJson<A>(s, t))));
    },
    text: (spec) => routed(cache, spec, spec.cache, text(spec)),
    bytes: (spec) => fetchBytes(ctx, breaker, spec),
    stats: () => Effect.sync(() => Object.fromEntries([...ctx.stats].map(([k, v]) => [k, { ...v }]))),
  });
});

export const upstreamLayer: Layer.Layer<Upstream, never, HttpClient.HttpClient | Breaker | Cache> = Layer.effect(Upstream, make);
