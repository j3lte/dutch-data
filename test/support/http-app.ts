/**
 * The HTTP app under test: `httpApp` as a web handler (`app`), and the JSON-RPC requests the tests send it. Shared by
 * the test files of src/app/http.
 */
import { expect } from "bun:test";
import { Effect, Layer, Option, type Scope } from "effect";
import { HttpRouter, HttpServerRequest, type HttpServerResponse } from "effect/http";
import type { HeldFilesOptions } from "../../src/app/http/files.ts";
import { httpApp } from "../../src/app/http/server.ts";
import { AppConfig, type Config } from "../../src/core/config.ts";
import { loggerLayer, type LogLevel } from "../../src/core/log.ts";
import type { Source, ToolServices } from "../../src/core/tool.ts";

export const INIT = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
};

export const TOKEN = "0123456789abcdef-secret";

export type Send = (req: Request, ip?: string) => Effect.Effect<Response>;

/** Puts the test's client address on the request, as the platform server does from the socket. */
function withTestIp<E, R>(effect: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) {
  return Effect.gen(function* () {
    const req = yield* HttpServerRequest.HttpServerRequest;
    const ip = req.headers["x-test-ip"] ?? "ip";
    return yield* Effect.provideService(effect, HttpServerRequest.HttpServerRequest, req.modify({ remoteAddress: Option.some(ip) }));
  });
}

/**
 * `httpApp` for the test's AppConfig as a web handler; log lines go to `lines`. The test's services are in the
 * requests' context too, as the platform server has them: the default `Downloads` among them, and the test's clock.
 */
export function app(
  list: readonly Source[],
  lines: string[] = [],
  level: LogLevel = "info",
  files: HeldFilesOptions = {},
): Effect.Effect<{ send: Send; config: Config }, never, ToolServices | Scope.Scope> {
  return Effect.gen(function* () {
    const config = yield* AppConfig;
    const services = yield* Effect.context<ToolServices>();
    // the logger is part of the app's context: requests run in the handler's own runtime, not in this fiber
    const layer = Layer.mergeAll(
      httpApp(config, list, files).pipe(Layer.provide(Layer.succeedContext(services))),
      Layer.succeedContext(services).pipe(Layer.merge(loggerLayer(level, (l) => void lines.push(l)))),
    );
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

export function post(body: unknown, headers: Record<string, string> = {}, path = "/mcp"): Request {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify(body),
  });
}

/** Read a JSON or SSE MCP response into the JSON-RPC messages it carries. */
export function messages(res: Response): Effect.Effect<Array<{ id?: number; result?: Record<string, unknown>; error?: { code: number; message: string } }>> {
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
export function session(send: Send, version: string, extra: Record<string, string> = {}, ip = "ip"): Effect.Effect<Record<string, string>> {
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

export function status(send: Send, req: Request, ip?: string): Effect.Effect<number> {
  return Effect.map(send(req, ip), (r) => r.status);
}

export function call(id: number, name = "dutch_data_sources"): Record<string, unknown> {
  return { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } };
}
