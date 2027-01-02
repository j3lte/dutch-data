/** The bodem tools: schema, documented examples, bad input and errors, stale answers, over MCP. */
import { describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { McpProtocol, McpTest } from "effect/ai";
import { TestClock } from "effect/testing";
import { toolRegistrations } from "../../../src/app/mcp/toolkit.ts";
import { sources } from "../../../src/app/registry.ts";
import { AppConfig } from "../../../src/core/config.ts";
import { inputJsonSchema } from "../../../src/core/schema.ts";
import type { ToolDef } from "../../../src/core/tool.ts";
import { UpstreamSettings } from "../../../src/core/http/settings.ts";
import { source } from "../../../src/sources/bodem/index.ts";
import { drive, runTest, type Route } from "../../support/effect.ts";
import { geotop } from "./geotop-helpers.ts";
import { fixture, kindOf, searches, searchXml, xml } from "./helpers.ts";
import { regis } from "./regis-helpers.ts";
import { down, maps, raster, soil } from "./maps.ts";

const tool = (name: string) => source.tools.find((t) => t.name === name) as ToolDef;
const decodes = (name: string, input: unknown) => Schema.decodeUnknownExit(tool(name).parameters as unknown as Schema.Codec<unknown, unknown>)(input)._tag === "Success";

const near = { locatie: "52.0907,5.1214", soort: "sondering", straalM: 300 };
const found: Route = searches({ cpt: searchXml("cpt", [{ id: "CPT000000000001", lat: 52.0908, lon: 5.1214, depth: 25 }]) });

/** Calls through MCP, one after the other; `between` runs before every call after the first. */
function mcp(calls: readonly { name: string; input: Record<string, unknown> }[], route: Route, between: Effect.Effect<void> = Effect.void) {
  return runTest(
    drive(
      Effect.gen(function* () {
        const config = yield* AppConfig;
        const client = yield* McpTest.makeClient(toolRegistrations(config, [source]), { protocols: [McpProtocol.v2025_11_25] });
        const listed = yield* client.listTools({});
        const results = [];
        for (const [i, c] of calls.entries()) {
          if (i > 0) yield* between;
          results.push(yield* client.callTool({ name: c.name, arguments: c.input }));
        }
        return { names: listed.tools.map((t) => t.name), results };
      }).pipe(Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), backoffMs: 1 })),
    ),
    { route, clock: "test" },
  );
}

const textOf = (r: { content: readonly unknown[] }) => (r.content as { text: string }[]).map((c) => c.text).join("\n");

describe("bodem tools", () => {
  test("is registered before overheid, with nine read-only tools, bodem_place first and every parameter described", () => {
    expect(sources.map((s) => s.id).slice(-3)).toEqual(["kadaster", "bodem", "overheid"]);
    expect(source.tools.map((t) => t.name)).toEqual(["bodem_place", "bodem_nearby", "bodem_groundwater", "bodem_drilling", "bodem_cpt", "bodem_resistivity", "bodem_geotop", "bodem_regis", "bodem_pointcloud"]);
    for (const t of source.tools) {
      expect(t.readOnly).toBe(true);
      const properties = Object.values(inputJsonSchema(t.parameters).properties as Record<string, { description?: string }>);
      expect(properties.filter((p) => !p.description)).toEqual([]);
    }
  });

  test.each([
    ["bodem_nearby", near],
    ["bodem_nearby", { locatie: "Domplein 29 Utrecht", soort: "boring", minDiepteM: 10, vanaf: "2015" }],
    ["bodem_nearby", { locatie: "52.0907,5.1214", soort: "put", reeksVanaf: "2015-01" }],
    ["bodem_groundwater", { gld: "GLD000000013726" }],
    ["bodem_groundwater", { gld: "GLD000000013726", per: "maand", van: "2022", tot: "2022" }],
    ["bodem_drilling", { bhr: "BHR000000378640" }],
    ["bodem_drilling", { bhr: "BHR000000390516", register: "BHR-G" }],
    ["bodem_nearby", { ...near, straalM: 50000, geleidbaarheid: true }],
    ["bodem_cpt", { cpt: "CPT000000044567" }],
    ["bodem_cpt", { cpt: "CPT000000044567", vanM: 0, totM: 200, stapM: 10 }],
    ["bodem_place", { locatie: "140000.25,455000.25" }],
    ["bodem_place", { locatie: "Domplein 29, Utrecht" }],
    ["bodem_geotop", { locatie: "121400,487300" }],
    ["bodem_pointcloud", { locatie: "92769.9,436407.3" }],
    ["bodem_regis", { locatie: "136950,455950" }],
    ["bodem_regis", { locatie: "Dam 1, Amsterdam", diepteM: 1600 }],
    ["bodem_geotop", { locatie: "Dam 1, Amsterdam", diepteM: 160 }],
    ["bodem_resistivity", { frd: "FRD000000000002" }],
    ["bodem_resistivity", { frd: "FRD000000000002", van: "2020", tot: "2025", metingen: "alle" }],
    ["bodem_resistivity", { locatie: "53.294754,5.047524", straalM: 50_000, limit: 50 }],
  ])("%s takes the documented %o", (name, input) => expect(decodes(name, input)).toBe(true));

  test.each([
    ["bodem_nearby", { locatie: "52.09,5.12" }],
    ["bodem_nearby", { ...near, soort: "boor" }],
    ["bodem_nearby", { ...near, straalM: 50001 }],
    ["bodem_nearby", { ...near, geleidbaarheid: "ja" }],
    ["bodem_cpt", {}],
    ["bodem_cpt", { cpt: "CPT000000044567", vanM: -1 }],
    ["bodem_cpt", { cpt: "CPT000000044567", totM: 201 }],
    ["bodem_cpt", { cpt: "CPT000000044567", stapM: 0.01 }],
    ["bodem_cpt", { cpt: "CPT000000044567", stapM: 11 }],
    ["bodem_nearby", { ...near, straalM: 9 }],
    ["bodem_nearby", { ...near, limit: 101 }],
    ["bodem_groundwater", { gld: "GLD000000013726", per: "week" }],
    ["bodem_drilling", { bhr: "BHR000000378640", register: "cpt" }],
    ["bodem_drilling", { bhr: "BHR000000378640", register: "bhrgt" }],
    ["bodem_place", {}],
    ["bodem_place", { locatie: "x" }],
    ["bodem_geotop", {}],
    ["bodem_geotop", { locatie: "121400,487300", diepteM: 0 }],
    ["bodem_geotop", { locatie: "121400,487300", diepteM: 161 }],
    ["bodem_geotop", { locatie: "121400,487300", diepteM: 2.5 }],
    ["bodem_regis", {}],
    ["bodem_regis", { locatie: "136950,455950", diepteM: 0 }],
    ["bodem_regis", { locatie: "136950,455950", diepteM: 1601 }],
    ["bodem_resistivity", { locatie: "52.09,5.12", straalM: 50_001 }],
    ["bodem_resistivity", { locatie: "52.09,5.12", limit: 51 }],
    ["bodem_resistivity", { frd: "FRD000000000002", metingen: "eerste" }],
  ])("%s refuses %o", (name, input) => expect(decodes(name, input)).toBe(false));

  // the terms of TNO differ from the other tools: they are known before the call
  test("bodem_geotop says model and terms in its description, and reads 30 m by default", () => {
    const geotop = tool("bodem_geotop");
    for (const part of ["Model of TNO (100 m cells), not a measurement", "Experimental", "The file refers to dinoloket.nl for its terms (personal, non-commercial use, otherwise permission of TNO)", "bodem_nearby soort=boring", "bodem_place"])
      expect(geotop.description).toContain(part);
    expect(JSON.stringify(inputJsonSchema(geotop.parameters))).toContain('"default":30');
  });

  test("over MCP: bodem_geotop answers, and is isError with a hint for a bad depth", async () => {
    const { results } = await mcp(
      [
        { name: "bodem_geotop", input: { locatie: "121400,487300" } },
        { name: "bodem_geotop", input: { locatie: "121400,487300", diepteM: 500 } },
      ],
      geotop(),
    );
    expect(results[0]?.isError).toBeFalsy();
    expect(textOf(results[0] as never)).toContain("NUNIHO");
    expect(textOf(results[0] as never)).toContain("dinoloket.nl/disclaimer");
    expect(results[1]?.isError).toBe(true);
    expect(textOf(results[1] as never)).toContain("between 1 and 160");
  });

  test("bodem_regis says model, terms and which conductivity in its description", () => {
    for (const part of ["hydraulic conductivity", "Not electrical conductivity", "not a measurement", "not for one building", "personal, non-commercial use, otherwise permission of TNO", "bodem_geotop"]) expect(tool("bodem_regis").description).toContain(part);
  });

  test("over MCP: bodem_regis answers, and is isError with a hint for a bad depth", async () => {
    const { results } = await mcp(
      [
        { name: "bodem_regis", input: { locatie: "136950,455950" } },
        { name: "bodem_regis", input: { locatie: "136950,455950", diepteM: 5000 } },
      ],
      regis(),
    );
    expect(results[0]?.isError).toBeFalsy();
    for (const part of ["Formatie van Waalre, eerste kleiige eenheid", "dinoloket.nl/disclaimer", "not electrical conductivity"]) expect(textOf(results[0] as never)).toContain(part);
    expect(results[1]?.isError).toBe(true);
    expect(textOf(results[1] as never)).toContain("between 1 and 1600");
  });

  // electrical and hydraulic conductivity are told apart before the call
  test("bodem_resistivity says electrical resistance, not hydraulic conductivity, and names its defaults", () => {
    const frd = tool("bodem_resistivity");
    for (const part of ["electrical resistance", "not conductivity", "Not hydraulic conductivity (doorlatendheid, k-waarde, kD"]) expect(frd.description).toContain(part);
    const schema = JSON.stringify(inputJsonSchema(frd.parameters));
    for (const part of ["default 5000", "default 10", "default laatste", "also limits the trend"]) expect(schema).toContain(part);
  });

  // maand allows 600 rows, so only dag limits a normal range
  test("per says the row cap of dag, not that maand needs a short range", () => {
    const groundwater = source.tools.find((t) => t.name === "bodem_groundwater") as ToolDef;
    const schema = JSON.stringify(inputJsonSchema(groundwater.parameters));
    expect(schema).toContain("dag: at most 366 rows");
    expect(schema).not.toContain("short range");
  });

  test("over MCP: lists the tools and answers", async () => {
    const { names, results } = await mcp([{ name: "bodem_nearby", input: near }], found);
    expect(names).toEqual(["bodem_place", "bodem_nearby", "bodem_groundwater", "bodem_drilling", "bodem_cpt", "bodem_resistivity", "bodem_geotop", "bodem_regis", "bodem_pointcloud"]);
    expect(results[0]?.isError).toBeFalsy();
    expect(textOf(results[0] as never)).toContain("CPT000000000001");
  });

  test("over MCP: bodem_place answers, and is isError when every map is down", async () => {
    const up = await mcp([{ name: "bodem_place", input: { locatie: "140000.25,455000.25" } }], maps({ soilarea: soil("Rn44C", "Rn44C", "klei"), GHG: raster("21"), dtm_05m: raster("2.0363") }));
    expect(up.results[0]?.isError).toBeFalsy();
    expect(textOf(up.results[0] as never)).toContain("Rn44C");
    expect(textOf(up.results[0] as never)).toContain("ghgCmOnderMaaiveld: 21");
    const gone = await mcp([{ name: "bodem_place", input: { locatie: "140000.25,455000.25" } }], maps({ soilarea: down, GHG: down, GLG: down, GVG: down, GT: down, dtm_05m: down, dsm_05m: down }));
    expect(gone.results[0]?.isError).toBe(true);
  });

  test.each([
    ["bodem_nearby", { ...near, soort: "put", vanaf: "2020" }, "reeksVanaf"],
    ["bodem_groundwater", { gld: "13726" }, "GLD followed by 12 digits"],
    ["bodem_drilling", { bhr: "378640" }, "BHR"],
    ["bodem_nearby", { ...near, straalM: 3001 }, "geleidbaarheid=true"],
    ["bodem_cpt", { cpt: "44567" }, "CPT and 12 digits"],
  ])("over MCP: a bad combination or id of %s is isError with a hint", async (name, input, hint) => {
    const { results } = await mcp([{ name, input }], found);
    expect(results[0]?.isError).toBe(true);
    expect(textOf(results[0] as never)).toContain(hint);
  });

  test("over MCP: an upstream error gives isError true", async () => {
    const down: Route = (u) => (u.hostname === "publiek.broservices.nl" ? xml("<html/>", 503) : undefined);
    const { results } = await mcp([{ name: "bodem_nearby", input: near }], down);
    expect(results[0]?.isError).toBe(true);
  });

  test("over MCP: bodem_cpt answers", async () => {
    const { results } = await mcp([{ name: "bodem_cpt", input: { cpt: "CPT000000044567" } }], (u) => (kindOf(u) === "cpt" ? xml(fixture("object-cpt-ec.xml")) : undefined));
    expect(results[0]?.isError).toBeFalsy();
    expect(textOf(results[0] as never)).toContain("S/m");
  });

  test.each([
    ["bodem_nearby", near, found, "CPT000000000001"],
    ["bodem_drilling", { bhr: "BHR000000378640", register: "BHR-GT" }, ((u) => (kindOf(u) === "bhrgt" ? xml(fixture("object-bhrgt.xml")) : undefined)) as Route, "BHR000000378640"],
  ])("a cached answer of %s still comes back, as stale, while BRO is down", async (name, input, route, id) => {
    let down = false;
    const flaky: Route = (u, init) => (down ? xml("<html/>", 503) : route(u, init));
    const call = { name, input };
    const later = Effect.gen(function* () {
      down = true;
      yield* TestClock.adjust("8 days");
    });
    const { results } = await mcp([call, call], flaky, later);
    expect(results[1]?.isError).toBeFalsy();
    expect(textOf(results[1] as never)).toContain(id);
    expect(textOf(results[1] as never)).toContain("stale");
  });
});
