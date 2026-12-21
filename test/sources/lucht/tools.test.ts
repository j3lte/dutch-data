import { describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { McpProtocol, McpTest } from "effect/ai";
import { toolRegistrations } from "../../../src/app/mcp/toolkit.ts";
import { AppConfig } from "../../../src/core/config.ts";
import { UpstreamSettings } from "../../../src/core/http/settings.ts";
import { inputJsonSchema } from "../../../src/core/schema.ts";
import { source } from "../../../src/sources/lucht/index.ts";
import { tools } from "../../../src/sources/lucht/tools.ts";
import { drive, json, runTest, type Route } from "../../support/effect.ts";
import { nowRoute, stationsRoute } from "./helpers.ts";

function decodes(name: string, input: Record<string, unknown>): boolean {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(name);
  return Schema.decodeUnknownExit(t.parameters as unknown as Schema.Codec<unknown, unknown>)(input)._tag === "Success";
}

describe("lucht source", () => {
  test("metadata, read-only tools, no raw tool", () => {
    expect(source.id).toBe("lucht");
    expect(source.licence).toContain("www.luchtmeetnet.nl");
    expect(source.defaultTtlSeconds).toBe(600);
    expect(source.cacheMaxMb).toBe(20);
    expect(source.tools.map((t) => t.name)).toEqual(["lucht_stations", "lucht_now", "lucht_series", "lucht_forecast"]);
    for (const t of source.tools) {
      expect(t.readOnly).toBe(true);
      expect(t.raw).toBeUndefined();
      expect(t.deadlineSeconds).toBeUndefined();
    }
  });

  test("every parameter is described; descriptions stay short", () => {
    for (const t of source.tools) {
      const props = (inputJsonSchema(t.parameters) as { properties: Record<string, { description?: string }> }).properties;
      for (const [k, p] of Object.entries(props)) expect([`${t.name}.${k}`, Boolean(p.description)]).toEqual([`${t.name}.${k}`, true]);
      expect(t.description.length).toBeLessThan(420);
    }
  });

  test("schemas accept the documented examples and refuse what they should", () => {
    expect(decodes("lucht_stations", {})).toBe(true);
    expect(decodes("lucht_stations", { zoek: "Vondelpark", stof: "O3", type: "stad", limit: 5 })).toBe(true);
    expect(decodes("lucht_stations", { bij: "Dam 1, Amsterdam", limit: 103 })).toBe(true);
    expect(decodes("lucht_stations", { limit: 104 })).toBe(false);
    expect(decodes("lucht_stations", { type: "urban" })).toBe(false);
    expect(decodes("lucht_now", { stations: ["NL10636", "Vondelpark"] })).toBe(true);
    expect(decodes("lucht_now", { bij: "Utrecht", aantal: 5 })).toBe(true);
    expect(decodes("lucht_now", { stations: ["a", "b", "c", "d", "e", "f"] })).toBe(false);
    expect(decodes("lucht_now", { bij: "Utrecht", aantal: 6 })).toBe(false);
    expect(decodes("lucht_series", { station: "NL49014", stoffen: ["NO2", "LKI"], van: "2026-12-01", tot: "2026-12-07T10:00", samenvatting: true, boven: 25 })).toBe(true);
    expect(decodes("lucht_series", { station: "NL49014", van: "2026-12-1" })).toBe(false);
    expect(decodes("lucht_forecast", { plaats: "Dam 1, Amsterdam" })).toBe(true);
    expect(decodes("lucht_forecast", {})).toBe(false);
  });
});

describe("MCP round trip", () => {
  function viaMcp(route: Route, name: string, input: Record<string, unknown>) {
    return runTest(
      drive(Effect.gen(function* () {
        const config = yield* AppConfig;
        const client = yield* McpTest.makeClient(toolRegistrations(config, [source]), { protocols: [McpProtocol.v2025_11_25] });
        const listed = yield* client.listTools({});
        const result = yield* client.callTool({ name, arguments: input });
        return { names: listed.tools.map((t) => t.name), result };
      }).pipe(Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), backoffMs: 1 }))),
      { route, clock: "test" },
    );
  }
  const textOf = (r: { content: readonly { type: string; text?: string }[] }): string => r.content.map((c) => c.text ?? "").join("\n");

  test("lucht_now answers as TOON rows with the attribution", async () => {
    const { names, result } = await viaMcp(nowRoute().route, "lucht_now", { stations: ["NL01493"] });
    expect(names).toEqual(["lucht_stations", "lucht_now", "lucht_series", "lucht_forecast"]);
    expect(result.isError).toBeFalsy();
    const out = textOf(result as never);
    expect(out).toContain("NL01493");
    expect(out).toContain("bron: www.luchtmeetnet.nl");
  });

  test("lucht_stations answers", async () => {
    const { result } = await viaMcp(stationsRoute(), "lucht_stations", { zoek: "Overschie" });
    expect(result.isError).toBeFalsy();
    expect(textOf(result as never)).toContain("NL01491");
  });

  test("an upstream error is an isError result naming the source", async () => {
    const { result } = await viaMcp(() => json({}, 500), "lucht_now", { stations: ["NL01493"] });
    expect(result.isError).toBe(true);
    expect(textOf(result as never)).toContain("lucht");
  });

  test("an ambiguous name is an isError result listing numbers", async () => {
    const { result } = await viaMcp(nowRoute().route, "lucht_now", { stations: ["Rotterdam"] });
    expect(result.isError).toBe(true);
    expect(textOf(result as never)).toContain("NL01493");
  });
});
