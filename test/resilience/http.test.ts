/**
 * Failure injection on the HTTP MCP app over the full registry (`httpApp` as a web handler, fake upstream routes):
 * a bad request, an oversized body, a failing source or a client that goes away mid-call ends that request only;
 * the server keeps serving the same session.
 */
import { describe, expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import type { Scope } from "effect";
import { HttpRouter } from "effect/http";
import { httpApp } from "../../src/app/http/server.ts";
import { sources } from "../../src/app/registry.ts";
import { AppConfig } from "../../src/core/config.ts";
import { loggerLayer } from "../../src/core/log.ts";
import type { ToolServices } from "../../src/core/tool.ts";
import { json, runTest, text, world, type Route } from "../support/effect.ts";

const V = "2025-06-18";
const ACCEPT = { "content-type": "application/json", accept: "application/json, text/event-stream" };
const PARTY = { Id: "p1", Afkorting: "ABC", NaamNL: "Partij ABC", AantalZetels: 3, DatumActief: "2020-01-01T00:00:00", DatumInactief: null };

type Send = (req: Request) => Promise<Response>;

/** The real-registry app as a web handler; a test IP on every request (the rate limit keys on it). */
function app(): Effect.Effect<Send, never, ToolServices | Scope.Scope> {
  return Effect.gen(function* () {
    const config = yield* AppConfig;
    const services = yield* Effect.context<ToolServices>();
    const layer = Layer.merge(httpApp({ ...config, rateLimitPerMin: 0 }, sources).pipe(Layer.provide(Layer.succeedContext(services))), loggerLayer("error", () => {}));
    const web = HttpRouter.toWebHandler(layer, { disableLogger: true });
    yield* Effect.addFinalizer(() => Effect.promise(() => web.dispose()));
    return (req) => web.handler(req);
  });
}

function post(body: string, headers: Record<string, string> = {}, signal?: AbortSignal): Request {
  return new Request("http://localhost/mcp", { method: "POST", headers: { ...ACCEPT, ...headers }, body, ...(signal ? { signal } : {}) });
}

async function messages(res: Response): Promise<Array<{ id?: number; result?: { isError?: boolean; content?: Array<{ text: string }> }; error?: { code: number } }>> {
  const body = await res.text();
  if ((res.headers.get("content-type") ?? "").includes("text/event-stream"))
    return body
      .split("\n")
      .filter((l) => l.startsWith("data: "))
      .map((l) => JSON.parse(l.slice(6)));
  const parsed = JSON.parse(body);
  return Array.isArray(parsed) ? parsed : [parsed];
}

async function session(send: Send): Promise<Record<string, string>> {
  const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: V, capabilities: {}, clientInfo: { name: "t", version: "1" } } };
  const res = await send(post(JSON.stringify(init)));
  await res.text();
  const headers = { "mcp-session-id": res.headers.get("mcp-session-id") ?? "", "mcp-protocol-version": V };
  expect((await send(post(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }), headers))).status).toBe(202);
  return headers;
}

function toolCall(id: number, name: string, args: Record<string, unknown> = {}): string {
  return JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
}

/** A tools/call that must answer: its result. */
async function callOk(send: Send, headers: Record<string, string>, id: number, name = "tk_parties") {
  const res = await send(post(toolCall(id, name), headers));
  expect(res.status).toBe(200);
  const [m] = await messages(res);
  expect(m?.id).toBe(id);
  return m?.result;
}

function run(f: (send: Send) => Promise<void>, route: Route) {
  return runTest(Effect.flatMap(app(), (send) => Effect.promise(() => f(send))), { route });
}

const flush = () => new Promise<void>((r) => setTimeout(r, 5));

const healthy: Route = (u) => (u.pathname.endsWith("/Fractie") ? json({ value: [PARTY] }) : json({ value: [] }));

describe("HTTP: one bad request never ends the server", () => {
  test("invalid JSON, a non-object body, an oversized body, unknown method and bad params; then a call still answers", () =>
    run(async (send) => {
      const h = await session(send);
      const parse = await send(post("{not json", h));
      expect((await messages(parse))[0]?.error?.code).toBe(-32700);
      for (const body of ["42", "null", '"x"']) expect((await send(post(body, h))).status).toBeLessThan(500);
      const big = await send(post(" ".repeat(5 * 1024 * 1024), h));
      expect(big.status).toBe(413);
      await big.text();
      const unknown = await send(post(JSON.stringify({ jsonrpc: "2.0", id: 5, method: "no/such" }), h));
      expect((await messages(unknown))[0]?.error?.code).toBe(-32601);
      // before 2025-11-25 a bad argument is JSON-RPC -32602
      const bad = await send(post(toolCall(6, "cbs_codes"), h));
      expect((await messages(bad))[0]?.error?.code).toBe(-32602);
      expect((await callOk(send, h, 7))?.isError).toBe(false);
    }, healthy));

  test("a source down: an isError result, not an HTTP error", () =>
    run(
      async (send) => {
        const h = await session(send);
        const r = await callOk(send, h, 2);
        expect(r?.isError).toBe(true);
        expect(r?.content?.[0]?.text).toMatch(/^tk upstream error \(HTTP 404\)/);
        expect((await callOk(send, h, 3, "dutch_data_sources"))?.isError).toBe(false);
      },
      () => text("gone", 404),
    ));

  test("a client aborting mid-call: the upstream fetch is aborted, the session keeps serving", () => {
    let mode: "hang" | "ok" = "hang";
    const route: Route = (u, call) =>
      mode === "ok" ? healthy(u, call) : new Promise<Response>((resolve) => call.signal?.addEventListener("abort", () => resolve(text("aborted", 599)), { once: true }));
    return run(async (send) => {
      const h = await session(send);
      const ctl = new AbortController();
      const pending = send(post(toolCall(2, "tk_parties"), h, ctl.signal)).then(
        (r) => r.text(),
        (e: unknown) => e,
      );
      for (let i = 0; i < 200 && world().calls.length === 0; i++) await flush();
      const fetched = world().calls[0];
      expect(fetched?.signal?.aborted).toBe(false);
      ctl.abort();
      await pending;
      for (let i = 0; i < 200 && !fetched?.signal?.aborted; i++) await flush();
      expect(fetched?.signal?.aborted).toBe(true);
      mode = "ok";
      expect((await callOk(send, h, 3))?.isError).toBe(false);
    }, route);
  });
});
