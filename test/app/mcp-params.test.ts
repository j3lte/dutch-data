import { describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { McpProtocol, McpTest } from "effect/ai";
import { toolRegistrations } from "../../src/app/mcp/toolkit.ts";
import { makeMetaSource, sources } from "../../src/app/registry.ts";
import { AppConfig } from "../../src/core/config.ts";
import { str, strList, optBool } from "../../src/core/schema.ts";
import { defineTool, type Source, type ToolDef } from "../../src/core/tool.ts";
import { runTest } from "../support/effect.ts";

/** Fake tools with the real parameter names: they echo what the handler received. */
function echoTool(name: string, parameters: ToolDef["parameters"]): ToolDef {
  return defineTool({ name, description: "Fake.", parameters, readOnly: true, handler: (input) => Effect.succeed(input) });
}

const FAKE: Source = {
  id: "fake",
  name: "Fake",
  homepage: "https://example.org",
  description: "Fake.",
  defaultTtlSeconds: 60,
  tools: [
    echoTool("cbs_table_info", Schema.Struct({ table: str("Table."), all: optBool("All.") })),
    echoTool("cbs_population", Schema.Struct({ regions: strList("Regions.") })),
    echoTool("rechtspraak_ruling", Schema.Struct({ ecli: strList("ECLIs.") })),
  ],
};
const FAKE_LIST: readonly Source[] = [makeMetaSource([FAKE]), FAKE];

const V2025 = [McpProtocol.v2025_11_25] as const;
const V2025_06 = [McpProtocol.v2025_06_18] as const;

function client<P extends typeof V2025 | typeof V2025_06>(protocols: P, list: readonly Source[]) {
  return Effect.gen(function* () {
    const config = yield* AppConfig;
    return yield* McpTest.makeClient(toolRegistrations(config, list), { protocols });
  });
}

function textOf(content: ReadonlyArray<{ readonly type: string }>): string {
  return content.map((c) => (c.type === "text" ? (c as unknown as { text: string }).text : "")).join("\n");
}

/** The failure text of a call on either protocol path: an isError result (2025-11-25) or InvalidParams (2025-06-18). */
function failureOf(protocols: typeof V2025 | typeof V2025_06, name: string, args: Record<string, unknown>) {
  return Effect.gen(function* () {
    const c = yield* client(protocols, sources);
    if (protocols === V2025_06) return (yield* Effect.flip(c.callTool({ name, arguments: args }))).message;
    const r = yield* c.callTool({ name, arguments: args });
    expect(r.isError).toBe(true);
    return textOf(r.content);
  });
}

for (const [label, protocols] of [
  ["2025-11-25", V2025],
  ["2025-06-18", V2025_06],
] as const) {
  describe(`parameter aliases over ${label}`, () => {
    test("cbs_table_info {id}: handled as table", () =>
      runTest(
        Effect.gen(function* () {
          const r = yield* (yield* client(protocols, FAKE_LIST)).callTool({ name: "cbs_table_info", arguments: { id: "85036NED" } });
          expect(r.isError).toBe(false);
          expect(textOf(r.content)).toContain("table");
          expect(textOf(r.content)).toContain("85036NED");
          expect(textOf(r.content)).not.toContain("id:");
        }),
      ));

    test("cbs_population {region}: handled as regions", () =>
      runTest(
        Effect.gen(function* () {
          const r = yield* (yield* client(protocols, FAKE_LIST)).callTool({ name: "cbs_population", arguments: { region: "Zwolle" } });
          expect(r.isError).toBe(false);
          expect(textOf(r.content)).toContain("regions[1]:");
          expect(textOf(r.content)).toContain("Zwolle");
          expect(textOf(r.content)).not.toContain("region:");
        }),
      ));

    test("rechtspraak_ruling {ecli: string}: accepted as a list", () =>
      runTest(
        Effect.gen(function* () {
          const r = yield* (yield* client(protocols, FAKE_LIST)).callTool({ name: "rechtspraak_ruling", arguments: { ecli: "ECLI:NL:HR:2019:2007" } });
          expect(r.isError).toBe(false);
          expect(textOf(r.content)).toContain("ecli[1]:");
        }),
      ));

    test("wetten_text with wet and bwb_id: refused, the hint names wet", () =>
      runTest(
        Effect.gen(function* () {
          const text = yield* failureOf(protocols, "wetten_text", { wet: "Awb", bwb_id: "BWBR0005537" });
          expect(text).toContain("`bwb_id` is another name for `wet`: send only `wet`.");
        }),
      ));

    test("rws_road {pattern}: refused, the hint names wegnummer", () =>
      runTest(
        Effect.gen(function* () {
          const text = yield* failureOf(protocols, "rws_road", { pattern: "A13" });
          expect(text).toContain("`pattern` is not a parameter of this tool.");
          expect(text).toContain("wegnummer");
        }),
      ));

    test("an unknown key on a valid call is refused", () =>
      runTest(
        Effect.gen(function* () {
          const text = yield* failureOf(protocols, "cbs_table_info", { table: "x", foo: 1 });
          expect(text).toContain("`foo` is not a parameter of this tool. Parameters: table, all, v3.");
        }),
      ));
  });
}

describe("strict decoding", () => {
  test("tools/list never advertises additionalProperties false", () =>
    runTest(
      Effect.gen(function* () {
        const { tools } = yield* (yield* client(V2025, sources)).listTools();
        expect(JSON.stringify(tools.map((t) => t.inputSchema))).not.toContain('"additionalProperties":false');
      }),
    ));

  test("dutch_data_sources refuses an unknown parameter and names the one it has", () =>
    runTest(
      Effect.gen(function* () {
        const text = yield* failureOf(V2025, "dutch_data_sources", { anything: 1 });
        expect(text).toContain("`anything` is not a parameter of this tool. Parameters: details.");
      }),
    ));
});
