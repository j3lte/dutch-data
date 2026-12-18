/**
 * Pure request guards of the HTTP MCP server (moved from src/mcp/http.ts): bearer check, Origin allow-list, client key
 * behind trusted proxies, token buckets, tool-call counting for batches. No I/O and no Effect: src/app/http/server.ts
 * wires them into router middleware.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import type { Config } from "../../core/config.ts";

export const MAX_BODY = 4 * 1024 * 1024;
/** JSON-RPC messages per batch (2025-03-26 clients may batch; later revisions dropped batching). */
export const MAX_BATCH = 20;
/**
 * Failed bearer attempts per client and minute; past that further failures get 429 instead of 401. The right token
 * always passes: behind a proxy without TRUST_PROXY every client shares the proxy's address, and a lockout that held
 * back the right token too would let anyone lock everyone out. Guessing is kept impractical by the token length
 * (serve refuses an AUTH_TOKEN under 16 characters), not by this throttle.
 */
export const AUTH_FAILURES_PER_MIN = 10;
const BUCKET_SWEEP_AT = 10_000;
/** Tool names are logged only in this shape: anything else is client-supplied text that could forge log fields. */
const TOOL_NAME = /^[a-z0-9_]{1,64}$/;

interface Bucket {
  tokens: number;
  at: number;
}

export interface Buckets {
  /** Take `n` tokens for `key`. Returns 0, or the seconds until `n` tokens are available (then nothing is taken). */
  take(key: string, n: number, now: number): number;
  /** Seconds until `key` has a token (0: now), without taking one or creating a bucket. */
  wait(key: string, now: number): number;
}

export function digest(s: string): Buffer {
  return createHash("sha256").update(s).digest();
}

/** Constant-time bearer check of an Authorization header (hashing first makes the comparison length-independent). */
export function authorized(header: string | undefined, expected: Buffer): boolean {
  const m = /^Bearer\s+(.+)$/i.exec(header ?? "");
  if (!m?.[1]) return false;
  return timingSafeEqual(digest(m[1].trim()), expected);
}

export function originAllowed(origin: string, allowed: readonly string[]): boolean {
  if (allowed[0] === "*") return true;
  let normalised: string;
  try {
    normalised = new URL(origin).origin;
  } catch {
    return false;
  }
  return allowed.includes(normalised); // allow-list is a handful of entries
}

/** The rate-limit key: the peer address, or with TRUST_PROXY the X-Forwarded-For entry our proxies wrote. */
export function clientKey(forwardedFor: string | undefined, ip: string, config: Pick<Config, "trustProxy" | "trustedProxyHops">): string {
  if (!config.trustProxy || !forwardedFor) return ip;
  // each proxy appends the address it saw, so only the rightmost `trustedProxyHops` entries were written by proxies
  // we run; anything left of them is whatever the client sent. With fewer entries than hops the leftmost one was
  // still written by one of ours.
  const parts = forwardedFor.split(",");
  const entry = parts[Math.max(0, parts.length - config.trustedProxyHops)]?.trim();
  return entry || ip;
}

/**
 * Token buckets per client key: capacity = per-minute limit, refilled continuously. 0 disables the limit.
 * Buckets that have refilled completely carry no state and are swept once the map is large.
 */
export function tokenBuckets(perMinute: number): Buckets {
  const rate = perMinute / 60_000;
  const buckets = new Map<string, Bucket>();
  let lastSweep = 0;

  function refilled(b: Bucket, now: number): number {
    return Math.min(perMinute, b.tokens + (now - b.at) * rate);
  }

  function secondsUntil(tokens: number, n: number): number {
    return Math.max(1, Math.ceil((n - tokens) / rate / 1000));
  }

  return {
    take(key, n, now) {
      if (perMinute === 0) return 0;
      let b = buckets.get(key);
      if (!b) {
        if (buckets.size >= BUCKET_SWEEP_AT && now - lastSweep > 60_000) {
          // at most once a minute, so many active clients don't turn every new key into a full scan
          lastSweep = now;
          for (const [k, v] of buckets) if (refilled(v, now) >= perMinute) buckets.delete(k);
        }
        b = { tokens: perMinute, at: now };
        buckets.set(key, b);
      }
      b.tokens = refilled(b, now);
      b.at = now;
      if (b.tokens >= n) {
        b.tokens -= n;
        return 0;
      }
      return secondsUntil(b.tokens, n);
    },
    wait(key, now) {
      if (perMinute === 0) return 0;
      const b = buckets.get(key);
      if (!b) return 0;
      const tokens = refilled(b, now);
      return tokens >= 1 ? 0 : secondsUntil(tokens, 1);
    },
  };
}

/** The tools/call messages of a message or batch: their count (rate limit) and names (request log line). */
export function toolCalls(body: unknown): { count: number; names: string | undefined } {
  const msgs: unknown[] = Array.isArray(body) ? body : [body];
  const names: string[] = [];
  for (const m of msgs) {
    const msg = m as { method?: unknown; params?: { name?: unknown } } | null | undefined;
    if (msg?.method !== "tools/call") continue;
    const name = msg.params?.name;
    names.push(typeof name === "string" && TOOL_NAME.test(name) ? name : "<invalid>");
  }
  return { count: names.length, names: names.length ? names.join(",") : undefined };
}

/** True for a HOST only this machine can reach (127.0.0.0/8, ::1, localhost). */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h === "::1") return true;
  return isIP(h) === 4 && h.startsWith("127.");
}
