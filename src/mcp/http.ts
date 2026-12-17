/**
 * Runtime-agnostic stateless Streamable HTTP MCP endpoint: handle(Request, clientIp) → Response.
 * src/runtime/serve-bun.ts and serve-node.ts wire it into a listener.
 *
 * Order: /healthz → path → Origin allow-list (DNS-rebinding protection) → bearer auth (failed attempts throttled per
 * client) → per-client rate limit (one token per request, plus one per extra tools/call in a JSON-RPC batch) → MCP.
 * MCP is served by the SDK's createMcpHandler: a fresh McpServer per request (2026-07-28 revision, plus stateless
 * serving for 2025-era clients). One log line per request; never tokens or bodies.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { createMcpHandler, type McpHttpHandler } from "@modelcontextprotocol/server";
import { getConfig, type Config } from "../config.ts";
import { drain } from "../lib/stream.ts";
import { log } from "../log.ts";
import { createServer } from "./server.ts";

const MAX_BODY = 4 * 1024 * 1024;
/** JSON-RPC messages per batch (2025-03-26 clients may batch; later revisions dropped batching). */
const MAX_BATCH = 20;
/**
 * Failed bearer attempts per client and minute; past that further failures get 429 instead of 401. The right token
 * always passes: behind a proxy without TRUST_PROXY every client shares the proxy's address, and a lockout that held
 * back the right token too would let anyone lock everyone out. Guessing is kept impractical by the token length
 * (serve refuses an AUTH_TOKEN under 16 characters), not by this throttle.
 */
const AUTH_FAILURES_PER_MIN = 10;
const BUCKET_SWEEP_AT = 10_000;
/** Tool names are logged only in this shape: anything else is client-supplied text that could forge log fields. */
const TOOL_NAME = /^[a-z0-9_]{1,64}$/;

interface Bucket {
  tokens: number;
  at: number;
}

interface Buckets {
  /** Take `n` tokens for `key`. Returns 0, or the seconds until `n` tokens are available (then nothing is taken). */
  take(key: string, n: number, now: number): number;
  /** Seconds until `key` has a token (0: now), without taking one or creating a bucket. */
  wait(key: string, now: number): number;
}

export interface HttpHandler {
  handle(req: Request, clientIp: string): Promise<Response>;
  close(): Promise<void>;
}

function text(status: number, body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8", ...headers } });
}

function digest(s: string): Buffer {
  return createHash("sha256").update(s).digest();
}

/** Constant-time bearer check (hashing first makes the comparison length-independent). */
function authorized(req: Request, expected: Buffer): boolean {
  const header = req.headers.get("authorization") ?? "";
  const m = /^Bearer\s+(.+)$/i.exec(header);
  if (!m?.[1]) return false;
  return timingSafeEqual(digest(m[1].trim()), expected);
}

function originAllowed(origin: string, allowed: readonly string[]): boolean {
  if (allowed[0] === "*") return true;
  let normalised: string;
  try {
    normalised = new URL(origin).origin;
  } catch {
    return false;
  }
  return allowed.includes(normalised); // allow-list is a handful of entries
}

function clientKey(req: Request, ip: string, config: Config): string {
  if (!config.trustProxy) return ip;
  const fwd = req.headers.get("x-forwarded-for");
  if (!fwd) return ip;
  // each proxy appends the address it saw, so only the rightmost `trustedProxyHops` entries were written by proxies
  // we run; anything left of them is whatever the client sent. With fewer entries than hops the leftmost one was
  // still written by one of ours.
  const parts = fwd.split(",");
  const entry = parts[Math.max(0, parts.length - config.trustedProxyHops)]?.trim();
  return entry || ip;
}

/**
 * Token buckets per client key: capacity = per-minute limit, refilled continuously. 0 disables the limit.
 * Buckets that have refilled completely carry no state and are swept once the map is large.
 */
function tokenBuckets(perMinute: number): Buckets {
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

function jsonRpcError(status: number, code: number, message: string): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code, message } }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Read at most MAX_BODY bytes; undefined when over the limit. */
async function readBody(req: Request): Promise<string | undefined> {
  const len = Number(req.headers.get("content-length") ?? "0");
  if (len > MAX_BODY) return undefined;
  if (!req.body) return "";
  const d = await drain(req.body, MAX_BODY);
  if (d.over) return undefined;
  return Buffer.concat(d.chunks, d.size).toString("utf8");
}

/** The tools/call messages of a message or batch: their count (rate limit) and names (request log line). */
function toolCalls(body: unknown): { count: number; names: string | undefined } {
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

/** What the request steps share: config, the MCP handler, the expected token digest and the rate-limit buckets. */
interface Gate {
  config: Config;
  mcp: McpHttpHandler;
  expectedToken: Buffer | undefined;
  requests: Buckets;
  authFailures: Buckets;
}

/** Fields of the request log line that only routing knows. */
interface RequestInfo {
  tool?: string;
}

function healthz(req: Request): Response {
  return req.method === "GET" || req.method === "HEAD" ? text(200, "ok") : text(405, "method not allowed");
}

/** DNS-rebinding protection: a browser Origin must be allow-listed; requests without one (non-browser clients) pass. */
function refuseOrigin(req: Request, allowed: readonly string[]): Response | undefined {
  const origin = req.headers.get("origin");
  return origin !== null && !originAllowed(origin, allowed) ? text(403, "origin not allowed") : undefined;
}

/** Bearer auth: the right token always passes; failed attempts are counted per client and throttled (429). */
function refuseAuth(gate: Gate, req: Request, key: string): Response | undefined {
  if (!gate.expectedToken || authorized(req, gate.expectedToken)) return undefined;
  const now = Date.now();
  const locked = gate.authFailures.wait(key, now);
  if (locked > 0) return text(429, "too many failed authentication attempts", { "retry-after": String(locked) });
  gate.authFailures.take(key, 1, now);
  return text(401, "unauthorized", { "www-authenticate": 'Bearer realm="dutch-data"' });
}

/** Take `n` request tokens for `key`, or refuse with 429 and Retry-After. */
function refuseRate(gate: Gate, key: string, n: number): Response | undefined {
  const retryAfter = gate.requests.take(key, n, Date.now());
  return retryAfter > 0 ? text(429, "rate limit exceeded", { "retry-after": String(retryAfter) }) : undefined;
}

/**
 * The request already paid one token; a batch pays for each further tool call. A batch with more tool calls than the
 * whole per-minute limit can never succeed: a non-retryable JSON-RPC error, not a 429 that invites a retry loop.
 */
function refuseBatch(gate: Gate, key: string, count: number): Response | undefined {
  if (count <= 1) return undefined;
  const limit = gate.config.rateLimitPerMin;
  if (count > limit && limit > 0)
    return jsonRpcError(400, -32600, `a batch of ${count} tool calls exceeds the rate limit (RATE_LIMIT_PER_MIN=${limit}): send fewer tool calls per batch`);
  return refuseRate(gate, key, count - 1);
}

/** A POST to the MCP path: size cap, batch cap and per-tool-call charge, then the SDK with the parsed body. */
async function handlePost(gate: Gate, req: Request, key: string, info: RequestInfo): Promise<Response> {
  const body = await readBody(req);
  if (body === undefined) return text(413, "request body too large");
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    // let the SDK answer with a JSON-RPC parse error
    return gate.mcp.fetch(new Request(req.url, { method: "POST", headers: req.headers, body }));
  }
  if (Array.isArray(parsed) && parsed.length > MAX_BATCH)
    return jsonRpcError(400, -32600, `batch too large: at most ${MAX_BATCH} messages per request`);
  const calls = toolCalls(parsed);
  info.tool = calls.names;
  const refused = refuseBatch(gate, key, calls.count);
  if (refused) return refused;
  return gate.mcp.fetch(new Request(req.url, { method: "POST", headers: req.headers, body }), { parsedBody: parsed });
}

/** The steps in the order of the module comment; each refusal short-circuits the rest. */
async function route(gate: Gate, req: Request, clientIp: string, info: RequestInfo): Promise<Response> {
  const url = new URL(req.url);
  if (url.pathname === "/healthz") return healthz(req);
  if (url.pathname !== gate.config.mcpPath) return text(404, "not found");
  const origin = refuseOrigin(req, gate.config.allowedOrigins);
  if (origin) return origin;
  const key = clientKey(req, clientIp, gate.config);
  const refused = refuseAuth(gate, req, key) ?? refuseRate(gate, key, 1);
  if (refused) return refused;
  return req.method === "POST" ? handlePost(gate, req, key, info) : gate.mcp.fetch(req);
}

export function createHttpHandler(config: Config = getConfig()): HttpHandler {
  const mcp: McpHttpHandler = createMcpHandler(createServer, {
    legacy: "stateless",
    logger: {
      debug: (...args: unknown[]) => log.debug(args.map(String).join(" ")),
      warn: (...args: unknown[]) => log.warn(args.map(String).join(" ")),
    },
    onerror: (err) => log.debug("mcp", { error: err.message }),
  });
  const gate: Gate = {
    config,
    mcp,
    expectedToken: config.authToken ? digest(config.authToken) : undefined,
    requests: tokenBuckets(config.rateLimitPerMin),
    authFailures: tokenBuckets(AUTH_FAILURES_PER_MIN),
  };

  return {
    async handle(req: Request, clientIp: string): Promise<Response> {
      const started = performance.now();
      const info: RequestInfo = {};
      let status = 500;
      try {
        const res = await route(gate, req, clientIp, info);
        status = res.status;
        return res;
      } catch (err) {
        log.error("http handler failed", { error: (err as Error)?.stack ?? String(err) });
        return text(500, "internal error");
      } finally {
        const path = new URL(req.url).pathname;
        log.info("http", {
          method: req.method,
          path: path === config.mcpPath ? "<mcp>" : path,
          status,
          ms: Math.round(performance.now() - started),
          tool: info.tool,
        });
      }
    },
    close: () => mcp.close(),
  };
}
