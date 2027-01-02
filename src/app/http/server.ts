/**
 * The Streamable HTTP MCP server (`dutch-data serve`): `/healthz` and the MCP path (`McpServer.layerHttp`) on an
 * `HttpRouter`, behind one global middleware that runs today's steps in order: path → Origin allow-list (DNS-rebinding
 * protection) → bearer auth (failed attempts throttled per client) → per-client rate limit (one token per request,
 * plus one per extra tools/call in a JSON-RPC batch) → body ≤ 4 MiB → batch ≤ 20 messages. One log line per request;
 * never tokens or bodies.
 *
 * With `PUBLIC_URL`, `/download/<code>` (downloads.ts) is answered right after the path step: the code is its only key,
 * so neither the Origin nor the bearer check applies to it, and nothing under it reaches the MCP server.
 *
 * 2026-07-28 clients are served without a session. 2025-era clients get an in-memory session (`Mcp-Session-Id`),
 * at most 1 000 at once, which they may end with DELETE.
 */
import { Cause, Clock, Data, Effect, Exit, Layer, Option, Runtime } from "effect";
import type { Scope, Types } from "effect";
import * as ByteSize from "effect/ByteSize";
import { McpServer } from "effect/ai";
import { Headers, HttpIncomingMessage, HttpRouter, HttpServer, HttpServerError, HttpServerRequest, HttpServerResponse } from "effect/http";
import { checkServeConfig, publicBase, type Config } from "../../core/config.ts";
import { Downloads, noLinks } from "../../core/downloads.ts";
import { clientMessage, ConfigError } from "../../core/errors.ts";
import { Upstream } from "../../core/http/upstream.ts";
import type { Source, ToolServices } from "../../core/tool.ts";
import { loadPlatform, runtimeName } from "../../runtime/index.ts";
import { VERSION } from "../../version.ts";
import { instructions, PROTOCOLS, toolRegistrations } from "../mcp/toolkit.ts";
import { sources } from "../registry.ts";
import { downloadServer, isDownloadPath, redactCodes, type DownloadServer } from "./downloads.ts";
import { heldFiles, type HeldFilesOptions } from "./files.ts";
import {
  AUTH_FAILURES_PER_MIN,
  authorized,
  clientKey,
  digest,
  isLoopbackHost,
  MAX_BATCH,
  MAX_BODY,
  originAllowed,
  tokenBuckets,
  toolCalls,
  type Buckets,
} from "./guards.ts";

type Response = HttpServerResponse.HttpServerResponse;
type Request = HttpServerRequest.HttpServerRequest;

/**
 * The server could not listen (port in use, no permission). Already logged as one line, so the runner must not
 * report it again with a stack.
 */
export class ListenError extends Data.TaggedError("ListenError")<{ message: string }> {
  override readonly [Runtime.errorReported] = false;
}

/** What the request steps share: config, the expected token digest and the rate-limit buckets. */
interface Gate {
  config: Config;
  expectedToken: Buffer | undefined;
  requests: Buckets;
  authFailures: Buckets;
  /** Set with PUBLIC_URL; without it `/download/` is an unknown path. */
  downloads: DownloadServer | undefined;
}

/** Fields of the request log line that only routing knows. */
interface RequestInfo {
  tool?: string;
}

function text(status: number, body: string, headers: Record<string, string> = {}): Response {
  return HttpServerResponse.text(body, { status, headers, contentType: "text/plain; charset=utf-8" });
}

function jsonRpcError(status: number, code: number, message: string): Response {
  return HttpServerResponse.jsonUnsafe({ jsonrpc: "2.0", id: null, error: { code, message } }, { status });
}

/** The path, or undefined for a request target that does not parse (`//[`). */
function pathOf(req: Request): string | undefined {
  try {
    return new URL(req.url, "http://localhost").pathname;
  } catch {
    return undefined;
  }
}

function healthz(req: Request): Effect.Effect<Response> {
  return Effect.succeed(req.method === "GET" || req.method === "HEAD" ? text(200, "ok") : text(405, "method not allowed"));
}

/** Bearer auth: the right token always passes; failed attempts are counted per client and throttled (429). */
function refuseAuth(gate: Gate, header: string | undefined, key: string, now: number): Response | undefined {
  if (!gate.expectedToken || authorized(header, gate.expectedToken)) return undefined;
  const locked = gate.authFailures.wait(key, now);
  if (locked > 0) return text(429, "too many failed authentication attempts", { "retry-after": String(locked) });
  gate.authFailures.take(key, 1, now);
  return text(401, "unauthorized", { "www-authenticate": 'Bearer realm="dutch-data"' });
}

/** Take `n` request tokens for `key`, or refuse with 429 and Retry-After. */
function refuseRate(gate: Gate, key: string, n: number, now: number): Response | undefined {
  const retryAfter = gate.requests.take(key, n, now);
  return retryAfter > 0 ? text(429, "rate limit exceeded", { "retry-after": String(retryAfter) }) : undefined;
}

/**
 * The request already paid one token; a batch pays for each further tool call. A batch with more tool calls than the
 * whole per-minute limit can never succeed: a non-retryable JSON-RPC error, not a 429 that invites a retry loop.
 */
function refuseBatch(gate: Gate, key: string, count: number, now: number): Response | undefined {
  if (count <= 1) return undefined;
  const limit = gate.config.rateLimitPerMin;
  if (count > limit && limit > 0)
    return jsonRpcError(400, -32600, `a batch of ${count} tool calls exceeds the rate limit (RATE_LIMIT_PER_MIN=${limit}): send fewer tool calls per batch`);
  return refuseRate(gate, key, count - 1, now);
}

function tooLarge(e: HttpServerError.HttpServerError): boolean {
  return e.reason._tag === "RequestParseError" && e.reason.reason === "BodyTooLarge";
}

function parseJson(body: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(body) };
  } catch {
    return { ok: false };
  }
}

/**
 * A POST to the MCP path: size cap, batch cap and per-tool-call charge. The body is read once with the 4 MiB cap;
 * the request caches it, so McpServer reads the same bytes. Invalid JSON goes on to McpServer's parse error.
 */
const refusePost = Effect.fn("app.refusePost")(function* (gate: Gate, req: Request, key: string, info: RequestInfo): Effect.fn.Return<Response | undefined> {
  const body = yield* Effect.result(Effect.provideService(req.text, HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_BODY)));
  if (body._tag === "Failure") return tooLarge(body.failure) ? text(413, "request body too large") : text(400, "could not read the request body");
  const parsed = parseJson(body.success);
  if (!parsed.ok) return undefined;
  if (Array.isArray(parsed.value) && parsed.value.length > MAX_BATCH)
    return jsonRpcError(400, -32600, `batch too large: at most ${MAX_BATCH} messages per request`);
  const calls = toolCalls(parsed.value);
  info.tool = calls.names;
  return refuseBatch(gate, key, calls.count, yield* Clock.currentTimeMillis);
});

function keyOf(config: Config, req: Request): string {
  return clientKey(req.headers["x-forwarded-for"], Option.getOrElse(req.remoteAddress, () => "unknown"), config);
}

/** The client of the tool call that runs now, by the key of the rate limit; one name for all without a request. */
function callerOf(config: Config): Effect.Effect<string> {
  return Effect.map(Effect.serviceOption(HttpServerRequest.HttpServerRequest), (req) => (Option.isSome(req) ? keyOf(config, req.value) : "no request"));
}

/** The steps in the order of the module comment; each refusal short-circuits the rest. */
const route = Effect.fn("app.route")(function* <E>(gate: Gate, next: Effect.Effect<Response, E>, info: RequestInfo): Effect.fn.Return<Response, E, Request | Scope.Scope> {
  const req = yield* HttpServerRequest.HttpServerRequest;
  const path = pathOf(req);
  if (path === undefined) return text(400, "bad request");
  if (path === "/healthz") return yield* next;
  if (gate.downloads && isDownloadPath(path)) return yield* gate.downloads.serve(req, path, keyOf(gate.config, req));
  if (path !== gate.config.mcpPath) return text(404, "not found");
  const origin = req.headers["origin"];
  if (origin !== undefined && !originAllowed(origin, gate.config.allowedOrigins)) return text(403, "origin not allowed");
  const key = keyOf(gate.config, req);
  const now = yield* Clock.currentTimeMillis;
  const refused = refuseAuth(gate, req.headers["authorization"], key, now) ?? refuseRate(gate, key, 1, now);
  if (refused) return refused;
  // The Origin was checked above (normalised, `*` allowed); McpServer's own check compares raw strings only.
  const checked = req.modify({ headers: Headers.remove(req.headers, "origin") });
  const refusedPost = checked.method === "POST" ? yield* refusePost(gate, checked, key, info) : undefined;
  return refusedPost ?? (yield* Effect.provideService(next, HttpServerRequest.HttpServerRequest, checked));
});

/** What the ERROR line must never show: the MCP path (a secret when MCP_PATH is set) and the bearer token. */
export interface Redaction {
  mcpPath: string;
  authToken?: string | undefined;
}

const BEARER = /\b(Bearer)\s+[^\s"'`,;]+/gi;

/**
 * `text` with the MCP path as `<mcp>`, the AUTH_TOKEN value and every `Bearer <credential>` as `<redacted>`, and
 * anything that could be a download code as `<code>`.
 */
export function redact(text: string, r: Redaction): string {
  let out = r.mcpPath.length > 1 ? text.split(r.mcpPath).join("<mcp>") : text;
  if (r.authToken) out = out.split(r.authToken).join("<redacted>");
  return redactCodes(out.replace(BEARER, "$1 <redacted>"));
}

/** A failure as its tag, plus the client message of a tool error: never a library's own text (it may echo input). */
function failText(error: unknown, now: number): string {
  const tag = typeof error === "object" && error !== null && "_tag" in error && typeof error._tag === "string" ? error._tag : typeof error;
  const { message, expected } = clientMessage(Cause.fail(error), now);
  return expected ? `${tag}: ${message}` : tag;
}

/** Failures by tag; defects (bugs) in full with their stack, the only place a stack is worth its risk. */
function causeText(cause: Cause.Cause<unknown>, now: number): string {
  const parts = cause.reasons.filter(Cause.isFailReason).map((f) => failText(f.error, now));
  const dies = cause.reasons.filter(Cause.isDieReason);
  if (dies.length > 0) parts.push(Cause.pretty(Cause.fromReasons(dies)));
  return parts.join("; ");
}

/**
 * An unexpected failure becomes a response. A server-side interrupt (shutdown with calls in flight) is the platform's
 * 503, not an error; any other server-side failure is logged (never sent): failures as tag and client message,
 * defects with their stack, always redacted (`redact`).
 */
export const failureResponse = Effect.fn("app.failureResponse")(function* <E>(redaction: Redaction, cause: Cause.Cause<E>): Effect.fn.Return<Response> {
  const [res] = yield* HttpServerError.causeResponse(cause);
  if (res.status < 500) return res;
  if (Cause.hasInterruptsOnly(cause)) return text(503, "server shutting down");
  const now = yield* Clock.currentTimeMillis;
  yield* Effect.logError(`http handler failed: ${redact(causeText(cause, now), redaction)}`);
  return text(500, "internal error");
});

function logPath(path: string | undefined, mcpPath: string): string {
  if (path === undefined) return "<invalid>";
  return path === mcpPath ? "<mcp>" : redactCodes(path);
}

const logRequest = Effect.fn("app.logRequest")(function* (gate: Gate, req: Request, exit: Exit.Exit<Response, unknown>, started: number, info: RequestInfo): Effect.fn.Return<void> {
  const path = pathOf(req);
  const ms = (yield* Clock.currentTimeMillis) - started;
  yield* Effect.logInfo("http").pipe(
    Effect.annotateLogs({
      method: req.method,
      path: logPath(path, gate.config.mcpPath),
      // 499: the client went away before an answer
      status: Exit.isSuccess(exit) ? exit.value.status : 499,
      ms: Math.round(ms),
      tool: info.tool,
    }),
  );
});

function makeGate(config: Config, downloads: DownloadServer | undefined): Gate {
  return {
    config,
    downloads,
    expectedToken: config.authToken ? digest(config.authToken) : undefined,
    requests: tokenBuckets(config.rateLimitPerMin),
    authFailures: tokenBuckets(AUTH_FAILURES_PER_MIN),
  };
}

/** Global router middleware: the guards plus the request log line, around every route (unmatched ones included). */
function guard(config: Config, downloads: DownloadServer | undefined) {
  return Effect.sync(() => {
    const gate = makeGate(config, downloads);
    // the router requires `unhandled` in the error type; every failure is turned into a response below
    return Effect.fn("app.guard")(function* (next: Effect.Effect<Response, Types.unhandled>): Effect.fn.Return<Response, Types.unhandled, Request | Scope.Scope> {
      const req = yield* HttpServerRequest.HttpServerRequest;
      const started = yield* Clock.currentTimeMillis;
      const info: RequestInfo = {};
      return yield* route(gate, next, info).pipe(
        Effect.catchCause((cause) => failureResponse(gate.config, cause)),
        Effect.onExit((exit) => logRequest(gate, req, exit, started, info)),
      );
    });
  });
}

/** `/healthz`, the MCP path and (with PUBLIC_URL) the downloads, with their guards, on the surrounding `HttpRouter`. */
function routes(config: Config, list: readonly Source[], downloads: DownloadServer | undefined) {
  const mcp = McpServer.layerHttp({
    name: "dutch-data",
    version: VERSION,
    instructions: instructions(config, list),
    path: config.mcpPath as HttpRouter.PathInput,
    protocols: PROTOCOLS,
    allowedOrigins: config.allowedOrigins,
    maxSessions: 1000,
    allowSessionTermination: true,
    // the tools' Downloads is this app's, whatever the surrounding services offer
    registrations: toolRegistrations(config, list).pipe(Layer.provide(Layer.succeed(Downloads, downloads?.downloads ?? noLinks))),
  }).pipe(Layer.orDie); // a bad protocol list or session limit is a bug, not a runtime condition
  const health = HttpRouter.add("*", "/healthz", healthz);
  const middleware = HttpRouter.middleware(guard(config, downloads), { global: true });
  return Layer.mergeAll(health, middleware).pipe(Layer.provide(mcp));
}

/** With PUBLIC_URL: the download links, and the files behind them, which live as long as the app. */
const linksOf = Effect.fn("app.links")(function* (config: Config, publicUrl: string, files: HeldFilesOptions) {
  return downloadServer(publicBase(publicUrl), yield* Upstream, yield* heldFiles(files), callerOf(config));
});

/** `files`: where and how the tables are kept, for tests. */
export function httpApp(config: Config, list: readonly Source[] = sources, files: HeldFilesOptions = {}): Layer.Layer<never, never, HttpRouter.HttpRouter | ToolServices> {
  const { publicUrl } = config;
  if (publicUrl === undefined) return routes(config, list, undefined);
  return Layer.unwrap(Effect.map(linksOf(config, publicUrl, files), (downloads) => routes(config, list, downloads)));
}

/** `AUTH_TOKEN` and `PUBLIC_URL` checks for `serve`. Never puts the token or a secret path in a message. */
export function checkServe(config: Config): Effect.Effect<void, ConfigError> {
  return Effect.try({
    try: () => checkServeConfig(config),
    catch: (e) => (e instanceof ConfigError ? e : new ConfigError({ message: e instanceof Error ? e.message : String(e) })),
  });
}

const startupLog = Effect.fn("app.startupLog")(function* (config: Config): Effect.fn.Return<void, never, HttpServer.HttpServer> {
  const server = yield* HttpServer.HttpServer;
  const port = "port" in server.address ? server.address.port : config.port;
  yield* Effect.logInfo("dutch-data MCP server on HTTP").pipe(
    Effect.annotateLogs({
      version: VERSION,
      runtime: runtimeName(),
      url: `http://${config.host}:${port}`,
      auth: config.authToken ? "bearer" : "none",
      rateLimitPerMin: config.rateLimitPerMin,
    }),
  );
  if (!config.authToken && !isLoopbackHost(config.host))
    yield* Effect.logWarning("no AUTH_TOKEN and HOST is not loopback: anyone who can reach this port can use the server").pipe(
      Effect.annotateLogs({ host: config.host, hint: "set AUTH_TOKEN, a secret MCP_PATH, or an authenticating proxy" }),
    );
});

function listenCause(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function listenFailed(config: Config, e: HttpServerError.ServeError): Effect.Effect<never, ListenError> {
  const message = `cannot listen on http://${config.host}:${config.port}: ${listenCause(e.cause)}`;
  return Effect.logError(message).pipe(Effect.andThen(Effect.fail(new ListenError({ message }))));
}

/** Serve `httpApp` on HOST:PORT with the runtime's HTTP server until interrupted. */
export const runHttp = Effect.fn("app.runHttp")(function* (config: Config, list: readonly Source[] = sources): Effect.fn.Return<never, ConfigError | ListenError, ToolServices> {
  yield* checkServe(config);
  const platform = yield* Effect.promise(() => loadPlatform());
  const served = HttpRouter.serve(httpApp(config, list), { disableLogger: true, disableListenLog: true });
  const app = Layer.mergeAll(served, Layer.effectDiscard(startupLog(config))).pipe(Layer.provide(platform.httpServer({ host: config.host, port: config.port })));
  return yield* Layer.launch(app).pipe(Effect.catchTag("ServeError", (e) => listenFailed(config, e)));
});
