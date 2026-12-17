/**
 * HTTP for the overheid source: shared http-client (UA, retries, timeouts) plus a hint on a 401/403 from an API that
 * needs a personal key (no key is ever sent). Every URL is fetched with `publicOnly` (no private/loopback/link-local
 * targets, redirects re-checked) unless the caller marks it `trusted`: only URLs this source builds itself on a fixed
 * public host (the CKAN API, RDW Socrata) may skip the check. Caller-supplied URLs, catalog resource URLs and links
 * taken from upstream responses (OGC `next`) are never trusted.
 */
import { createHash } from "node:crypto";
import { cached } from "../../cache.ts";
import { UpstreamError } from "../../errors.ts";
import { fetchJson, fetchText, request, type RequestOptions } from "../../http-client.ts";
import { drain } from "../../lib/stream.ts";

export const SOURCE = "overheid";
/** TTLs in seconds. */
export const HOUR = 3600;
export const DAY = 24 * HOUR;
export const WEEK = 7 * DAY;

export interface GetOptions {
  /** URL built by this source on a fixed public host: skip the SSRF check. */
  trusted?: boolean;
  timeoutMs?: number;
  retries?: number;
  headers?: Record<string, string>;
  /** Statuses returned instead of thrown (CKAN answers errors with a JSON body). */
  allowStatus?: readonly number[];
}

/**
 * Hosts whose API refuses requests without a personal key → registry id (bronnen.ts). A keyed API gets its own source
 * with its own key, not a key on this source's raw tools, so a 401/403 from these hosts is expected: say so, so the
 * model looks for the keyless route instead of retrying.
 */
const KEYED_HOSTS: ReadonlyMap<string, string> = new Map([
  ["api.dataplatform.knmi.nl", "knmi"],
  ["api.kvk.nl", "kvk"],
  ["api.dnb.nl", "dnb"],
  ["api.developer.overheid.nl", "api-register"],
]);

/** Registry id of the keyed API serving this https URL (exact host or a subdomain of it), if any. */
function keyedSource(url: string): string | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  if (u.protocol !== "https:") return undefined;
  // walk up whole labels, so `sub.api.kvk.nl` matches but `evilapi.kvk.nl` and `api.kvk.nl.evil.example` don't
  let host = u.hostname.toLowerCase();
  for (;;) {
    const id = KEYED_HOSTS.get(host);
    if (id !== undefined) return id;
    const dot = host.indexOf(".");
    if (dot < 0) return undefined;
    host = host.slice(dot + 1);
  }
}

/** Hint appended to a 401/403 from a keyed API's host; "" for other hosts and statuses. */
export function keyHint(url: string, status: number): string {
  if (status !== 401 && status !== 403) return "";
  const id = keyedSource(url);
  if (id === undefined) return "";
  return (
    ` — this API needs a personal key, which dutch-data does not support (yet); look for a keyless alternative ` +
    `(downloads, dataset pages) with overheid_sources query "${id}" or overheid_route`
  );
}

function requestOptions(o: GetOptions): RequestOptions {
  return {
    source: SOURCE,
    headers: o.headers ?? {},
    publicOnly: !o.trusted,
    timeoutMs: o.timeoutMs ?? 30_000,
    retries: o.retries ?? 2,
    ...(o.allowStatus ? { allowStatus: o.allowStatus } : {}),
  };
}

async function withKeyHint<T>(url: string, p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (err) {
    if (err instanceof UpstreamError && (err.status === 401 || err.status === 403)) {
      const hint = keyHint(url, err.status);
      if (hint) throw new UpstreamError(err.source, err.status, err.message + hint, err.url);
    }
    throw err;
  }
}

/** GET JSON (uncached). */
export function getJson<T>(url: string, o: GetOptions = {}): Promise<T> {
  return withKeyHint(url, fetchJson<T>(url, requestOptions(o)));
}

/** GET text (uncached). */
export function getText(url: string, o: GetOptions = {}): Promise<string> {
  return withKeyHint(url, fetchText(url, requestOptions(o)));
}

/** GET with the body left unread (streamed CSV, size-capped reads). */
export function open(url: string, o: GetOptions = {}): Promise<Response> {
  return withKeyHint(url, request(url, requestOptions(o)));
}

/** Short stable cache key for a URL: `<kind>:<sha256 prefix>`. */
export function cacheKey(kind: string, url: string): string {
  return `${kind}:${createHash("sha256").update(url).digest("base64url").slice(0, 32)}`;
}

/** `fetcher()` cached under (kind, url) for `ttl` seconds. Store trimmed values, not whole upstream documents. */
export function cachedFor<T>(kind: string, url: string, ttl: number, fetcher: () => Promise<T>): Promise<T> {
  return cached(SOURCE, cacheKey(kind, url), ttl, fetcher);
}

/**
 * Read at most `maxBytes` of a response body. Returns the decoded text and whether it was cut off; the rest of the
 * stream is cancelled, so an oversized answer is never buffered whole.
 */
export async function readCapped(res: Response, maxBytes: number): Promise<{ text: string; bytes: number; truncated: boolean }> {
  if (!res.body) return { text: "", bytes: 0, truncated: false };
  const d = await drain(res.body, maxBytes);
  const all = Buffer.concat(d.chunks, d.size);
  const kept = d.over ? all.subarray(0, maxBytes) : all;
  // TextDecoder, not Buffer#toString: it drops a leading BOM; a multi-byte character cut at the limit becomes U+FFFD
  return { text: new TextDecoder("utf-8").decode(kept), bytes: kept.byteLength, truncated: d.over };
}
