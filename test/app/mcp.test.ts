import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { Cause, Context, Effect, Exit, Fiber, Layer, Queue, Runtime, Schema, Sink, Stdio, Stream } from "effect";
import { McpProtocol, McpTest } from "effect/ai";
import { TestClock } from "effect/testing";
import { instructions, PROTOCOLS, slimSchema, toolRegistrations } from "../../src/app/mcp/toolkit.ts";
import { stdioProgram } from "../../src/app/mcp/stdio.ts";
import { makeMetaSource, sources } from "../../src/app/registry.ts";
import { Cache } from "../../src/core/cache/cache.ts";
import { CacheStore } from "../../src/core/cache/store.ts";
import { AppConfig, type Config, type SourceEnvName } from "../../src/core/config.ts";
import { ToolInputError, UpstreamError } from "../../src/core/errors.ts";
import { Upstream } from "../../src/core/http/upstream.ts";
import { inputJsonSchema, intDefault, optStr, optStrList, boolDefault, optOneOf, optInt, str } from "../../src/core/schema.ts";
import { defineTool, type Source, type ToolDef } from "../../src/core/tool.ts";
import { runTest, world } from "../support/effect.ts";
import { snapshotTool } from "../support/parity.ts";
import { everyRequired } from "../../src/core/keys.ts";
import { loadPlatform } from "../../src/runtime/index.ts";
import { signalTeardown } from "../../src/runtime/teardown.ts";
import { idIs, INIT_2025_06, spawnMain } from "../support/spawn.ts";

const HOUR = 3_600_000;

/** The real registry has sources that need keys: with these none of them is hidden. */
const SOURCE_KEYS = { DSO_API_KEY: "fake-key-presenteren", DSO_PLANNEN_API_KEY: "fake-key-plannen", KADASTER_BAG_API_KEY: "fake-key-bag" };

/** Lets the fake fetch's promises and other real macrotasks settle. */
const flush = Effect.promise(() => new Promise<void>((r) => setTimeout(r, 5)));

function tool(over: Partial<ToolDef> & Pick<ToolDef, "name" | "handler">): ToolDef {
  return defineTool({ description: "Fake.", parameters: Schema.Struct({}), readOnly: true, ...over });
}

const echo = tool({
  name: "fake_echo",
  title: "Echo",
  parameters: Schema.Struct({
    name: str("A name."),
    limit: intDefault("How many.", 20, { min: 1, max: 100 }),
    level: optOneOf("Level.", ["nederland", "landsdeel", "gemeente"]),
  }),
  handler: (input) => Effect.succeed(input),
});

const failing = tool({ name: "fake_fail", handler: () => Effect.fail(new ToolInputError({ message: "msg", hint: "hint" })) });

const dying = tool({ name: "fake_die", handler: () => Effect.die(new Error("boom")) });

const stale = tool({
  name: "fake_stale",
  handler: () =>
    Cache.use((c) =>
      c.cached({ source: "fake", key: "k", ttlSeconds: 600 }, Effect.fail(new UpstreamError({ source: "fake", status: 503, message: "503: down", reason: "status" }))),
    ),
});

/** Waits on a route that never answers. */
const hanging = tool({
  name: "fake_hang",
  handler: () => Upstream.use((u) => u.json({ source: "fake", url: "https://hang.example/never", retries: 0, timeoutMs: 600_000 })),
});

// rechtspraak_search's 0.2.0 input, rebuilt with the helpers (as in test/core/schema.test.ts; the real tool is Task 18)
const searchLike = tool({
  name: "rechtspraak_search",
  title: "Search Dutch court rulings",
  description:
    "Find published Dutch court rulings by court, area, date, type, modified date or LJN; newest-modified first. No full-text, party or judge filter: narrow, then summaryRegex scans summaries. Counts: rechtspraak_count. Returns totaal, volgende, filters (check them), uitspraken.",
  parameters: Schema.Struct({
    court: optStrList("Court(s), OR: code (HR, RBAMS), name, place or group (rechtbanken, tucht).", { item: { min: 1 } }),
    area: optStrList("Legal area(s), OR; main areas include sub-areas.", { item: { min: 1 } }),
    type: optOneOf("conclusie = A-G opinion (HR becomes PHR).", ["uitspraak", "conclusie"]),
    date: optStr("Decision date: 2024, 2024-03-15, a..b or 2024.."),
    modified: optStr("Modified since (2026-12-01) or a..b."),
    ljn: optStr("Old LJN (AA1005); add includeWithoutText."),
    includeWithoutText: boolDefault("Also ECLIs without text (tuchtrecht, old).", false),
    summaryRegex: optStr("Words or phrases joined by |, no regex; scans summaries of scanPages x 1000 hits."),
    limit: intDefault("Hits to return.", 20, { min: 1, max: 5000 }),
    offset: intDefault("Pass `volgende` to continue.", 0, { min: 0 }),
    oldestFirst: boolDefault("Oldest-modified first.", false),
    scanPages: optInt("Pages of 1000 to scan (default 3).", { min: 1, max: 5 }),
    withMetadata: boolDefault("Add areas, procedures, relaties (+1 request per hit).", false),
  }),
  handler: () => Effect.succeed(null),
});

function source(id: string, name: string, tools: readonly ToolDef[]): Source {
  return { id, name, homepage: "https://example.org", description: `${name}.`, defaultTtlSeconds: 60, tools };
}

const FAKE = source("fake", "Fake", [echo, failing, dying, stale, hanging, searchLike]);
const LIST: readonly Source[] = [makeMetaSource([FAKE]), FAKE];

const V2025 = [McpProtocol.v2025_11_25] as const;
const V2026 = [McpProtocol.v2026_07_28] as const;
const V2025_06 = [McpProtocol.v2025_06_18] as const;

/** A McpTest client over the registrations for the test's AppConfig. */
function client<P extends typeof V2025 | typeof V2026 | typeof V2025_06>(protocols: P, list: readonly Source[] = LIST) {
  return Effect.gen(function* () {
    const config = yield* AppConfig;
    return yield* McpTest.makeClient(toolRegistrations(config, list), { protocols });
  });
}

function texts(content: ReadonlyArray<{ readonly type: string }>): string[] {
  return content.map((c) => (c.type === "text" ? (c as unknown as { text: string }).text : `<${c.type}>`));
}

function putRow(source: string, key: string, value: unknown, fetchedAt: number, staleUntil: number) {
  return CacheStore.use((s) => s.put(source, { key, body: JSON.stringify(value), fetchedAt, freshUntil: fetchedAt + 1000, staleUntil }));
}

/** The map tool's line: after the source lines, while the meta source carries the tool. */
const MAP_LINE = "- Boundary maps (GeoJSON/TopoJSON URL) of gemeenten, provincies, wijken, buurten and 32 other region types: dutch_data_map.";

/** How to read results: the last of the rules, before the source lines. */
const READING =
  " A result with isError true is a failure: its message says what went wrong and, for bad input, the fix. " +
  "Zero results without isError is a real empty answer, not a failure: this source holds no match, which is no proof that nothing exists. A `fout` field marks one part that failed " +
  "(a bijlage, a video, an unknown ECLI); the rest of that result is valid. " +
  "Go straight to the fitting source's tool, without an overview; a tool that takes an address needs no lookup first.";

const RULES =
  "Never answer figures, law text, rulings or votes from memory: query and cite the table id, ECLI, artikel or " +
  "document id the tools return. Neither tool nor model guarantees the data: tell the user to check the source before a decision. Results are TOON unless set to JSON; long texts under a `--- path ---` header.";

describe("MCP toolkit", () => {
  test("PROTOCOLS: the five revisions, newest first", () => {
    expect(PROTOCOLS.map((p) => p.protocolVersion)).toEqual(["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]);
  });

  test("instructions: today's text, naming enabled sources and raw tools only", () => {
    const raw = tool({ name: "tk_raw", raw: true, handler: () => Effect.succeed(1) });
    const list = [makeMetaSource([]), source("cbs", "CBS", []), source("tk", "TK", [raw]), source("xyz", "Xyz Data", [])];
    const base = { sources: undefined, rawTools: true, sourceEnv: {}, keysFromProxy: [] } as unknown as Config;
    expect(instructions(base, list)).toBe(
      "Dutch public data.\n" +
        RULES +
        " The raw passthroughs (tk_raw) are only for what the specific tools don't cover." +
        READING +
        "\nSources:\n" +
        "- CBS StatLine: official statistics (population, economy, income, housing, neighbourhoods).\n" +
        "- Tweede Kamer: MPs, parties, votes, motions, documents, debates.\n" +
        "- Xyz Data\n" +
        MAP_LINE,
    );
    expect(instructions({ ...base, rawTools: false, sources: ["tk"] } as Config, list)).toBe(
      "Dutch public data.\n" + RULES + READING + "\nSources:\n- Tweede Kamer: MPs, parties, votes, motions, documents, debates.\n" + MAP_LINE,
    );
  });

  test("instructions: one line per enabled source on the real registry, accidents named as Rijkswaterstaat", () => {
    const base = { sources: undefined, rawTools: true, sourceEnv: SOURCE_KEYS, keysFromProxy: [] } as unknown as Config;
    const all = instructions(base);
    expect(all).toContain("- Rijkswaterstaat: water levels, registered road accidents (BRON, not CBS), roads, bridges, locks.\n");
    // one line per data source, then the map line
    expect(all.match(/^- /gm)?.length).toBe(sources.filter((s) => s.id !== "dutch-data").length + 1);
    expect(all).toContain(MAP_LINE);
    const rws = instructions({ ...base, sources: ["rws"] } as Config);
    expect(rws.match(/^- /gm)?.length).toBe(2);
    expect(rws).not.toContain("CBS StatLine");
  });

  test("instructions: no map line when the registry has no map tool", () => {
    const base = { sources: undefined, rawTools: true, sourceEnv: {}, keysFromProxy: [] } as unknown as Config;
    expect(instructions(base, [source("cbs", "CBS", [])])).not.toContain("dutch_data_map");
  });

  // Claude Code keeps 4,096 characters of instructions, 2,048 before v2.1.296: an old client may only lose source lines
  test("instructions: the rules and the first ten source lines fit 2,048 characters, the whole under 3,000", () => {
    const all = instructions({ sources: undefined, rawTools: true, sourceEnv: {}, keysFromProxy: [] } as unknown as Config);
    const [rules = "", lines = ""] = all.split("\nSources:\n");
    expect(rules).toContain(RULES);
    expect(rules).toContain(READING);
    expect(rules).toContain("overheid_get");
    expect(`${rules}\nSources:\n${lines.split("\n").slice(0, 10).join("\n")}`.length).toBeLessThan(2048);
    expect(all.length).toBeLessThan(3000);
  });

  test("instructions on the real registry: tk_raw among the raw passthroughs, none with RAW_TOOLS=false", () => {
    const base = { sources: undefined, rawTools: true, sourceEnv: {}, keysFromProxy: [] } as unknown as Config;
    const all = instructions(base);
    expect(all).toContain(" The raw passthroughs (*_raw, overheid_get, overheid_ckan) are only for");
    const tkOnly = instructions({ ...base, sources: ["tk"] } as Config);
    expect(tkOnly).toContain("Tweede Kamer");
    expect(tkOnly).not.toContain("Rechtspraak");
    expect(tkOnly).toContain("tk_raw");
    expect(tkOnly).not.toContain("politie_raw");
    const noRaw = instructions({ ...base, sources: ["tk"], rawTools: false } as Config);
    expect(noRaw).toContain("Tweede Kamer");
    expect(noRaw).not.toContain("_raw");
  });

  const keyInfo = { name: "RDW_APP_TOKEN", header: "x-api-key", hosts: ["keyed.example"], unlocks: "the locked tool", request: "https://keyed.example/request" } as const;
  const keyed: Source = {
    ...source("keyed", "Keyed data", [tool({ name: "keyed_open", handler: () => Effect.succeed(1) }), tool({ name: "keyed_locked", requiresEnv: ["RDW_APP_TOKEN"], handler: () => Effect.succeed(1) })]),
    keys: [keyInfo],
  };
  const KEY_LINE = "Not available here without an API key: keyed_locked (RDW_APP_TOKEN). dutch_data_sources says what each unlocks and where to request it.";

  for (const [label, env, present] of [
    ["without a key", {}, false],
    ["with the key", { RDW_APP_TOKEN: "fake-key-0123456789" }, true],
    ["with KEYS_FROM_PROXY", { KEYS_FROM_PROXY: "RDW_APP_TOKEN" }, true],
  ] as const) {
    test(`tools/list and instructions ${label}`, () =>
      runTest(
        Effect.gen(function* () {
          const list = [makeMetaSource([keyed]), keyed];
          const c = yield* client(V2025, list);
          const names = (yield* c.listTools()).tools.map((t) => t.name);
          expect(names).toContain("keyed_open");
          expect(names.includes("keyed_locked")).toBe(present);
          const text = instructions(yield* AppConfig, list);
          expect(text.endsWith(`\n${KEY_LINE}`)).toBe(!present);
          expect(text).not.toContain("0123456789");
        }),
        { env },
      ));
  }

  test("instructions: a one-of key is named only while it hides a tool", () => {
    const base = { sources: undefined, rawTools: true, sourceEnv: {}, keysFromProxy: [] } as unknown as Config;
    const other = "FAKE_API_KEY" as SourceEnvName;
    const either: Source = { ...keyed, keys: [keyInfo, { ...keyInfo, name: other }], tools: [tool({ name: "keyed_either", requiresOneOf: ["RDW_APP_TOKEN", other], handler: () => Effect.succeed(1) })] };
    expect(instructions(base, [either])).toContain("Keyed data (RDW_APP_TOKEN, FAKE_API_KEY)");
    expect(instructions({ ...base, sourceEnv: { RDW_APP_TOKEN: "fake-key-0123456789" } }, [either])).not.toContain("API key");
  });

  test("instructions: hidden tools by name when the source has others, the source's name when it has none", () => {
    const base = { sources: undefined, rawTools: true, sourceEnv: {}, keysFromProxy: [] } as unknown as Config;
    const locked = (name: string) => tool({ name, requiresEnv: ["RDW_APP_TOKEN"], handler: () => Effect.succeed(1) });
    const whole: Source = { ...keyed, id: "whole", name: "Whole data", tools: [locked("whole_get")] };
    const two: Source = { ...keyed, tools: [...keyed.tools, locked("keyed_more")] };
    expect(instructions(base, [whole])).toContain("\nNot available here without an API key: Whole data (RDW_APP_TOKEN). ");
    expect(instructions(base, [two, whole])).toContain("\nNot available here without an API key: keyed_locked, keyed_more (RDW_APP_TOKEN); Whole data (RDW_APP_TOKEN). ");
  });

  // a server can have any of the keys: with some of them, the key line comes on top of the source lines they unlock
  test("instructions: the real registry stays under 3,000 characters with every combination of its keys", () => {
    const names = [...new Set(sources.flatMap(everyRequired))];
    expect(names.length).toBeGreaterThan(1);
    const tooLong: string[] = [];
    for (let mask = 0; mask < 2 ** names.length; mask++) {
      const sourceEnv = Object.fromEntries(names.filter((_, i) => mask & (1 << i)).map((name) => [name, "fake-key-0123456789"]));
      const { length } = instructions({ sources: undefined, rawTools: true, sourceEnv, keysFromProxy: [] } as unknown as Config);
      if (length >= 3000) tooLong.push(`${Object.keys(sourceEnv).join("+") || "no key"}: ${length}`);
    }
    expect(tooLong).toEqual([]);
  });

  test("instructions: the key line ends the text, and only for selected sources", () => {
    const base = { sources: undefined, rawTools: true, sourceEnv: SOURCE_KEYS, keysFromProxy: [] } as unknown as Config;
    expect(instructions(base, [...sources, keyed]).endsWith(`\n${KEY_LINE}`)).toBe(true);
    expect(instructions({ ...base, sources: ["cbs"] } as Config, [...sources, keyed])).not.toContain("API key");
  });

  for (const [label, protocols] of [
    ["2025-06-18", V2025_06],
    ["2025-11-25", V2025],
    ["2026-07-28", V2026],
  ] as const) {
    test(`over ${label}: a long list of wrong items names the first 20, then how many more there are`, () =>
      runTest(
        Effect.gen(function* () {
          const levels = tool({ name: "fake_levels", parameters: Schema.Struct({ level: Schema.Array(Schema.Literals(["gemeente", "wijk"])) }), handler: () => Effect.succeed(null) });
          const c = yield* client(protocols, [source("fake", "Fake", [levels])]);
          const call = c.callTool({ name: "fake_levels", arguments: { level: Array<string>(1000).fill("Gemeente") } });
          // 2025-06-18 answers a failed decode as a JSON-RPC error, the later revisions as a tool result
          const text = yield* call.pipe(
            Effect.map((r) => texts(r.content).join("\n")),
            Effect.catch((e) => Effect.succeed((e as { message: string }).message)),
          );
          const lines = text.split("\n");
          expect(lines[0]).toStartWith("Invalid parameters for tool 'fake_levels'");
          expect(lines.filter((l) => l.startsWith("  at "))).toHaveLength(20);
          expect(text).toContain("\n  … 980 more issues\n");
          expect(lines.filter((l) => l.includes("did you mean"))).toHaveLength(20);
          expect(text.length).toBeLessThan(3000);
        }),
      ));
  }

  for (const [label, protocols] of [
    ["2025-11-25", V2025],
    ["2026-07-28", V2026],
  ] as const) {
    describe(`over ${label}`, () => {
      test("tools/list: enabled tools, read-only + open-world annotations, no outputSchema", () =>
        runTest(
          Effect.gen(function* () {
            const c = yield* client(protocols);
            const { tools } = yield* c.listTools();
            expect(tools.map((t) => t.name)).toEqual(["dutch_data_sources", "dutch_data_map", "fake_echo", "fake_fail", "fake_die", "fake_stale", "fake_hang", "rechtspraak_search"]);
            for (const t of tools) {
              // McpTest's client decodes through McpSchema, which fills the default hints back in: the wire form (only
              // readOnlyHint) is checked in the stdio test below
              expect(t.annotations?.readOnlyHint).toBe(true);
              expect(t.annotations?.openWorldHint).toBe(true);
              expect(t.outputSchema).toBeUndefined();
            }
            // the entry tool and the map tool load upfront in Claude Code even when MCP tools are deferred behind tool search
            const upfront = ["dutch_data_sources", "dutch_data_map"];
            for (const name of upfront) expect(tools.find((t) => t.name === name)?._meta).toEqual({ "anthropic/alwaysLoad": true });
            for (const t of tools.filter((t) => !upfront.includes(t.name))) expect(t._meta).toBeUndefined();
            const e = tools.find((t) => t.name === "fake_echo");
            expect(e?.title).toBe("Echo");
            expect(e?.inputSchema).toEqual(slimSchema(inputJsonSchema(echo.parameters)) as never);
          }),
        ));

      test("tools/list: no schema keyword that only restates a default (additionalProperties true, minLength 1, max safe integer)", () =>
        runTest(
          Effect.gen(function* () {
            const { tools } = yield* (yield* client(protocols)).listTools();
            const json = JSON.stringify(tools.map((t) => t.inputSchema));
            expect(json).not.toContain('"additionalProperties":true');
            expect(json).not.toContain('"minLength":1');
            expect(json).not.toContain(String(Number.MAX_SAFE_INTEGER));
          }),
        ));

      test("a slimmed schema still validates on the server: an empty required string is refused", () =>
        runTest(
          Effect.gen(function* () {
            // rechtspraak_search-like's court items carry minLength 1, which the advertised schema no longer shows
            const r = yield* (yield* client(protocols)).callTool({ name: "rechtspraak_search", arguments: { court: [""] } });
            expect(r.isError).toBe(true);
            expect(texts(r.content).join("\n")).toContain("court");
          }),
        ));

      test("dutch_data_sources {}: one TOON text block, not an error, no structuredContent", () =>
        runTest(
          Effect.gen(function* () {
            const c = yield* client(protocols);
            const r = yield* c.callTool({ name: "dutch_data_sources", arguments: {} });
            expect(r.isError).toBe(false);
            expect(r.structuredContent).toBeUndefined();
            expect(r.content).toHaveLength(1);
            expect(texts(r.content)[0]).toContain("sources[");
          }),
        ));

      test("a ToolInputError: isError with message and hint", () =>
        runTest(
          Effect.gen(function* () {
            const r = yield* (yield* client(protocols)).callTool({ name: "fake_fail", arguments: {} });
            expect(r.isError).toBe(true);
            expect(texts(r.content)).toEqual(["msg\nhint"]);
          }),
        ));

      test("a stale read: a second text block starting `stale: `", () =>
        runTest(
          Effect.gen(function* () {
            const now = Date.now();
            yield* putRow("fake", "k", { v: 1 }, now - 6 * HOUR, now + HOUR);
            const r = yield* (yield* client(protocols)).callTool({ name: "fake_stale", arguments: {} });
            expect(r.isError).toBe(false);
            const [body, note] = texts(r.content);
            expect(body).toBe("v: 1");
            expect(note?.startsWith("stale: fake data from ")).toBe(true);
            expect(r.content).toHaveLength(2);
          }),
          { route: () => new Response("down", { status: 503 }) },
        ));

      test("wrong parameter type: an invalid-input tool error naming the field (2025-11-25 and later)", () =>
        runTest(
          Effect.gen(function* () {
            const r = yield* (yield* client(protocols)).callTool({ name: "fake_echo", arguments: { name: "a", limit: "ten" } });
            expect(r.isError).toBe(true);
            expect(texts(r.content).join("\n")).toContain('"limit"');
          }),
        ));

      test("a wrong enum value: the invalid-input tool error ends with a did-you-mean line", () =>
        runTest(
          Effect.gen(function* () {
            const c = yield* client(protocols);
            const r = yield* c.callTool({ name: "fake_echo", arguments: { name: "a", level: "Gemeente" } });
            expect(r.isError).toBe(true);
            const [text] = texts(r.content);
            expect(text).toStartWith("Invalid parameters for tool 'fake_echo'");
            expect(text).toEndWith('\nDid you mean "gemeente"?');
            // a wrong type on another field: no hint
            const typed = yield* c.callTool({ name: "fake_echo", arguments: { name: "a", level: "gemeente", limit: "ten" } });
            expect(texts(typed.content).join("\n")).not.toContain("Did you mean");
          }),
        ));

      test("half an emoji echoed by a failed decode goes out well-formed", () =>
        runTest(
          Effect.gen(function* () {
            const r = yield* (yield* client(protocols)).callTool({ name: "fake_echo", arguments: { name: "a", "x\ud83d": 1, level: "gemeente\ud83d" } });
            expect(r.isError).toBe(true);
            expect(texts(r.content).join("\n").isWellFormed()).toBe(true);
          }),
        ));

      test("half an emoji in an unknown tool name comes back repaired", () =>
        runTest(
          Effect.gen(function* () {
            const c = yield* client(protocols);
            const known = yield* Effect.flip(c.callTool({ name: "no_such", arguments: {} }));
            const broken = yield* Effect.flip(c.callTool({ name: "no_such\ud83d", arguments: {} }));
            expect(known).toMatchObject({ code: -32602, message: "Tool 'no_such' not found" });
            expect(broken).toMatchObject({ code: -32602, message: "Tool 'no_such\ufffd' not found" });
          }),
        ));

      test("an overlong argument: an invalid-input tool error naming the argument and the limit, before the handler", () =>
        runTest(
          Effect.gen(function* () {
            const r = yield* (yield* client(protocols)).callTool({ name: "fake_echo", arguments: { name: "x".repeat(2001) } });
            expect(r.isError).toBe(true);
            expect(texts(r.content).join("\n")).toBe(
              "invalid input:\n  name: too long: 2001 characters, at most 2000\nShorten it: narrow the query, or split it over several calls.",
            );
          }),
        ));

      test("the real tools are covered: default cap, and a raised per-argument cap (tk_raw filter)", () =>
        runTest(
          Effect.gen(function* () {
            const c = yield* client(protocols, sources);
            const search = yield* c.callTool({ name: "cbs_search_tables", arguments: { query: "w".repeat(2001) } });
            expect(search.isError).toBe(true);
            expect(texts(search.content)[0]).toStartWith("invalid input:\n  query: too long: 2001 characters, at most 2000");
            const over = yield* c.callTool({ name: "tk_raw", arguments: { path: "Zaak", filter: "f".repeat(4001) } });
            expect(texts(over.content)[0]).toStartWith("invalid input:\n  filter: too long: 4001 characters, at most 4000");
            expect(world().calls).toHaveLength(0);
            // at the cap the call goes through to upstream (a 404 from the fake fetch here)
            const at = yield* c.callTool({ name: "tk_raw", arguments: { path: "Zaak", filter: "f".repeat(4000) } });
            expect(texts(at.content)[0]).not.toContain("too long");
            expect(world().calls.length).toBeGreaterThan(0);
          }),
        ));

      test("an extra unknown property is refused with a hint (strict decoding, issue #90)", () =>
        runTest(
          Effect.gen(function* () {
            const r = yield* (yield* client(protocols)).callTool({ name: "fake_echo", arguments: { name: "a", bogus: 1 } });
            expect(r.isError).toBe(true);
            expect(texts(r.content).join("\n")).toContain("`bogus` is not a parameter of this tool. Parameters: name, limit, level.");
          }),
        ));

      test("a defect: the generic message; the next call on the same client succeeds", () =>
        runTest(
          Effect.gen(function* () {
            const c = yield* client(protocols);
            const r = yield* c.callTool({ name: "fake_die", arguments: {} });
            expect(r.isError).toBe(true);
            expect(texts(r.content)).toEqual(["Internal error while running the tool."]);
            const next = yield* c.callTool({ name: "fake_echo", arguments: { name: "b" } });
            expect(next.isError).toBe(false);
          }),
        ));

      test("cancellation: notifications/cancelled aborts the in-flight fetch", () =>
        runTest(
          Effect.gen(function* () {
            const c = yield* client(protocols);
            const call = yield* Effect.forkChild(c.callTool({ name: "fake_hang", arguments: {} }));
            for (let i = 0; i < 100 && world().calls.length === 0; i++) yield* flush;
            const fetched = world().calls[0];
            expect(fetched?.signal?.aborted).toBe(false);
            yield* Fiber.interrupt(call);
            for (let i = 0; i < 100 && !fetched?.signal?.aborted; i++) yield* flush;
            expect(fetched?.signal?.aborted).toBe(true);
          }),
          { route: () => new Promise<Response>(() => {}) },
        ));
    });
  }

  test("the MCP deadline applies: a call on a never-answering route ends as an error within 60 s", () =>
    runTest(
      Effect.gen(function* () {
        const c = yield* client(V2025);
        const call = yield* Effect.forkChild(c.callTool({ name: "fake_hang", arguments: {} }));
        for (let s = 0; s < 61 && !call.pollUnsafe(); s++) {
          yield* flush;
          yield* TestClock.adjust(1000);
        }
        yield* flush;
        const r = yield* Fiber.join(call);
        expect(r.isError).toBe(true);
        expect(texts(r.content)[0]).toBe("fake upstream error: timeout after 55000 ms; no time left within the tool's deadline");
      }),
      { clock: "test", route: () => new Promise<Response>(() => {}) },
    ));

  test("wrong parameter type before 2025-11-25: JSON-RPC -32602 naming the field", () =>
    runTest(
      Effect.gen(function* () {
        const c = yield* client(V2025_06);
        const error = yield* Effect.flip(c.callTool({ name: "fake_echo", arguments: { name: "a", limit: "ten" } }));
        expect(error.code).toBe(-32602);
        expect(error.message).toContain('"limit"');
      }),
    ));

  test("wrong enum value before 2025-11-25: JSON-RPC -32602 with a did-you-mean line", () =>
    runTest(
      Effect.gen(function* () {
        const c = yield* client(V2025_06);
        const error = yield* Effect.flip(c.callTool({ name: "fake_echo", arguments: { name: "a", level: "Gemeente" } }));
        expect(error.code).toBe(-32602);
        expect(error.message).toContain('"level"');
        expect(error.message).toEndWith('\nDid you mean "gemeente"?');
      }),
    ));

  test("a handler's own failure is left alone", () =>
    runTest(
      Effect.gen(function* () {
        const r = yield* (yield* client(V2025)).callTool({ name: "fake_fail", arguments: {} });
        expect(r.isError).toBe(true);
        expect(texts(r.content).join("\n")).not.toContain("Did you mean");
      }),
    ));

  test("tools/list entry size through McpServer: rechtspraak_search-like smaller than 0.2.0 (zod)", () =>
    runTest(
      Effect.gen(function* () {
        const { tools } = yield* (yield* client(V2025)).listTools();
        const entry = tools.find((t) => t.name === "rechtspraak_search");
        const bytes = JSON.stringify(entry).length;
        const zod = JSON.stringify(snapshotTool("rechtspraak_search")).length;
        // smaller than 0.2.0's zod entry since slimTool: only readOnlyHint, no default-restating schema keywords
        expect(bytes).toBeLessThan(zod);
      }),
    ));
});

/** A fake Stdio: stdin fed from a queue, stdout lines collected. */
function fakeStdio() {
  return Effect.gen(function* () {
    const input = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    const out: string[] = [];
    const decoder = new TextDecoder();
    const layer = Stdio.layerTest({
      stdin: Stream.fromQueue(input),
      stdout: () => Sink.forEach((chunk: string | Uint8Array) => Effect.sync(() => out.push(typeof chunk === "string" ? chunk : decoder.decode(chunk)))),
    });
    const encoder = new TextEncoder();
    function send(line: string) {
      return Queue.offer(input, encoder.encode(`${line}\n`));
    }
    function lines(): unknown[] {
      return out
        .join("")
        .split("\n")
        .filter((l) => l.trim() !== "")
        .map((l) => JSON.parse(l) as unknown);
    }
    return { layer, send, end: Queue.end(input), lines };
  });
}

const INIT = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
});
const INITIALIZED = JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" });

function waitFor(cond: () => boolean) {
  return Effect.gen(function* () {
    for (let i = 0; i < 200 && !cond(); i++) yield* flush;
  });
}

describe("stdio program", () => {
  test("a malformed line gets a JSON-RPC error; the next request is answered", () =>
    runTest(
      Effect.gen(function* () {
        const io = yield* fakeStdio();
        const config = yield* AppConfig;
        const fiber = yield* Effect.forkChild(stdioProgram(config, LIST).pipe(Effect.provide(io.layer)));
        yield* io.send(INIT);
        yield* waitFor(() => io.lines().length >= 1);
        yield* io.send(INITIALIZED);
        yield* io.send("{not json");
        yield* io.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }));
        yield* waitFor(() => io.lines().some((l) => (l as { id?: number }).id === 2));
        const out = io.lines() as Array<{ id?: number | null; error?: { code: number }; result?: { tools?: unknown[] } }>;
        expect(out.some((l) => l.error?.code === -32700)).toBe(true);
        expect(out.find((l) => l.id === 2)?.result?.tools?.length).toBe(8);
        yield* Fiber.interrupt(fiber);
      }),
    ));

  test("wire shape: tool annotations without the duplicate title; initialize capabilities", () =>
    runTest(
      Effect.gen(function* () {
        const io = yield* fakeStdio();
        const config = yield* AppConfig;
        const fiber = yield* Effect.forkChild(stdioProgram(config, LIST).pipe(Effect.provide(io.layer)));
        yield* io.send(INIT);
        yield* waitFor(() => io.lines().length >= 1);
        yield* io.send(INITIALIZED);
        yield* io.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }));
        yield* waitFor(() => io.lines().some((l) => (l as { id?: number }).id === 2));
        type Line = { id?: number; result?: { capabilities?: unknown; tools?: Array<{ name: string; title?: string; annotations?: unknown }> } };
        const out = io.lines() as Line[];
        // logging and completions are advertised by effect's McpServer itself (no option to leave them out)
        expect(out.find((l) => l.id === 1)?.result?.capabilities).toEqual({ logging: {}, completions: {}, tools: { listChanged: true } });
        const tools = out.find((l) => l.id === 2)?.result?.tools ?? [];
        expect(tools.length).toBe(8);
        // the title is the top-level `title` only; readOnlyHint plus an explicit destructiveHint false (a client that
        // reads destructiveHint without readOnlyHint would otherwise assume the default, true); see slimTool
        for (const t of tools) expect(t.annotations).toEqual({ readOnlyHint: true, destructiveHint: false });
        expect(tools.find((t) => t.name === "fake_echo")?.title).toBe("Echo");
        yield* Fiber.interrupt(fiber);
      }),
    ));

  test("Review Focus 2 (in process): stdin closing during a call ends the program promptly and aborts the fetch", () =>
    runTest(
      Effect.gen(function* () {
        const io = yield* fakeStdio();
        const config = yield* AppConfig;
        const fiber = yield* Effect.forkChild(stdioProgram(config, LIST).pipe(Effect.provide(io.layer)));
        yield* io.send(INIT);
        yield* waitFor(() => io.lines().length >= 1);
        yield* io.send(INITIALIZED);
        yield* io.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "fake_hang", arguments: {} } }));
        yield* waitFor(() => world().calls.length > 0);
        const started = Date.now();
        yield* io.end;
        const exit = yield* Fiber.await(fiber).pipe(Effect.timeout("2 seconds"));
        expect(Date.now() - started).toBeLessThan(2000);
        expect(world().calls[0]?.signal?.aborted).toBe(true);
        // ends as an interrupt that runMain's teardown turns into exit code 0 (not 130)
        expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
        let code: number | undefined;
        Runtime.defaultTeardown(exit, (c) => (code = c));
        expect(code).toBe(0);
      }),
      { route: () => new Promise<Response>(() => {}) },
    ));

  test("spawned `main.ts mcp`: a malformed JSON line gets a parse error, the server keeps answering", async () => {
    const s = spawnMain(["mcp"]);
    try {
      s.send(INIT_2025_06);
      await s.waitLine(idIs(1));
      s.send(INITIALIZED);
      s.send("{not json");
      s.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }));
      const list = JSON.parse(await s.waitLine(idIs(2))) as { result: { tools: Array<{ name: string }> } };
      expect(list.result.tools.map((t) => t.name)).toContain("dutch_data_sources");
      expect(s.lines().some((l) => (JSON.parse(l) as { error?: { code: number } }).error?.code === -32700)).toBe(true);
      expect(s.proc.exitCode).toBeNull();
    } finally {
      s.cleanup();
    }
  });

  test("Review Focus 2 spawned: stdin closing after a tool call → exit 0 within 2 s, no -wal file left", async () => {
    const s = spawnMain(["mcp"]);
    try {
      s.send(INIT_2025_06);
      await s.waitLine(idIs(1));
      s.send(INITIALIZED);
      s.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "dutch_data_sources", arguments: {} } }));
      await s.waitLine(idIs(2));
      const started = Date.now();
      s.proc.stdin.end();
      expect(await s.exited).toBe(0);
      expect(Date.now() - started).toBeLessThan(2000);
      expect(readdirSync(s.cacheDir).filter((f) => f.endsWith("-wal"))).toEqual([]);
    } finally {
      s.cleanup();
    }
  });
});

describe("platform", () => {
  test("loadPlatform: this runtime's stdio, HTTP server and runMain, loaded once", async () => {
    const p = await loadPlatform();
    expect(Layer.isLayer(p.stdio)).toBe(true);
    expect(Layer.isLayer(p.httpServer({ host: "127.0.0.1", port: 0 }))).toBe(true);
    expect(typeof p.runMain).toBe("function");
    expect(await loadPlatform()).toBe(p);
  });

  test("signalTeardown: 0 on success, 130 on a plain interrupt, the annotated 0 when stdin closed", () => {
    const codes: number[] = [];
    const listeners = () => [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
    const before = listeners();
    const teardown = signalTeardown();
    teardown(Exit.succeed(1), (c) => codes.push(c));
    teardown(Exit.interrupt(1), (c) => codes.push(c));
    teardown(Exit.failCause(Cause.interrupt(1).pipe(Cause.annotate(Context.make(Runtime.InterruptExitCode, 0)))), (c) => codes.push(c));
    expect(codes).toEqual([0, 130, 0]);
    // the test process gets back its own handling of the two signals
    expect(listeners()).toEqual(before);
  });
});

describe("slimSchema", () => {
  test("drops additionalProperties true, minLength 1 and the max safe integer at every depth; keeps real limits", () => {
    const input = {
      type: "object",
      additionalProperties: true,
      properties: {
        a: { type: "string", minLength: 1, maxLength: 2000 },
        b: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
        c: { type: "integer", minimum: 0, maximum: 100 },
        d: { type: "string", minLength: 2 },
        e: { anyOf: [{ type: "object", additionalProperties: { type: "string" } }, { type: "string", minLength: 1 }] },
        f: { type: "array", items: { type: "string", minLength: 1 } },
        g: { type: "object", additionalProperties: false },
      },
      required: ["a"],
    };
    expect(slimSchema(input)).toEqual({
      type: "object",
      properties: {
        a: { type: "string", maxLength: 2000 },
        b: { type: "integer", minimum: 1 },
        c: { type: "integer", minimum: 0, maximum: 100 },
        d: { type: "string", minLength: 2 },
        e: { anyOf: [{ type: "object", additionalProperties: { type: "string" } }, { type: "string" }] },
        f: { type: "array", items: { type: "string" } },
        g: { type: "object", additionalProperties: false },
      },
      required: ["a"],
    });
  });

  test("values and negated subschemas are left alone: not, const, default, enum, examples", () => {
    const input = {
      type: "object",
      properties: {
        a: { not: { type: "string", minLength: 1 } },
        b: { type: "object", default: { additionalProperties: true }, const: { minLength: 1 }, examples: [{ minLength: 1 }] },
        c: { enum: [{ maximum: Number.MAX_SAFE_INTEGER }] },
      },
    };
    expect(slimSchema(input)).toEqual(input);
  });

  test("a property named like a keyword is kept", () => {
    const input = { type: "object", properties: { minLength: { type: "integer", minimum: 1 }, additionalProperties: { type: "boolean" } } };
    expect(slimSchema(input)).toEqual(input);
  });
});
