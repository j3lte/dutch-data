import { describe, expect, test } from "bun:test";
import { Clock, Effect, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";
import { Cache } from "../../src/core/cache/cache.ts";
import { CacheStore } from "../../src/core/cache/store.ts";
import { ToolInputError, UpstreamError } from "../../src/core/errors.ts";
import { Upstream } from "../../src/core/http/upstream.ts";
import { loggerLayer } from "../../src/core/log.ts";
import { runTool, type ToolOutcome } from "../../src/core/runner.ts";
import { intDefault, oneOf, optStr, str } from "../../src/core/schema.ts";
import { defineTool, type ToolDef } from "../../src/core/tool.ts";
import { formatResult } from "../../src/format.ts";
import { boundText } from "../../src/lib/output.ts";
import { json, runTest, world } from "../support/effect.ts";
import { nested } from "../support/nested.ts";

const T = { clock: "test" } as const;
const START = Date.parse("2026-12-17T12:00:00Z");
const HOUR = 3_600_000;
const MCP = { decode: false, deadline: true, format: "toon" } as const;
const CLI = { decode: true, deadline: false, format: "toon" } as const;
const DATA = { rows: [{ id: 1, name: "a" }, { id: 2, name: "b" }] };

/** Lets the fake fetch's promises and other real macrotasks settle. */
const flush = Effect.promise(() => new Promise<void>((r) => setTimeout(r, 1)));

function fake(over: Partial<ToolDef> & Pick<ToolDef, "handler">): ToolDef {
  return defineTool({ name: "fake_tool", description: "Fake.", parameters: Schema.Struct({}), readOnly: true, ...over });
}

/** Run `effect` in a fiber, advancing the TestClock until it is done; its value and the clock time it ended at. */
function drive<A, E, R>(effect: Effect.Effect<A, E, R>, stepMs = 1000, maxSteps = 1000) {
  return Effect.gen(function* () {
    const timed = effect.pipe(Effect.flatMap((value) => Effect.map(Clock.currentTimeMillis, (at) => ({ value, at }))));
    const fiber = yield* Effect.forkChild(timed);
    for (let i = 0; i < maxSteps; i++) {
      yield* flush;
      if (fiber.pollUnsafe()) return yield* Fiber.join(fiber);
      yield* TestClock.adjust(stepMs);
    }
    throw new Error("fiber did not finish");
  });
}

/** Log lines written while `effect` runs, at debug level. */
function withLogs<A, E, R>(effect: Effect.Effect<A, E, R>) {
  const lines: string[] = [];
  return effect.pipe(
    Effect.provide(loggerLayer("debug", (l) => lines.push(l))),
    Effect.map((value) => ({ value, lines })),
  );
}

function putRow(source: string, key: string, value: unknown, fetchedAt: number, staleUntil: number) {
  return CacheStore.use((s) => s.put(source, { key, body: JSON.stringify(value), fetchedAt, freshUntil: fetchedAt + 1000, staleUntil }));
}

function down(source: string) {
  return Effect.fail(new UpstreamError({ source, status: 503, message: "503: down", reason: "status" }));
}

describe("runTool", () => {
  test("success: TOON text, not an error, no stale lines; debug log with ms", async () => {
    const { value, lines } = await runTest(withLogs(runTool(fake({ handler: () => Effect.succeed(DATA) }), {}, MCP)));
    expect(value).toEqual({ text: formatResult(DATA, "toon"), stale: [], isError: false });
    expect(value.text.startsWith("{")).toBe(false);
    expect(lines.some((l) => / DEBUG tool tool=fake_tool ms=\d+$/.test(l))).toBe(true);
  });

  test("text cut through an emoji is not an error in TOON", async () => {
    const tool = fake({ handler: () => Effect.succeed({ tekst: boundText("ab\ud83d\ude00cd", 3).text }) });
    const out = await runTest(runTool(tool, {}, MCP));
    expect(out).toEqual({ text: "tekst: ab\ufffd", stale: [], isError: false });
  });

  test("format json is used when asked", async () => {
    const out = await runTest(runTool(fake({ handler: () => Effect.succeed(DATA) }), {}, { ...MCP, format: "json" }));
    expect(out.text).toBe(formatResult(DATA, "json"));
  });

  test("a tool with outputFormat json answers JSON even with format toon", async () => {
    const out = await runTest(runTool(fake({ outputFormat: "json", handler: () => Effect.succeed(DATA) }), {}, MCP));
    expect(out.text).toBe(formatResult(DATA, "json"));
    expect(JSON.parse(out.text)).toEqual(DATA);
  });

  test("ToolInputError: isError with message and hint, info log", async () => {
    const tool = fake({ handler: () => Effect.fail(new ToolInputError({ message: "msg", hint: "hint" })) });
    const { value, lines } = await runTest(withLogs(runTool(tool, {}, MCP)));
    expect(value).toEqual({ text: "msg\nhint", stale: [], isError: true });
    expect(lines.some((l) => l.includes(" INFO tool error tool=fake_tool error="))).toBe(true);
  });

  test("a result nested too deeply is a tool error, not an internal one", async () => {
    const out = await runTest(runTool(fake({ handler: () => Effect.succeed(nested("rows", 65)) }), {}, MCP));
    expect(out).toEqual({ text: "the result is very deeply nested (over 64 levels) and cannot be shown\nAsk for a smaller part of the data, or open the source's own URL.", stale: [], isError: true });
  });

  test("UpstreamError: today's client message", async () => {
    const out = await runTest(runTool(fake({ handler: () => down("tk") }), {}, MCP));
    expect(out).toEqual({ text: "tk upstream error (HTTP 503): 503: down", stale: [], isError: true });
  });

  test("a defect: generic message, never the stack; error log with the cause", async () => {
    const tool = fake({ handler: () => Effect.die(new Error("boom secret")) });
    const { value, lines } = await runTest(withLogs(runTool(tool, {}, MCP)));
    expect(value).toEqual({ text: "Internal error while running the tool.", stale: [], isError: true });
    const failed = lines.find((l) => l.includes(" ERROR tool failed tool=fake_tool"));
    expect(failed).toContain("boom secret");
  });

  test("a thrown exception in the handler is a defect too", async () => {
    const tool = fake({
      handler: () =>
        Effect.sync(() => {
          throw new TypeError("bad");
        }),
    });
    const out = await runTest(runTool(tool, {}, MCP));
    expect(out).toEqual({ text: "Internal error while running the tool.", stale: [], isError: true });
  });

  test("deadline: a handler that never ends times out at deadlineSeconds", () =>
    runTest(
      Effect.gen(function* () {
        const tool = fake({ name: "cbs_query", deadlineSeconds: 180, handler: () => Effect.never });
        const { value, at } = yield* drive(runTool(tool, {}, MCP));
        expect(value).toEqual({ text: "cbs_query did not finish within 180 s", stale: [], isError: true });
        expect(at).toBe(180_000);
      }),
      T,
    ));

  test("deadline: deadlineFor picks the deadline per input (60 s for a light call of a 180 s tool)", () =>
    runTest(
      Effect.gen(function* () {
        const tool = fake({
          name: "tk_questions",
          deadlineSeconds: 180,
          deadlineFor: (i: { groupBy?: string }) => (i.groupBy ? 180 : 60),
          handler: () => Effect.never,
        } as Partial<ToolDef> & Pick<ToolDef, "handler">);
        const light = yield* drive(runTool(tool, {}, MCP));
        expect(light.value.text).toBe("tk_questions did not finish within 60 s");
        expect(light.at).toBe(60_000);
        const heavy = yield* drive(runTool(tool, { groupBy: "lid" }, MCP));
        expect(heavy.value.text).toBe("tk_questions did not finish within 180 s");
        expect(heavy.at).toBe(240_000);
      }),
      T,
    ));

  test("deadline: 60 s by default", () =>
    runTest(
      Effect.gen(function* () {
        const { value, at } = yield* drive(runTool(fake({ handler: () => Effect.never }), {}, MCP));
        expect(value.text).toBe("fake_tool did not finish within 60 s");
        expect(at).toBe(60_000);
      }),
      T,
    ));

  test("no deadline (CLI): a handler that never ends never times out", () =>
    runTest(
      Effect.gen(function* () {
        const tool = fake({ name: "cbs_query", deadlineSeconds: 180, handler: () => Effect.never });
        const fiber = yield* Effect.forkChild(runTool(tool, {}, CLI));
        yield* TestClock.adjust("1 hour");
        yield* flush;
        expect(fiber.pollUnsafe()).toBeUndefined();
        yield* Fiber.interrupt(fiber);
      }),
      T,
    ));

  test("a stale cached value: one stale line naming source, time, age and reason", () =>
    runTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(START);
        yield* putRow("tk", "k", { v: 1 }, START - 6 * HOUR, START + HOUR);
        const tool = fake({ handler: () => Cache.use((c) => c.cached({ source: "tk", key: "k", ttlSeconds: 600 }, down("tk"))) });
        const out: ToolOutcome = yield* runTool(tool, {}, MCP);
        expect(out.isError).toBe(false);
        expect(out.text).toBe(formatResult({ v: 1 }, "toon"));
        expect(out.stale).toEqual(["stale: tk data from 2026-12-17T06:00Z (6 h old); HTTP 503: 503: down"]);
        expect(out.stale[0]?.startsWith("stale: tk data from")).toBe(true);
      }),
      T,
    ));

  test("stale lines: one per source, the oldest fetchedAt kept", () =>
    runTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(START);
        yield* putRow("tk", "a", 1, START - 2 * HOUR, START + HOUR);
        yield* putRow("tk", "b", 2, START - 5 * HOUR, START + HOUR);
        yield* putRow("cbs", "c", 3, START - 3 * HOUR, START + HOUR);
        function read(source: string, key: string) {
          return Cache.use((c) => c.cached({ source, key, ttlSeconds: 600 }, down(source)));
        }
        const tool = fake({ handler: () => Effect.all([read("tk", "a"), read("tk", "b"), read("cbs", "c")]) });
        const out = yield* runTool(tool, {}, MCP);
        expect(out.stale).toEqual([
          "stale: tk data from 2026-12-17T07:00Z (5 h old); HTTP 503: 503: down",
          "stale: cbs data from 2026-12-17T09:00Z (3 h old); HTTP 503: 503: down",
        ]);
      }),
      T,
    ));

  test("each call gets its own stale notes", () =>
    runTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(START);
        yield* putRow("tk", "k", 1, START - HOUR, START + HOUR);
        const stale = fake({ handler: () => Cache.use((c) => c.cached({ source: "tk", key: "k", ttlSeconds: 600 }, down("tk"))) });
        expect((yield* runTool(stale, {}, MCP)).stale).toHaveLength(1);
        expect((yield* runTool(fake({ handler: () => Effect.succeed(1) }), {}, MCP)).stale).toEqual([]);
      }),
      T,
    ));

  describe("decode", () => {
    const params = Schema.Struct({ name: str("Name.", { min: 2 }), limit: intDefault("Limit.", 20, { min: 1, max: 100 }) });
    const echo = defineTool({
      name: "echo",
      description: "Echo.",
      parameters: params,
      readOnly: true,
      handler: (input) => Effect.succeed({ name: input.name, limit: input.limit }),
    });

    test("decodes with defaults", async () => {
      const out = await runTest(runTool(echo, { name: "ab" }, CLI));
      expect(out).toEqual({ text: formatResult({ name: "ab", limit: 20 }, "toon"), stale: [], isError: false });
    });

    test("an unknown property is refused, with a hint on the parameter names", async () => {
      const out = await runTest(runTool(echo, { name: "ab", extra: true }, CLI));
      expect(out.isError).toBe(true);
      expect(out.text).toStartWith("invalid input:\n  extra: ");
      expect(out.text).toEndWith("\n`extra` is not a parameter of this tool. Parameters: name, limit.");
    });

    test("a common alias is renamed before decoding; an alias next to its parameter is refused with a hint", async () => {
      const table = fake({ name: "fake_table", parameters: Schema.Struct({ table: str("Table.") }), handler: (i) => Effect.succeed(i) });
      const ok = await runTest(runTool(table, { id: "85036NED" }, CLI));
      expect(ok).toEqual({ text: formatResult({ table: "85036NED" }, "toon"), stale: [], isError: false });
      const both = await runTest(runTool(table, { table: "a", id: "b" }, CLI));
      expect(both.isError).toBe(true);
      expect(both.text).toEndWith("\n`id` is another name for `table`: send only `table`.");
    });

    test("a long list of wrong items: the first 20 issues and hints, then how many more issues there are", async () => {
      const levels = fake({ parameters: Schema.Struct({ level: Schema.Array(Schema.Literals(["gemeente", "wijk"])) }), handler: () => Effect.succeed(null) });
      const out = await runTest(runTool(levels, { level: Array<string>(1000).fill("Gemeente") }, CLI));
      const lines = out.text.split("\n");
      expect(lines.filter((l) => l.startsWith("  level."))).toHaveLength(20);
      expect(lines[21]).toBe("  … 980 more issues");
      expect(lines.filter((l) => l.includes("did you mean"))).toHaveLength(20);
      expect(lines).toHaveLength(42);
    });

    test("20 enum hints do not hide the hint for an unknown parameter", async () => {
      const levels = fake({ parameters: Schema.Struct({ level: Schema.Array(Schema.Literals(["gemeente", "wijk"])) }), handler: () => Effect.succeed(null) });
      const out = await runTest(runTool(levels, { level: Array<string>(30).fill("Gemeente"), extra: 1 }, CLI));
      expect(out.text).toContain("`extra` is not a parameter of this tool.");
    });

    test("a bad field: ToolInputError naming the field and the reason", async () => {
      const out = await runTest(runTool(echo, { name: "ab", limit: 0 }, CLI));
      expect(out.isError).toBe(true);
      expect(out.text).toBe("invalid input:\n  limit: Expected a value between 1 and 100");
    });

    test("a wrong enum value appends a did-you-mean line after the unchanged message", async () => {
      const levelTool = fake({
        parameters: Schema.Struct({ level: oneOf("Level.", ["nederland", "landsdeel", "gemeente"]), limit: intDefault("Hits.", 20, { min: 1, max: 100 }) }),
        handler: () => Effect.succeed(null),
      });
      const wrong = await runTest(runTool(levelTool, { level: "Gemeente" }, CLI));
      expect(wrong.isError).toBe(true);
      expect(wrong.text).toStartWith('invalid input:\n  level: Expected "nederland" | "landsdeel" | "gemeente"');
      expect(wrong.text).toEndWith('\nDid you mean "gemeente"?');
      // a valid enum value with another field wrong: no hint
      const other = await runTest(runTool(levelTool, { level: "gemeente", limit: 0 }, CLI));
      expect(other.text).toBe("invalid input:\n  limit: Expected a value between 1 and 100");
      // nothing near: the message stays as it was
      const far = await runTest(runTool(levelTool, { level: "municipality" }, CLI));
      expect(far.text).not.toContain("Did you mean");
    });

    test("a missing field and a wrong type are both listed", async () => {
      const out = await runTest(runTool(echo, { limit: "x" }, CLI));
      expect(out.isError).toBe(true);
      expect(out.text).toContain("\n  name: Missing key");
      expect(out.text).toContain("\n  limit: Expected number");
    });

    test("decode false passes the input through (McpServer decoded it already)", async () => {
      const out = await runTest(runTool(echo, { name: "x", limit: 999 }, MCP));
      expect(out.text).toBe(formatResult({ name: "x", limit: 999 }, "toon"));
    });
  });

  describe("argument length cap", () => {
    let ran = 0;
    const capped = defineTool({
      name: "capped",
      description: "Capped.",
      parameters: Schema.Struct({ query: str("Query."), filter: optStr("Filter.") }),
      readOnly: true,
      argLimits: { filter: 4000 },
      handler: () => {
        ran++;
        return Effect.succeed("ran");
      },
    });

    test.each([
      ["CLI", CLI],
      ["MCP", MCP],
    ] as const)("%s: an overlong argument is refused before the handler runs, naming the argument and the limit", async (_, o) => {
      ran = 0;
      const out = await runTest(runTool(capped, { query: "x".repeat(2001) }, o));
      expect(out.isError).toBe(true);
      expect(out.text).toBe("invalid input:\n  query: too long: 2001 characters, at most 2000\nShorten it: narrow the query, or split it over several calls.");
      expect(ran).toBe(0);
    });

    test("the tool's own per-argument limit replaces the default", async () => {
      ran = 0;
      expect((await runTest(runTool(capped, { query: "x", filter: "f".repeat(4000) }, CLI))).isError).toBe(false);
      expect(ran).toBe(1);
      const out = await runTest(runTool(capped, { query: "x", filter: "f".repeat(4001) }, CLI));
      expect(out.text).toStartWith("invalid input:\n  filter: too long: 4001 characters, at most 4000");
    });

    test("a tool without parameters is covered too (keys and nested values)", async () => {
      const bare = fake({ handler: () => Effect.succeed(1) });
      const out = await runTest(runTool(bare, { extra: { deep: ["y".repeat(2001)] } }, MCP));
      expect(out.text).toStartWith("invalid input:\n  extra.deep.0: too long: 2001 characters, at most 2000");
    });
  });

  test("end to end: upstream hangs under the deadline; the attempt is cut at deadline - 5 s and the stale value answers", () =>
    runTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(START);
        const tool = fake({
          name: "tk_fake",
          handler: () => Upstream.use((u) => u.json<{ v: number }>({ source: "tk", url: "https://tk.test/x", timeoutMs: 120_000, cache: { key: "x", ttlSeconds: 600 } })),
        });
        // first call stores the value
        expect((yield* runTool(tool, {}, MCP)).text).toBe(formatResult({ v: 1 }, "toon"));
        yield* TestClock.adjust("30 minutes");
        const t0 = yield* Clock.currentTimeMillis;
        const { value, at } = yield* drive(runTool(tool, {}, MCP));
        expect(value.isError).toBe(false);
        expect(value.text).toBe(formatResult({ v: 1 }, "toon"));
        expect(value.stale).toHaveLength(1);
        expect(value.stale[0]).toStartWith("stale: tk data from 2026-12-17T12:00Z (30 min old); ");
        expect(value.stale[0]).toContain("deadline");
        expect(at - t0).toBe(55_000);
        // the hanging fetch was aborted
        expect(world().calls[1]?.signal?.aborted).toBe(true);
      }),
      {
        ...T,
        route: (_url, call) =>
          world().calls.length === 1
            ? json({ v: 1 })
            : new Promise<Response>((_resolve, reject) => call.signal?.addEventListener("abort", () => reject(call.signal?.reason))),
      },
    ));
});
