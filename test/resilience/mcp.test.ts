/**
 * Failure injection through the real MCP stack: a McpTest client (real JSON-RPC encoding) over the full registry,
 * with the shared runner, the MCP deadline, Cache, Breaker and Upstream, and fake upstream routes. A fake source is
 * added next to the real ones only for what a real tool can't be made to do (a defect, a handler that never ends).
 *
 * Time runs on TestClock: `settle` drives a call by moving the clock in small steps until it ends, so retries,
 * backoff, throttle waits and the 60/180 s deadlines take test-clock time, not real time.
 */
import { describe, expect, test } from "bun:test";
import { Clock, Effect, Fiber, Schema } from "effect";
import { McpProtocol, McpTest } from "effect/ai";
import { TestClock } from "effect/testing";
import { toolRegistrations } from "../../src/app/mcp/toolkit.ts";
import { sources } from "../../src/app/registry.ts";
import { Breaker } from "../../src/core/breaker.ts";
import { CacheStore } from "../../src/core/cache/store.ts";
import { AppConfig } from "../../src/core/config.ts";
import { defineTool, type Source } from "../../src/core/tool.ts";
import { json, runTest, text, world, type Route, type TestServices } from "../support/effect.ts";

/** A realistic start time: stale lines carry real-looking dates. */
const T0 = Date.parse("2026-12-17T12:00:00Z");

const FEED = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><subtitle type="text">Aantal gevonden ECLI's: 42</subtitle></feed>`;

const PARTY = { Id: "p1", Afkorting: "ABC", NaamNL: "Partij ABC", AantalZetels: 3, DatumActief: "2020-01-01T00:00:00", DatumInactief: null };

/** Healthy answers for the tools these tests call: tk OData, rechtspraak feed, everything else an empty OData list. */
function healthy(u: URL): Response {
  if (u.host.includes("rechtspraak")) return text(FEED, 200, "application/xml");
  if (u.pathname.endsWith("/Fractie")) return json({ value: [PARTY] });
  return json({ value: [] });
}

const down: Route = () => text("Service Unavailable", 503);
const hang: Route = (_u, call) =>
  new Promise<Response>((resolve) => call.signal?.addEventListener("abort", () => resolve(text("aborted", 599)), { once: true }));

/** A route the test can switch while the session runs. */
function switchable(initial: Route = healthy) {
  const s = { route: initial };
  const route: Route = (u, c) => s.route(u, c);
  return { s, route };
}

const never = defineTool({ name: "fake_never", description: "Fake.", parameters: Schema.Struct({}), readOnly: true, handler: () => Effect.never });
const dies = defineTool({
  name: "fake_die",
  description: "Fake.",
  parameters: Schema.Struct({}),
  readOnly: true,
  handler: () => Effect.sync(() => JSON.parse("{not json") as unknown),
});
const FAKE: Source = { id: "fake", name: "Fake", homepage: "https://example.org", description: "Fake.", defaultTtlSeconds: 60, tools: [never, dies] };
const LIST: readonly Source[] = [...sources, FAKE];

type Protocols = readonly [typeof McpProtocol.v2025_11_25] | readonly [typeof McpProtocol.v2025_06_18];

function client(protocols: Protocols = [McpProtocol.v2025_11_25]) {
  return Effect.gen(function* () {
    const config = yield* AppConfig;
    return yield* McpTest.makeClient(toolRegistrations(config, LIST), { protocols });
  });
}

type Client = Effect.Success<ReturnType<typeof client>>;

const flush = Effect.promise(() => new Promise<void>((r) => setTimeout(r, 2)));

/** Run `effect` to its end, moving the test clock `stepMs` per round; fails the test past `maxMs` of clock time. */
function settle<A, E>(effect: Effect.Effect<A, E>, stepMs = 100, maxMs = 400_000) {
  return Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(effect);
    for (let t = 0; t <= maxMs && !fiber.pollUnsafe(); t += stepMs) {
      yield* flush;
      if (fiber.pollUnsafe()) break;
      yield* TestClock.adjust(stepMs);
    }
    yield* flush;
    if (!fiber.pollUnsafe()) throw new Error(`call still running after ${maxMs} ms of clock time`);
    return yield* Fiber.join(fiber);
  });
}

function texts(r: { content: ReadonlyArray<{ readonly type: string }> }): string[] {
  return r.content.map((c) => (c as unknown as { text: string }).text);
}

function call(c: Client, name: string, args: Record<string, unknown> = {}, stepMs?: number) {
  return settle(c.callTool({ name, arguments: args }), stepMs);
}

/** The stored row of `source` (one row expected): its fresh and stale ends. */
function onlyRow(source: string) {
  return Effect.gen(function* () {
    const rows = (yield* (yield* CacheStore).query(source, "SELECT fetched_at AS fetchedAt, fresh_until AS freshUntil, stale_until AS staleUntil FROM entries")) as Array<{
      fetchedAt: number;
      freshUntil: number;
      staleUntil: number;
    }>;
    expect(rows).toHaveLength(1);
    return rows[0] as { fetchedAt: number; freshUntil: number; staleUntil: number };
  });
}

/** Move the clock to `at` (epoch ms). */
function clockTo(at: number) {
  return Effect.gen(function* () {
    yield* TestClock.adjust(at - (yield* Clock.currentTimeMillis));
  });
}

/** A test on TestClock (starting at T0) whose fake upstream the body can switch with `sw.s.route`. */
function test_(name: string, f: (sw: ReturnType<typeof switchable>) => Effect.Effect<void, unknown, TestServices>, timeout = 20_000) {
  test(
    name,
    () => {
      const sw = switchable();
      return runTest(Effect.andThen(TestClock.setTime(T0), f(sw)), { clock: "test", route: sw.route });
    },
    timeout,
  );
}

describe("stale fallback (source down)", () => {
  test_("within the limit: the stored answer plus a stale block naming source, time, age and reason", (sw) =>
    Effect.gen(function* () {
      const c = yield* client();
      const first = yield* call(c, "tk_parties");
      expect(first.isError).toBe(false);
      const row = yield* onlyRow("tk");
      yield* clockTo(row.freshUntil + 1000);
      sw.s.route = down;
      world().calls.length = 0;
      const r = yield* call(c, "tk_parties");
      expect(r.isError).toBe(false);
      expect(texts(r)).toHaveLength(2);
      expect(texts(r)[0]).toBe(texts(first)[0] as string);
      expect(texts(r)[1]).toMatch(/^stale: tk data from 2026-12-17T12:00Z \(\d+ (min|h|d) old\); HTTP 503: /);
      expect(world().calls.length).toBe(4); // the first try and 3 retries, then the fallback
    }));

  test_("past the limit: the same error text as with nothing stored", (sw) =>
    Effect.gen(function* () {
      const c = yield* client();
      sw.s.route = down;
      const nothing = yield* call(c, "tk_parties");
      expect(nothing.isError).toBe(true);
      expect(texts(nothing)[0]).toMatch(/^tk upstream error \(HTTP 503\): /);
      yield* TestClock.adjust(120_000); // past the breaker window: the failure above no longer counts
      sw.s.route = healthy;
      expect((yield* call(c, "tk_parties")).isError).toBe(false);
      const row = yield* onlyRow("tk");
      yield* clockTo(row.staleUntil + 1000);
      sw.s.route = down;
      const past = yield* call(c, "tk_parties");
      expect(past.isError).toBe(true);
      expect(texts(past)).toEqual(texts(nothing));
    }));

  test_("a refusal never falls back: invalid JSON and an oversized body are errors even with a stored answer", (sw) =>
    Effect.gen(function* () {
      const c = yield* client();
      expect((yield* call(c, "tk_parties")).isError).toBe(false);
      const row = yield* onlyRow("tk");
      yield* clockTo(row.freshUntil + 1000);
      sw.s.route = () => text("<html>not json</html>", 200, "application/json");
      world().calls.length = 0;
      const invalid = yield* call(c, "tk_parties");
      expect(invalid.isError).toBe(true);
      expect(texts(invalid)).toHaveLength(1);
      expect(texts(invalid)[0]).toMatch(/^tk upstream error/);
      expect(world().calls.length).toBe(1); // never retried
      sw.s.route = () => new Response("{}", { headers: { "content-type": "application/json", "content-length": String(65 * 1024 * 1024) } });
      world().calls.length = 0;
      const big = yield* call(c, "tk_parties");
      expect(big.isError).toBe(true);
      expect(texts(big)).toHaveLength(1);
      expect(texts(big)[0]).toMatch(/^tk upstream error.*(large|bytes|MB)/);
      expect(world().calls.length).toBe(1);
      // neither counted toward the breaker
      expect((yield* (yield* Breaker).state("tk"))._tag).toBe("closed");
    }));
});

describe("breaker", () => {
  test_("5 failing calls open it, the 6th makes no request; other sources unaffected; the half-open probe recovers", (sw) =>
    Effect.gen(function* () {
      const c = yield* client();
      sw.s.route = (u, call) => (u.host.includes("tweedekamer") ? down(u, call) : healthy(u));
      for (let i = 0; i < 5; i++) expect((yield* call(c, "tk_parties")).isError).toBe(true);
      expect((yield* (yield* Breaker).state("tk"))._tag).toBe("open");
      world().calls.length = 0;
      const sixth = yield* call(c, "tk_parties");
      expect(sixth.isError).toBe(true);
      expect(texts(sixth)[0]).toMatch(/^tk upstream unavailable: cut off after repeated failures, retry in \d+ s$/);
      expect(world().calls).toHaveLength(0);
      // another source still answers, at once
      const other = yield* call(c, "rechtspraak_count");
      expect(other.isError).toBe(false);
      expect(world().calls.map((x) => new URL(x.url).host)).toEqual(["data.rechtspraak.nl"]);
      // 30 s later one probe goes through; the source is back, so it closes
      yield* TestClock.adjust(30_000);
      sw.s.route = healthy;
      world().calls.length = 0;
      expect((yield* call(c, "tk_parties")).isError).toBe(false);
      expect(world().calls).toHaveLength(1);
      expect((yield* (yield* Breaker).state("tk"))._tag).toBe("closed");
    }));

  test("a tk outage does not delay a cbs call (real time, tk hanging)", async () => {
    const started = { at: 0, ms: 0 };
    await runTest(
      Effect.gen(function* () {
        const c = yield* client();
        const tk = yield* Effect.forkChild(c.callTool({ name: "tk_parties", arguments: {} }));
        for (let i = 0; i < 200 && world().calls.length === 0; i++) yield* flush;
        expect(world().calls).toHaveLength(1);
        started.at = Date.now();
        const cbs = yield* c.callTool({ name: "cbs_search_tables", arguments: { query: "bevolking" } });
        started.ms = Date.now() - started.at;
        expect(cbs.isError).toBe(false);
        expect(tk.pollUnsafe()).toBeUndefined();
        yield* Fiber.interrupt(tk);
      }),
      { route: (u, call) => (u.host.includes("tweedekamer") ? hang(u, call) : healthy(u)) },
    );
    expect(started.ms).toBeLessThan(1000);
  });
});

describe("deadline", () => {
  test_("a hanging route with a stored answer: the stale answer before 60 s, not ToolTimeout", (sw) =>
    Effect.gen(function* () {
      const c = yield* client();
      expect((yield* call(c, "tk_parties")).isError).toBe(false);
      const row = yield* onlyRow("tk");
      yield* clockTo(row.freshUntil + 1000);
      sw.s.route = hang;
      const from = yield* Clock.currentTimeMillis;
      const r = yield* call(c, "tk_parties", {}, 500);
      const took = (yield* Clock.currentTimeMillis) - from;
      expect(r.isError).toBe(false);
      expect(texts(r)[1]).toMatch(/^stale: tk data from .*no time left within the tool's deadline/);
      expect(took).toBeLessThanOrEqual(55_500);
      expect(world().calls.every((x) => x.signal?.aborted)).toBe(true);
    }));

  test_("a hanging route with nothing stored: a clean deadline error by 60 s; the server keeps answering", (sw) =>
    Effect.gen(function* () {
      const c = yield* client();
      sw.s.route = hang;
      const from = yield* Clock.currentTimeMillis;
      const r = yield* call(c, "tk_parties", {}, 500);
      expect((yield* Clock.currentTimeMillis) - from).toBeLessThanOrEqual(60_000);
      expect(r.isError).toBe(true);
      expect(texts(r)).toEqual([expect.stringMatching(/^tk upstream error: .*no time left within the tool's deadline/)]);
      sw.s.route = healthy;
      expect((yield* call(c, "rechtspraak_count")).isError).toBe(false);
    }));

  test_("a handler that never ends: ToolTimeout at 60 s", () =>
    Effect.gen(function* () {
      const c = yield* client();
      const from = yield* Clock.currentTimeMillis;
      const r = yield* call(c, "fake_never", {}, 1000);
      expect((yield* Clock.currentTimeMillis) - from).toBe(60_000);
      expect(texts(r)).toEqual(["fake_never did not finish within 60 s"]);
    }));

  test_("cbs_query (180 s) is not cut at 60 s", (sw) =>
    Effect.gen(function* () {
      const c = yield* client();
      sw.s.route = hang;
      const fiber = yield* Effect.forkChild(c.callTool({ name: "cbs_query", arguments: { table: "85496NED" } }));
      for (let t = 0; t < 61_000; t += 500) {
        yield* flush;
        yield* TestClock.adjust(500);
      }
      yield* flush;
      expect(fiber.pollUnsafe()).toBeUndefined();
      const r = yield* settle(Fiber.join(fiber), 1000);
      expect(r.isError).toBe(true);
      expect(texts(r)[0]).not.toContain("within 60 s");
    }));
});

describe("cancellation and sharing", () => {
  test_("cancel mid-retry: no further requests", (sw) =>
    Effect.gen(function* () {
      const c = yield* client();
      sw.s.route = down;
      const fiber = yield* Effect.forkChild(c.callTool({ name: "tk_parties", arguments: {} }));
      for (let i = 0; i < 200 && world().calls.length === 0; i++) yield* flush;
      expect(world().calls).toHaveLength(1); // now waiting for its backoff
      yield* Fiber.interrupt(fiber);
      for (let i = 0; i < 20; i++) {
        yield* TestClock.adjust(5_000);
        yield* flush;
      }
      expect(world().calls).toHaveLength(1);
    }));

  test("two identical calls share one request; cancelling one leaves the other its answer", async () => {
    let release: (() => void) | undefined;
    await runTest(
      Effect.gen(function* () {
        const c = yield* client();
        const a = yield* Effect.forkChild(c.callTool({ name: "tk_parties", arguments: {} }));
        const b = yield* Effect.forkChild(c.callTool({ name: "tk_parties", arguments: {} }));
        for (let i = 0; i < 200 && world().calls.length === 0; i++) yield* flush;
        for (let i = 0; i < 10; i++) yield* flush;
        expect(world().calls).toHaveLength(1);
        yield* Fiber.interrupt(a);
        for (let i = 0; i < 10; i++) yield* flush;
        expect(world().calls[0]?.signal?.aborted).toBe(false);
        release?.();
        const r = yield* Fiber.join(b);
        expect(r.isError).toBe(false);
        expect(texts(r)[0]).toContain("ABC");
        expect(world().calls).toHaveLength(1);
      }),
      { route: (u) => new Promise<Response>((resolve) => (release = () => resolve(healthy(u)))) },
    );
  });
});

describe("429 Retry-After", () => {
  test_("Retry-After: 2 waits 2 s, then answers", (sw) =>
    Effect.gen(function* () {
      const c = yield* client();
      sw.s.route = (u) => (world().calls.length === 1 ? new Response("slow down", { status: 429, headers: { "retry-after": "2" } }) : healthy(u));
      const fiber = yield* Effect.forkChild(c.callTool({ name: "tk_parties", arguments: {} }));
      for (let i = 0; i < 200 && world().calls.length === 0; i++) yield* flush;
      yield* TestClock.adjust(1_900);
      yield* flush;
      expect(world().calls).toHaveLength(1);
      yield* TestClock.adjust(200);
      const r = yield* settle(Fiber.join(fiber));
      expect(world().calls).toHaveLength(2);
      expect(r.isError).toBe(false);
    }));

  test_("Retry-After: 120 fails at once", (sw) =>
    Effect.gen(function* () {
      const c = yield* client();
      sw.s.route = () => new Response("slow down", { status: 429, headers: { "retry-after": "120" } });
      const from = yield* Clock.currentTimeMillis;
      const r = yield* call(c, "tk_parties");
      expect((yield* Clock.currentTimeMillis) - from).toBeLessThan(1_000);
      expect(world().calls).toHaveLength(1);
      expect(texts(r)).toEqual(["tk upstream error (HTTP 429): rate limited; retry after 120 s"]);
    }));
});

describe("bad calls never end the server", () => {
  test_("bad params: isError naming the field from 2025-11-25, -32602 before; the next call succeeds", () =>
    Effect.gen(function* () {
      const c = yield* client();
      const r = yield* call(c, "rechtspraak_count", { limit: 1, groupBy: 7 });
      expect(r.isError).toBe(true);
      expect(texts(r).join("\n")).toContain('"groupBy"');
      expect((yield* call(c, "rechtspraak_count")).isError).toBe(false);
      const old = yield* client([McpProtocol.v2025_06_18]);
      const err = yield* Effect.flip(old.callTool({ name: "rechtspraak_count", arguments: { groupBy: 7 } }));
      expect(err.code).toBe(-32602);
      expect(err.message).toContain('"groupBy"');
      expect((yield* call(old, "rechtspraak_count")).isError).toBe(false);
    }));

  test_("an unknown tool is an error, the next call succeeds", () =>
    Effect.gen(function* () {
      const c = yield* client();
      const err = yield* Effect.exit(c.callTool({ name: "no_such_tool", arguments: {} }));
      expect(err._tag).toBe("Failure");
      expect((yield* call(c, "tk_parties")).isError).toBe(false);
    }));

  test_("a defect in a handler: the generic message, no stack; the next call succeeds", () =>
    Effect.gen(function* () {
      const c = yield* client();
      const r = yield* call(c, "fake_die");
      expect(r.isError).toBe(true);
      expect(texts(r)).toEqual(["Internal error while running the tool."]);
      expect((yield* call(c, "tk_parties")).isError).toBe(false);
    }));
});
