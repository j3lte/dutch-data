/**
 * fetch wrapper used by every source: User-Agent, timeout, retry with exponential backoff (network errors, 429,
 * 5xx, body-read failures; honours Retry-After), optional per-source throttle, optional cache routing, typed
 * UpstreamError. Refusals (invalid URL, bad redirect, SSRF, oversized body, full throttle queue) are never retried.
 * `publicOnly` guards tools that fetch caller-supplied URLs (SSRF, see net/public-url.ts): http(s) only, no
 * private/loopback/link-local targets, redirects re-checked per hop.
 */
import { cached, type CachedOptions } from "./cache.ts";
import { UpstreamError } from "./errors.ts";
import { parseJson } from "./lib/json.ts";
import { drain, type Drained } from "./lib/stream.ts";
import { log, logEnabled } from "./log.ts";
import { checkPublicUrl } from "./net/public-url.ts";
import { USER_AGENT } from "./version.ts";

export interface RequestOptions {
  /** Source id: error attribution, stats, cache file. */
  source: string;
  method?: "GET" | "POST" | "HEAD";
  headers?: Record<string, string>;
  body?: string;
  /** Default 15 000 ms per attempt. */
  timeoutMs?: number;
  /** Retries after the first attempt. Default 3. */
  retries?: number;
  throttle?: Throttle;
  /** Refuse non-public targets (caller-supplied URLs). */
  publicOnly?: boolean;
  /** Status codes that are returned instead of thrown (e.g. 404 handled by the caller). */
  allowStatus?: readonly number[];
  /** Refuse response bodies larger than this (fetchJson/fetchText). Default httpDefaults.maxBytes (64 MB). */
  maxBytes?: number;
}

export interface CacheRoute<T> extends CachedOptions<T> {
  key: string;
  /** Seconds. */
  ttl: number;
}

export interface HttpStats {
  calls: number;
  bytes: number;
  retries: number;
}

/** Tunables; tests shrink the backoff. */
export const httpDefaults = {
  timeoutMs: 15_000,
  retries: 3,
  backoffMs: 500,
  maxRetryAfterMs: 30_000,
  maxRedirects: 5,
  maxBytes: 64 * 1024 * 1024,
  /** A throttled request that would wait longer than this for its slot fails instead of queueing. */
  maxQueueWaitMs: 30_000,
};

/** How much of an error response body is read for the error message. */
const ERROR_BODY_BYTES = 4096;

/**
 * A failure while reading a response body after the headers arrived (timeout, connection reset). Retryable,
 * unlike the other UpstreamErrors readBytes throws (an oversized body).
 */
class BodyReadError extends UpstreamError {}

const stats = new Map<string, HttpStats>();

export function httpStats(): Record<string, HttpStats> {
  return Object.fromEntries(stats);
}

export function resetHttpStats(): void {
  stats.clear();
}

function statFor(source: string): HttpStats {
  let s = stats.get(source);
  if (!s) {
    s = { calls: 0, bytes: 0, retries: 0 };
    stats.set(source, s);
  }
  return s;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Minimum spacing between request starts: `perSecond` requests per second, O(1) per call. A caller whose slot is
 * more than httpDefaults.maxQueueWaitMs away fails fast (UpstreamError) and reserves nothing: an unbounded queue
 * would only turn a burst into timeouts minutes later.
 */
export class Throttle {
  private next = 0;
  private readonly interval: number;

  constructor(perSecond: number) {
    this.interval = 1000 / perSecond;
  }

  async run<T>(fn: () => Promise<T>, source = "http"): Promise<T> {
    const now = Date.now();
    const start = Math.max(now, this.next);
    const wait = start - now;
    if (wait > httpDefaults.maxQueueWaitMs)
      throw new UpstreamError(source, 0, `too many queued requests (next slot in ${Math.ceil(wait / 1000)} s); try again later`);
    this.next = start + this.interval;
    if (wait > 0) await sleep(wait);
    return fn();
  }
}

function retryAfterMs(res: Response): number | undefined {
  const h = res.headers.get("retry-after");
  if (!h) return undefined;
  if (/^\d+$/.test(h)) return Number(h) * 1000;
  const at = Date.parse(h);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

// ---------- core ----------

/** Headers that may follow a redirect to another origin; everything else (API keys, auth) is dropped. */
const CROSS_ORIGIN_SAFE = new Set(["user-agent", "accept", "accept-language"]);

/** A malformed URL or a non-http(s) scheme is a refusal: retrying can't fix it. */
function checkTarget(url: string, source: string): void {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new UpstreamError(source, 0, "not a valid URL", url);
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new UpstreamError(source, 0, `only http(s) URLs are supported, got ${u.protocol}`, url);
}

/** One request of a redirect chain. */
interface Hop {
  url: string;
  method: string;
  body: string | undefined;
  headers: Record<string, string>;
}

/** What one exchange carries across its tries. */
interface Exchange {
  /** The URL the caller asked for: errors are attributed to it, whatever hop failed. */
  url: string;
  o: RequestOptions;
  first: Hop;
  retries: number;
  timeoutMs: number;
  stats: HttpStats;
}

function hopInit(hop: Hop, signal: AbortSignal): RequestInit {
  const init: RequestInit = { method: hop.method, headers: hop.headers, signal, redirect: "manual" };
  if (hop.body !== undefined) init.body = hop.body;
  return init;
}

/** The Location of a 3xx response; null when `res` is the final response. */
function redirectLocation(res: Response): string | null {
  return res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
}

function crossOriginHeaders(headers: Record<string, string>): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const k in headers) if (CROSS_ORIGIN_SAFE.has(k.toLowerCase())) kept[k] = headers[k] as string;
  return kept;
}

/**
 * The hop a redirect leads to: caller headers (API keys) never reach another origin, 303 (and 301/302 after POST)
 * continue as GET without body. An invalid Location or a non-http(s) target is a refusal, never retried.
 */
function redirectHop(hop: Hop, status: number, location: string, x: Exchange): Hop {
  let next: URL;
  try {
    next = new URL(location, hop.url);
  } catch {
    throw new UpstreamError(x.o.source, status, "redirect with an invalid Location header", x.url);
  }
  if (next.protocol !== "https:" && next.protocol !== "http:")
    throw new UpstreamError(x.o.source, status, `redirect to an unsupported scheme (${next.protocol})`, x.url);
  const headers = next.origin === new URL(hop.url).origin ? hop.headers : crossOriginHeaders(hop.headers);
  const asGet = status === 303 || ((status === 301 || status === 302) && hop.method === "POST");
  return asGet ? { url: next.toString(), method: "GET", body: undefined, headers } : { ...hop, url: next.toString(), headers };
}

/**
 * One fetch, following redirects by hand (see redirectHop); with publicOnly every hop is checked. The timeout starts
 * here, after any throttle wait, and covers all hops, the DNS checks and (through fetch's signal) reading the body.
 */
async function attempt(x: Exchange): Promise<Response> {
  const signal = AbortSignal.timeout(x.timeoutMs);
  let hop = x.first;
  for (let n = 0; n <= httpDefaults.maxRedirects; n++) {
    if (x.o.publicOnly) await checkPublicUrl(hop.url, x.o.source, signal);
    const res = await fetch(hop.url, hopInit(hop, signal));
    const location = redirectLocation(res);
    if (!location) return res;
    await res.body?.cancel().catch(() => undefined);
    hop = redirectHop(hop, res.status, location, x);
  }
  throw new UpstreamError(x.o.source, 0, "too many redirects", x.url);
}

/** The first ERROR_BODY_BYTES of an error response, for the message; never the whole (maybe endless) body. */
async function errorText(res: Response): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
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
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks, size).subarray(0, ERROR_BODY_BYTES).toString("utf8");
}

/** One try: the response, or why there is none (network error, timeout). Refusals (UpstreamError) are thrown. */
async function send(x: Exchange): Promise<{ res?: Response; failure: string }> {
  const { o } = x;
  try {
    x.stats.calls++;
    if (logEnabled("debug")) log.debug("http", { source: o.source, method: x.first.method, url: x.url });
    const res = await (o.throttle ? o.throttle.run(() => attempt(x), o.source) : attempt(x));
    return { res, failure: "" };
  } catch (err) {
    if (err instanceof UpstreamError) throw err;
    const e = err as Error;
    return { failure: e.name === "TimeoutError" || e.name === "AbortError" ? `timeout after ${x.timeoutMs} ms` : e.message || String(e) };
  }
}

type Consumed<T> = { done: true; value: T } | { done: false; failure: string };

/** Run `consume`. A body-read failure is returned (retried like a network error); anything else is thrown. */
async function consumeOnce<T>(res: Response, consume: (res: Response) => Promise<T>): Promise<Consumed<T>> {
  try {
    return { done: true, value: await consume(res) };
  } catch (err) {
    if (!(err instanceof BodyReadError)) throw err;
    return { done: false, failure: err.message };
  }
}

/** The error a failed exchange ends with, quoting the start of the error body. */
async function finalError(x: Exchange, res: Response | undefined, status: number, failure: string): Promise<UpstreamError> {
  let detail = failure;
  if (res) {
    const text = await errorText(res);
    if (text) detail += `: ${text.slice(0, 300).replace(/\s+/g, " ")}`;
  }
  return new UpstreamError(x.o.source, status, detail, x.url);
}

/**
 * After failed try `i`: throw the final error when the failure is not retryable or no retries are left, else wait
 * (Retry-After, capped at httpDefaults.maxRetryAfterMs; otherwise exponential backoff with jitter).
 */
async function backoffOrThrow(x: Exchange, res: Response | undefined, failure: string, i: number): Promise<void> {
  const status = res?.status ?? 0;
  const retryable = res === undefined || isRetryableStatus(status);
  if (!retryable || i >= x.retries) throw await finalError(x, res, status, failure);
  const after = res ? retryAfterMs(res) : undefined;
  await res?.body?.cancel().catch(() => undefined);
  if (after !== undefined && after > httpDefaults.maxRetryAfterMs)
    throw new UpstreamError(x.o.source, status, `rate limited; retry after ${Math.round(after / 1000)} s`, x.url);
  x.stats.retries++;
  await sleep(after ?? httpDefaults.backoffMs * 2 ** i * (0.75 + Math.random() * 0.5));
}

/**
 * The retry loop behind request(), fetchJson() and fetchText(): network errors, 429/5xx and body-read failures in
 * `consume` retry the whole exchange; UpstreamErrors from the guards (invalid URL, SSRF, redirects, throttle queue)
 * and from `consume` (oversized body, invalid JSON) are thrown at once.
 */
async function exchange<T>(url: string, o: RequestOptions, consume: (res: Response) => Promise<T>): Promise<T> {
  checkTarget(url, o.source);
  const retries = o.retries ?? httpDefaults.retries;
  const timeoutMs = o.timeoutMs ?? httpDefaults.timeoutMs;
  const headers: Record<string, string> = { "user-agent": USER_AGENT, ...o.headers };
  const first: Hop = { url, method: o.method ?? "GET", body: o.body, headers };
  const x: Exchange = { url, o, first, retries, timeoutMs, stats: statFor(o.source) };
  for (let i = 0; ; i++) {
    let { res, failure } = await send(x);
    if (res && (res.ok || o.allowStatus?.includes(res.status))) {
      const read = await consumeOnce(res, consume);
      if (read.done) return read.value;
      failure = read.failure;
      res = undefined; // no usable response: retry like a network error
    } else if (res) {
      failure = `${res.status} ${res.statusText}`.trim();
    }
    await backoffOrThrow(x, res, failure, i);
  }
}

/** One HTTP exchange with retries. Throws UpstreamError on failure; the body is left unread. */
export function request(url: string, o: RequestOptions): Promise<Response> {
  return exchange(url, o, async (res) => res);
}

/** A body-read failure (timeout, reset) as a retryable UpstreamError with status 0 (no usable response). */
function readFailure(err: unknown, source: string, url: string): BodyReadError {
  const e = err as { name?: unknown; message?: unknown } | undefined;
  if (e?.name === "TimeoutError" || e?.name === "AbortError")
    return new BodyReadError(source, 0, "timeout while reading the response body", url || undefined);
  const why = typeof e?.message === "string" && e.message ? `: ${e.message.slice(0, 200)}` : "";
  return new BodyReadError(source, 0, `connection failed while reading the response body${why}`, url || undefined);
}

/** The body as one Buffer, refusing more than `maxBytes` (streamed: an oversized body is never buffered whole). */
async function collect(res: Response, o: RequestOptions): Promise<Buffer> {
  const max = o.maxBytes ?? httpDefaults.maxBytes;
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > max) {
    await res.body?.cancel().catch(() => undefined);
    throw new UpstreamError(o.source, res.status, `response too large (${declared} bytes, limit ${max})`, res.url);
  }
  if (!res.body) return Buffer.alloc(0);
  let d: Drained;
  try {
    d = await drain(res.body, max);
  } catch (err) {
    throw readFailure(err, o.source, res.url);
  }
  if (d.over) throw new UpstreamError(o.source, res.status, `response too large (over ${max} bytes)`, res.url);
  statFor(o.source).bytes += d.size;
  const only = d.chunks.length === 1 ? d.chunks[0] : undefined;
  // a single chunk is wrapped, not copied
  return only ? Buffer.from(only.buffer, only.byteOffset, only.byteLength) : Buffer.concat(d.chunks, d.size);
}

/**
 * Read a body as bytes, refusing more than `maxBytes`. A failure mid-body (timeout, reset) is an UpstreamError
 * with status 0.
 */
export function readBytes(res: Response, o: RequestOptions): Promise<Uint8Array> {
  return collect(res, o);
}

/** Read a body as UTF-8 text with the same size cap, errors and stats as readBytes. */
export async function readText(res: Response, o: RequestOptions): Promise<string> {
  return (await collect(res, o)).toString("utf8");
}

/** True for the UpstreamError readBytes/readText throw on an oversized body. */
export function isTooLarge(err: unknown): boolean {
  return err instanceof UpstreamError && err.message.startsWith("response too large");
}

/**
 * GET (or POST) a URL and parse JSON. With `cache`, served from / stored in the source's cache. A body-read
 * failure retries the whole request.
 */
export async function fetchJson<T>(url: string, o: RequestOptions & { cache?: CacheRoute<T> }): Promise<T> {
  const ro: RequestOptions = { ...o, headers: { accept: "application/json", ...o.headers } };
  async function run(): Promise<T> {
    return exchange(url, ro, async (res) => {
      return parseJson<T>(await readText(res, o), url, o.source, res.status);
    });
  }
  if (!o.cache) return run();
  return cached(o.source, o.cache.key, o.cache.ttl, run, o.cache);
}

/**
 * GET (or POST) a URL as text (XML, CSV, HTML). With `cache`, served from / stored in the source's cache. A
 * body-read failure retries the whole request.
 */
export async function fetchText(url: string, o: RequestOptions & { cache?: CacheRoute<string> }): Promise<string> {
  function run(): Promise<string> {
    return exchange(url, o, (res) => readText(res, o));
  }
  if (!o.cache) return run();
  return cached(o.source, o.cache.key, o.cache.ttl, run, o.cache);
}
