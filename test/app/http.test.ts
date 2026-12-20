import { describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:net";
import { Cause, Data, Effect, Exit, Fiber, Layer, Option, Schema } from "effect";
import { HttpRouter, HttpServerRequest } from "effect/http";
import { isLoopbackHost } from "../../src/app/http/guards.ts";
import { checkServe, failureResponse, httpApp, runHttp } from "../../src/app/http/server.ts";
import { instructions } from "../../src/app/mcp/toolkit.ts";
import { makeMetaSource } from "../../src/app/registry.ts";
import { AppConfig, type Config } from "../../src/core/config.ts";
import { loggerLayer } from "../../src/core/log.ts";
import { optOneOf, str } from "../../src/core/schema.ts";
import { defineTool, type Source, type ToolServices } from "../../src/core/tool.ts";
import { loadConfig } from "../../src/core/config.ts";
import { runTest } from "../support/effect.ts";

const echo = defineTool({
  name: "fake_echo",
  description: "Fake.",
  parameters: Schema.Struct({ name: str("A name."), level: optOneOf("Level.", ["nederland", "landsdeel", "gemeente"]) }),
  readOnly: true,
  handler: (input) => Effect.succeed(input),
});

const FAKE: Source = { id: "fake", name: "Fake", homepage: "https://example.org", description: "Fake.", defaultTtlSeconds: 60, tools: [echo] };
const LIST: readonly Source[] = [makeMetaSource([FAKE]), FAKE];

const INIT = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
};

const TOKEN = "0123456789abcdef-secret";

type Send = (req: Request, ip?: string) => Effect.Effect<Response>;

/** Puts the test's client address on the request, as the platform server does from the socket. */
function withTestIp<E, R>(effect: Effect.Effect<import("effect/http").HttpServerResponse.HttpServerResponse, E, R>) {
  return Effect.gen(function* () {
    const req = yield* HttpServerRequest.HttpServerRequest;
    const ip = req.headers["x-test-ip"] ?? "ip";
    return yield* Effect.provideService(effect, HttpServerRequest.HttpServerRequest, req.modify({ remoteAddress: Option.some(ip) }));
  });
}

/** `httpApp` for the test's AppConfig as a web handler; log lines go to `lines`. */
function app(lines: string[] = []): Effect.Effect<{ send: Send; config: Config }, never, ToolServices | import("effect").Scope.Scope> {
  return Effect.gen(function* () {
    const config = yield* AppConfig;
    const services = yield* Effect.context<ToolServices>();
    // the logger is part of the app's context: requests run in the handler's own runtime, not in this fiber
    const layer = Layer.merge(httpApp(config, LIST).pipe(Layer.provide(Layer.succeedContext(services))), loggerLayer("info", (l) => void lines.push(l)));
    const web = HttpRouter.toWebHandler(layer, { disableLogger: true, middleware: withTestIp });
    yield* Effect.addFinalizer(() => Effect.promise(() => web.dispose()));
    const send: Send = (req, ip = "ip") => {
      const headers = new Headers(req.headers);
      headers.set("x-test-ip", ip);
      return Effect.promise(() => web.handler(new Request(req, { headers })));
    };
    return { send, config };
  });
}

function post(body: unknown, headers: Record<string, string> = {}, path = "/mcp"): Request {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify(body),
  });
}

/** Read a JSON or SSE MCP response into the JSON-RPC messages it carries. */
function messages(res: Response): Effect.Effect<Array<{ id?: number; result?: Record<string, unknown>; error?: { code: number; message: string } }>> {
  return Effect.promise(async () => {
    const body = await res.text();
    if ((res.headers.get("content-type") ?? "").includes("text/event-stream")) {
      return body
        .split("\n")
        .filter((l) => l.startsWith("data: "))
        .map((l) => JSON.parse(l.slice(6)));
    }
    const parsed = JSON.parse(body);
    return Array.isArray(parsed) ? parsed : [parsed];
  });
}

/** initialize + notifications/initialized for a 2025-era revision: the session headers for later requests. */
function session(send: Send, version: string, extra: Record<string, string> = {}, ip = "ip"): Effect.Effect<Record<string, string>> {
  return Effect.gen(function* () {
    const res = yield* send(post({ ...INIT, params: { ...INIT.params, protocolVersion: version } }, extra), ip);
    expect(res.status).toBe(200);
    yield* Effect.promise(() => res.text());
    const id = res.headers.get("mcp-session-id");
    expect(id).toBeTruthy();
    const headers = { ...extra, "mcp-session-id": id ?? "", "mcp-protocol-version": version };
    const ack = yield* send(post({ jsonrpc: "2.0", method: "notifications/initialized" }, headers), ip);
    expect(ack.status).toBe(202);
    return headers;
  });
}

function status(send: Send, req: Request, ip?: string): Effect.Effect<number> {
  return Effect.map(send(req, ip), (r) => r.status);
}

function call(id: number, name = "dutch_data_sources"): Record<string, unknown> {
  return { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } };
}

describe("serve config", () => {
  test("serve accepts 16 or more characters, or no token", async () => {
    for (const env of [{ AUTH_TOKEN: " 0123456789abcdef " }, {}, { AUTH_TOKEN: "" }])
      expect(Exit.isSuccess(await Effect.runPromiseExit(checkServe(loadConfig(env))))).toBe(true);
  });

  test("the short-token refusal suggests a generator and never echoes the token", async () => {
    const exit = await Effect.runPromiseExit(checkServe(loadConfig({ AUTH_TOKEN: "hunter2" })));
    const err = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
    expect((err as { _tag?: string })._tag).toBe("ConfigError");
    expect((err as Error).message).toContain("openssl rand -hex 32");
    expect((err as Error).message).not.toContain("hunter2");
  });

  test("runHttp refuses a short token before it listens", () =>
    runTest(
      Effect.gen(function* () {
        const config = yield* AppConfig;
        const exit = yield* Effect.exit(runHttp(config, LIST).pipe(Effect.timeout("2 seconds")));
        expect(Exit.isFailure(exit) && (Cause.squash(exit.cause) as { _tag?: string })._tag).toBe("ConfigError");
      }),
      { env: { AUTH_TOKEN: "short", PORT: "0" } },
    ));

  test.each([
    ["127.0.0.1", true],
    ["127.1.2.3", true],
    ["::1", true],
    ["[::1]", true],
    ["localhost", true],
    ["LOCALHOST", true],
    ["0.0.0.0", false],
    ["::", false],
    ["192.168.1.10", false],
    ["example.org", false],
  ])("isLoopbackHost %s → %p", (host, expected) => {
    expect(isLoopbackHost(host)).toBe(expected);
  });
});

describe("failureResponse", () => {
  const SECRET = "/mcp-6f1d2a9c7e";
  const TOKEN = "tok-3b8e0c51d4a7";
  function respond(cause: Cause.Cause<unknown>) {
    const lines: string[] = [];
    const res = Effect.runSync(failureResponse({ mcpPath: SECRET, authToken: TOKEN }, cause).pipe(Effect.provide(loggerLayer("info", (l) => void lines.push(l)))));
    return { status: res.status, lines };
  }

  test("a server-side interrupt (shutdown with calls in flight) is a 503 without an ERROR line", () => {
    const r = respond(Cause.interrupt());
    expect(r.status).toBe(503);
    expect(r.lines).toEqual([]);
  });

  test("a defect is a 500, logged with the MCP path redacted", () => {
    const r = respond(Cause.die(new Error(`boom (POST ${SECRET}?x=1)`)));
    expect(r.status).toBe(500);
    expect(r.lines.length).toBe(1);
    expect(r.lines[0]).toContain("http handler failed");
    expect(r.lines[0]).toContain("POST <mcp>?x=1");
    expect(r.lines.join("\n")).not.toContain(SECRET);
  });

  test("a failure is logged as its tag (plus a tool error's client message), never the library's own text", () => {
    class LibraryError extends Data.TaggedError("LibraryError")<{ message: string }> {}
    const r = respond(Cause.fail(new LibraryError({ message: `upstream said: GET ${SECRET} with Bearer ${TOKEN}` })));
    expect(r.status).toBe(500);
    expect(r.lines.length).toBe(1);
    expect(r.lines[0]).toContain("LibraryError");
    expect(r.lines[0]).not.toContain("upstream said");
    expect(r.lines[0]).not.toContain(TOKEN);
    expect(r.lines[0]).not.toContain(SECRET);
  });

  test("a defect mentioning the token or any bearer credential logs neither", () => {
    const r = respond(Cause.die(new Error(`boom: authorization=Bearer abc.def-123 token=${TOKEN} path=${SECRET}`)));
    const all = r.lines.join("\n");
    expect(all).toContain("boom");
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain("abc.def-123");
    expect(all).not.toContain(SECRET);
    expect(all).toContain("Bearer <redacted>");
  });
});

describe("HTTP MCP app: routing and guards", () => {
  test("healthz without auth; GET and HEAD, other methods refused", () =>
    runTest(
      Effect.gen(function* () {
        const { send } = yield* app();
        const res = yield* send(new Request("http://localhost/healthz"));
        expect(res.status).toBe(200);
        expect(yield* Effect.promise(() => res.text())).toBe("ok");
        expect(yield* status(send, new Request("http://localhost/healthz", { method: "HEAD" }))).toBe(200);
        const refused = yield* send(new Request("http://localhost/healthz", { method: "POST", body: "{}" }));
        expect(refused.status).toBe(405);
        expect(yield* Effect.promise(() => refused.text())).toBe("method not allowed");
      }),
      { env: { AUTH_TOKEN: TOKEN } },
    ));

  test("404 on another path", () =>
    runTest(
      Effect.gen(function* () {
        const { send } = yield* app();
        expect(yield* status(send, post(INIT))).toBe(404);
        expect(yield* status(send, post(INIT, {}, "/secret-path"))).toBe(200);
      }),
      { env: { MCP_PATH: "/secret-path" } },
    ));

  test("bearer auth", () =>
    runTest(
      Effect.gen(function* () {
        const { send } = yield* app();
        const none = yield* send(post(INIT));
        expect(none.status).toBe(401);
        expect(none.headers.get("www-authenticate")).toContain("Bearer");
        expect(yield* status(send, post(INIT, { authorization: "Bearer wrong" }))).toBe(401);
        expect(yield* status(send, post(INIT, { authorization: `Bearer ${TOKEN}` }))).toBe(200);
      }),
      { env: { AUTH_TOKEN: TOKEN } },
    ));

  test("origin allow-list (normalised); no Origin passes", () =>
    runTest(
      Effect.gen(function* () {
        const { send } = yield* app();
        expect(yield* status(send, post(INIT, { origin: "https://evil.example" }))).toBe(403);
        expect(yield* status(send, post(INIT, { origin: "https://claude.ai" }))).toBe(200);
        expect(yield* status(send, post(INIT, { origin: "https://claude.ai:443" }))).toBe(200);
        expect(yield* status(send, post(INIT))).toBe(200);
      }),
      { env: { ALLOWED_ORIGINS: "https://claude.ai" } },
    ));

  test("ALLOWED_ORIGINS=* allows any browser origin", () =>
    runTest(
      Effect.gen(function* () {
        const { send } = yield* app();
        expect(yield* status(send, post(INIT, { origin: "https://anything.example" }))).toBe(200);
      }),
      { env: { ALLOWED_ORIGINS: "*" } },
    ));

  test("rate limit per client IP", () =>
    runTest(
      Effect.gen(function* () {
        const { send } = yield* app();
        expect(yield* status(send, post(INIT), "a")).toBe(200);
        expect(yield* status(send, post(INIT), "a")).toBe(200);
        const limited = yield* send(post(INIT), "a");
        expect(limited.status).toBe(429);
        expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
        expect(yield* status(send, post(INIT), "b")).toBe(200);
      }),
      { env: { RATE_LIMIT_PER_MIN: "2" } },
    ));

  test("X-Forwarded-For only with TRUST_PROXY", () =>
    runTest(
      Effect.gen(function* () {
        const { send } = yield* app();
        expect(yield* status(send, post(INIT, { "x-forwarded-for": "9.9.9.9" }), "proxy")).toBe(200);
        expect(yield* status(send, post(INIT, { "x-forwarded-for": "8.8.8.8" }), "proxy")).toBe(200);
        expect(yield* status(send, post(INIT, { "x-forwarded-for": "8.8.8.8" }), "proxy")).toBe(429);
      }),
      { env: { RATE_LIMIT_PER_MIN: "1", TRUST_PROXY: "true" } },
    ));

  test("without TRUST_PROXY, X-Forwarded-For is ignored", () =>
    runTest(
      Effect.gen(function* () {
        const { send } = yield* app();
        expect(yield* status(send, post(INIT, { "x-forwarded-for": "9.9.9.9" }), "proxy")).toBe(200);
        expect(yield* status(send, post(INIT, { "x-forwarded-for": "8.8.8.8" }), "proxy")).toBe(429);
      }),
      { env: { RATE_LIMIT_PER_MIN: "1" } },
    ));

  test("TRUST_PROXY keys on the rightmost X-Forwarded-For entry: spoofed leading entries share one bucket", () =>
    runTest(
      Effect.gen(function* () {
        const { send } = yield* app();
        const statuses: number[] = [];
        for (let i = 0; i < 3; i++) statuses.push(yield* status(send, post(INIT, { "x-forwarded-for": `10.0.0.${i}, 203.0.113.7` }), "proxy"));
        expect(statuses).toEqual([200, 429, 429]);
        expect(yield* status(send, post(INIT, { "x-forwarded-for": "10.0.0.1, 198.51.100.4" }), "proxy")).toBe(200);
      }),
      { env: { RATE_LIMIT_PER_MIN: "1", TRUST_PROXY: "true" } },
    ));

  test("TRUSTED_PROXY_HOPS picks the Nth entry from the right", () =>
    runTest(
      Effect.gen(function* () {
        const { send } = yield* app();
        expect(yield* status(send, post(INIT, { "x-forwarded-for": "1.1.1.1, 203.0.113.7, 10.0.0.2" }), "proxy")).toBe(200);
        expect(yield* status(send, post(INIT, { "x-forwarded-for": "2.2.2.2, 203.0.113.7, 10.0.0.3" }), "proxy")).toBe(429);
        // fewer entries than hops: the leftmost entry was still written by a trusted proxy
        expect(yield* status(send, post(INIT, { "x-forwarded-for": "198.51.100.9" }), "proxy")).toBe(200);
      }),
      { env: { RATE_LIMIT_PER_MIN: "1", TRUST_PROXY: "true", TRUSTED_PROXY_HOPS: "2" } },
    ));

  test("failed bearer attempts are rate limited per client", () =>
    runTest(
      Effect.gen(function* () {
        const { send } = yield* app();
        const statuses: number[] = [];
        for (let i = 0; i < 11; i++) statuses.push(yield* status(send, post(INIT, { authorization: `Bearer guess-${i}` }), "attacker"));
        expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true);
        expect(statuses[10]).toBe(429);
        expect(yield* status(send, post(INIT), "attacker")).toBe(429); // no token is a failed attempt too
        expect(yield* status(send, post(INIT, { authorization: `Bearer ${TOKEN}` }), "someone-else")).toBe(200);
      }),
      { env: { AUTH_TOKEN: TOKEN, RATE_LIMIT_PER_MIN: "0" } },
    ));

  test("the right token passes during a lockout caused by bad tokens from the same client key", () =>
    runTest(
      Effect.gen(function* () {
        const { send } = yield* app();
        for (let i = 0; i < 12; i++) yield* send(post(INIT, { authorization: `Bearer guess-${i}` }), "proxy");
        expect(yield* status(send, post(INIT, { authorization: "Bearer wrong" }), "proxy")).toBe(429);
        expect(yield* status(send, post(INIT, { authorization: `Bearer ${TOKEN}` }), "proxy")).toBe(200);
        expect(yield* status(send, post(INIT, { authorization: `Bearer ${TOKEN}` }), "proxy")).toBe(200);
      }),
      { env: { AUTH_TOKEN: TOKEN, RATE_LIMIT_PER_MIN: "0" } },
    ));

  test("successful requests are not counted as failed attempts", () =>
    runTest(
      Effect.gen(function* () {
        const { send } = yield* app();
        for (let i = 0; i < 15; i++) yield* send(post(INIT, { authorization: `Bearer ${TOKEN}` }));
        expect(yield* status(send, post(INIT, { authorization: "Bearer wrong" }))).toBe(401);
      }),
      { env: { AUTH_TOKEN: TOKEN, RATE_LIMIT_PER_MIN: "0" } },
    ));

  test("the origin check runs before auth, auth before the rate limit", () =>
    runTest(
      Effect.gen(function* () {
        const { send } = yield* app();
        expect(yield* status(send, post(INIT, { origin: "https://evil.example" }))).toBe(403);
        expect(yield* status(send, post(INIT))).toBe(401);
        // neither refusal took a request token
        expect(yield* status(send, post(INIT, { authorization: `Bearer ${TOKEN}` }))).toBe(200);
        expect(yield* status(send, post(INIT, { authorization: `Bearer ${TOKEN}` }))).toBe(429);
      }),
      { env: { AUTH_TOKEN: TOKEN, ALLOWED_ORIGINS: "https://claude.ai", RATE_LIMIT_PER_MIN: "1" } },
    ));

  test("413 for a body over 4 MiB, declared or streamed", () =>
    runTest(
      Effect.gen(function* () {
        const { send } = yield* app();
        const declared = new Request("http://localhost/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "content-length": String(5 * 1024 * 1024) },
          body: "{}",
        });
        expect(yield* status(send, declared)).toBe(413);
        const chunk = new Uint8Array(1024 * 1024).fill(0x20);
        let sent = 0;
        const streamed = new Request("http://localhost/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
          body: new ReadableStream<Uint8Array>({
            pull(c) {
              if (sent++ < 6) c.enqueue(chunk);
              else c.close();
            },
          }),
          duplex: "half",
        } as RequestInit);
        expect(yield* status(send, streamed)).toBe(413);
      }),
    ));

  test("a body that is not JSON is answered as a JSON-RPC parse error", () =>
    runTest(
      Effect.gen(function* () {
        const { send } = yield* app();
        const res = yield* send(
          new Request("http://localhost/mcp", {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
            body: "{not json",
          }),
        );
        // McpServer answers a parse error with HTTP 200 (the SDK used 400); the JSON-RPC code is what clients read
        expect(res.status).toBe(200);
        expect((yield* messages(res))[0]?.error?.code).toBe(-32700);
      }),
    ));
});

describe("HTTP MCP app: batches", () => {
  const V = "2025-03-26";

  test("a JSON-RPC batch is charged one token per tools/call", () =>
    runTest(
      Effect.gen(function* () {
        const { send } = yield* app();
        const h = yield* session(send, V, {}, "a"); // initialize + initialized: 2 tokens
        const first = yield* send(post([call(1), call(2), call(3)], h), "a"); // 3 tokens
        expect(first.status).toBe(200);
        expect((yield* messages(first)).length).toBe(3);
        const second = yield* send(post([call(4), call(5), call(6)], h), "a");
        expect(second.status).toBe(429);
        expect(Number(second.headers.get("retry-after"))).toBeGreaterThan(0);
        // a batch without tool calls still costs one token
        const hb = yield* session(send, V, {}, "b");
        expect(yield* status(send, post([{ jsonrpc: "2.0", id: 7, method: "ping" }], hb), "b")).toBe(200);
      }),
      { env: { RATE_LIMIT_PER_MIN: "7" } },
    ));

  test("a batch over the cap is refused with a JSON-RPC error", () =>
    runTest(
      Effect.gen(function* () {
        const { send } = yield* app();
        const res = yield* send(post(Array.from({ length: 21 }, (_, i) => call(i + 1)), { "mcp-protocol-version": V }));
        expect(res.status).toBe(400);
        const body = (yield* Effect.promise(() => res.json())) as { jsonrpc: string; id: null; error: { code: number; message: string } };
        expect(body.jsonrpc).toBe("2.0");
        expect(body.id).toBeNull();
        expect(body.error.code).toBe(-32600);
        expect(body.error.message).toContain("20");
      }),
      { env: { RATE_LIMIT_PER_MIN: "0" } },
    ));

  test("a batch with more tool calls than the per-minute limit is refused outright, as non-retryable", () =>
    runTest(
      Effect.gen(function* () {
        const { send } = yield* app();
        const res = yield* send(post([call(1), call(2), call(3)], { "mcp-protocol-version": V }), "a");
        expect(res.status).toBe(400);
        expect(res.headers.get("retry-after")).toBeNull();
        const body = (yield* Effect.promise(() => res.json())) as { id: null; error: { code: number; message: string } };
        expect(body.id).toBeNull();
        expect(body.error.code).toBe(-32600);
        expect(body.error.message).toBe("a batch of 3 tool calls exceeds the rate limit (RATE_LIMIT_PER_MIN=2): send fewer tool calls per batch");
        // the refused batch paid only the request's own token
        expect(yield* status(send, post(INIT), "a")).toBe(200);
      }),
      { env: { RATE_LIMIT_PER_MIN: "2" } },
    ));
});

describe("HTTP MCP app: MCP over HTTP", () => {
  test("2026-07-28: tools/list without a session", () =>
    runTest(
      Effect.gen(function* () {
        const { send } = yield* app();
        const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
        const res = yield* send(post({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: meta } }, { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" }));
        expect(res.status).toBe(200);
        expect(res.headers.get("mcp-session-id")).toBeNull();
        const tools = (yield* messages(res))[0]?.result?.tools as Array<{ name: string }>;
        expect(tools.map((t) => t.name)).toEqual(["dutch_data_sources", "dutch_data_map", "fake_echo"]);
      }),
    ));

  test("a wrong enum value over HTTP carries the did-you-mean line (2025-06-18 error, 2025-11-25 tool result)", () =>
    runTest(
      Effect.gen(function* () {
        const { send } = yield* app();
        const h = yield* session(send, "2025-06-18");
        const bad = { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "fake_echo", arguments: { name: "a", level: "Gemeente" } } };
        const answered = (yield* messages(yield* send(post(bad, h))))[0];
        expect(answered?.error?.code).toBe(-32602);
        expect(answered?.error?.message).toEndWith('\nDid you mean "gemeente"?');
        const later = yield* session(send, "2025-11-25");
        const result = (yield* messages(yield* send(post(bad, later))))[0]?.result;
        expect(result?.isError).toBe(true);
        expect((result?.content as Array<{ text: string }>)[0]?.text).toEndWith('\nDid you mean "gemeente"?');
      }),
    ));

  test("2025-06-18: initialize → Mcp-Session-Id → tools/list and tools/call → DELETE 204 ends the session", () =>
    runTest(
      Effect.gen(function* () {
        const { send, config } = yield* app();
        const init = yield* send(post(INIT));
        const id = init.headers.get("mcp-session-id") ?? "";
        expect(id).not.toBe("");
        const result = (yield* messages(init))[0]?.result;
        expect(result?.serverInfo).toMatchObject({ name: "dutch-data" });
        expect(result?.instructions).toBe(instructions(config, LIST));
        const h = { "mcp-session-id": id, "mcp-protocol-version": "2025-06-18" };
        expect(yield* status(send, post({ jsonrpc: "2.0", method: "notifications/initialized" }, h))).toBe(202);
        const list = yield* messages(yield* send(post({ jsonrpc: "2.0", id: 2, method: "tools/list" }, h)));
        expect((list[0]?.result?.tools as Array<{ name: string }>).map((t) => t.name)).toContain("fake_echo");
        const called = yield* messages(yield* send(post(call(3), h)));
        expect((called[0]?.result?.content as Array<{ text: string }>)[0]?.text).toContain("sources[");
        expect(yield* status(send, new Request("http://localhost/mcp", { method: "DELETE", headers: h }))).toBe(204);
        expect(yield* status(send, post({ jsonrpc: "2.0", id: 4, method: "tools/list" }, h))).toBe(404);
      }),
    ));
});

describe("HTTP MCP app: request log", () => {
  test("one line per request; tool names only when they look like tool names; never the token", () =>
    runTest(
      Effect.gen(function* () {
        const lines: string[] = [];
        const { send } = yield* app(lines);
        const auth = { authorization: `Bearer ${TOKEN}` };
        const h = yield* session(send, "2025-06-18", auth);
        yield* send(post(call(1, "evil\nINFO forged line"), h));
        yield* send(post(call(2), h));
        yield* send(new Request("http://localhost/healthz"));
        const http = lines.filter((l) => l.includes(" INFO http "));
        expect(http.length).toBe(5);
        expect(http[0]).toContain("method=POST");
        expect(http[0]).toContain("path=<mcp>");
        expect(http[0]).toContain("status=200");
        expect(http[0]).toMatch(/ ms=\d+/);
        expect(http[2]).toContain("tool=<invalid>");
        expect(http[3]).toContain("tool=dutch_data_sources");
        expect(http[4]).toContain("path=/healthz");
        expect(lines.join("\n")).not.toContain("forged");
        expect(lines.join("\n")).not.toContain(TOKEN);
      }),
      { env: { AUTH_TOKEN: TOKEN } },
    ));
});

describe("runHttp on the platform server", () => {
  function occupy(): Promise<{ server: Server; port: number }> {
    return new Promise((resolve) => {
      const server = createServer();
      server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as { port: number }).port }));
    });
  }

  test("serves /healthz and the MCP path on HOST:PORT", () =>
    runTest(
      Effect.gen(function* () {
        const lines: string[] = [];
        const config = yield* AppConfig;
        const fiber = yield* Effect.forkChild(runHttp(config, LIST).pipe(Effect.provide(loggerLayer("info", (l) => void lines.push(l)))));
        let port = 0;
        for (let i = 0; i < 200 && !port; i++) {
          yield* Effect.promise(() => new Promise((r) => setTimeout(r, 10)));
          port = Number(/url=http:\/\/127\.0\.0\.1:(\d+)/.exec(lines.join("\n"))?.[1] ?? 0);
        }
        expect(port).toBeGreaterThan(0);
        const health = yield* Effect.promise(() => fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.text()));
        expect(health).toBe("ok");
        const res = yield* Effect.promise(() => fetch(post(INIT, {}, "/mcp").url.replace("localhost", `127.0.0.1:${port}`), { method: "POST", headers: post(INIT).headers, body: JSON.stringify(INIT) }));
        expect(res.status).toBe(200);
        yield* Effect.promise(() => res.text());
        yield* Fiber.interrupt(fiber);
        expect(lines.filter((l) => l.includes(" INFO http ")).length).toBe(2);
        expect(lines.some((l) => l.includes("dutch-data MCP server on HTTP") && l.includes("auth=none"))).toBe(true);
      }),
      { env: { HOST: "127.0.0.1", PORT: "0" } },
    ));

  test("a port in use is a clear one-line error and a failure, not a crash", async () => {
    const { server, port } = await occupy();
    try {
      await runTest(
        Effect.gen(function* () {
          const lines: string[] = [];
          const config = yield* AppConfig;
          const exit = yield* Effect.exit(runHttp(config, LIST).pipe(Effect.provide(loggerLayer("info", (l) => void lines.push(l))), Effect.timeout("5 seconds")));
          expect(Exit.isFailure(exit)).toBe(true);
          const err = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
          expect((err as { _tag?: string })._tag).toBe("ListenError");
          const errors = lines.filter((l) => l.includes(" ERROR "));
          expect(errors.length).toBe(1);
          expect(errors[0]).toContain(`cannot listen on http://127.0.0.1:${port}`);
          expect(errors[0]).not.toContain("    at ");
        }),
        { env: { HOST: "127.0.0.1", PORT: String(port) } },
      );
    } finally {
      server.close();
    }
  });
});
