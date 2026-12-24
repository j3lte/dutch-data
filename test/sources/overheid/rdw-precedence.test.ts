// overheid_query may read the RDW datasets, but the rdw_* tools take precedence: a pinned id, endpoint or catalog name carries a note.
import { describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { UpstreamSettings } from "../../../src/core/http/settings.ts";
import type { ToolDef, ToolServices } from "../../../src/core/tool.ts";
import { source } from "../../../src/sources/overheid/index.ts";
import { json, runTest, type Route } from "../../support/effect.ts";

type Obj = Record<string, unknown>;
const tool = source.tools.find((t) => t.name === "overheid_query") as ToolDef;
/** A catalog dataset whose only resource is the RDW Gekentekende voertuigen endpoint. */
const PACKAGE = {
  success: true,
  result: {
    name: "test-rdw-voertuigen",
    title: "Open Data RDW: Gekentekende_voertuigen (test)",
    resources: [{ name: "API", format: "JSON", url: "https://opendata.rdw.nl/api/views/m9d7-ebf2" }],
  },
};
const route: Route = (u) => (u.pathname.endsWith("/package_show") ? json(PACKAGE) : json([{ merk: "A" }]));

function call(input: Obj): Promise<Obj> {
  const decoded = Schema.decodeUnknownEffect(tool.parameters)(input) as Effect.Effect<ToolDef["parameters"]["Type"], Schema.SchemaError>;
  const e = Effect.flatMap(decoded, (i) => tool.handler(i) as Effect.Effect<Obj, unknown, ToolServices>).pipe(
    Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), backoffMs: 1 }),
  );
  return runTest(e, { route });
}
const rdwNotes = (r: Obj): string[] => ((r.let as string[] | undefined) ?? []).filter((n) => n.includes("rdw_"));
const notes = (r: Obj): string => rdwNotes(r).join(" ");

describe("overheid_query RDW precedence", () => {
  test("description sends vehicles to rdw_* first", () => {
    expect(tool.description).toContain("rdw_* first");
  });
  test("pinned id: note names the matching rdw tools, rows still returned", async () => {
    const r = await call({ dataset: "m9d7-ebf2" });
    expect(notes(r)).toContain("rdw_vehicle, rdw_fleet_count");
    expect(r.rijen).toEqual([{ merk: "A" }]);
  });
  test("pinned id of another family names that tool only", async () => {
    expect(notes(await call({ dataset: "vkij-7mwc" }))).toContain("rdw_apk");
    expect(notes(await call({ dataset: "mz4f-59fw" }))).toContain("rdw_parking, rdw_parking_now;");
    const body = notes(await call({ dataset: "vezc-m2t6" }));
    expect(body).toContain("rdw_vehicle");
    expect(body).not.toContain("rdw_fleet_count");
  });
  test.each([
    "https://opendata.rdw.nl/resource/m9d7-ebf2.json",
    "https://opendata.rdw.nl/api/views/m9d7-ebf2",
    "https://opendata.rdw.nl/api/v3/views/m9d7-ebf2/query.json",
  ])("pinned endpoint %s: one note", async (dataset) => {
    const r = await call({ dataset });
    expect(rdwNotes(r)).toHaveLength(1);
    expect(notes(r)).toContain("rdw_vehicle, rdw_fleet_count");
  });
  // classify() only knows a lower-case RDW host, so a mixed-case one needs `type`; the note still finds the set
  test("mixed-case host with type socrata: one note", async () => {
    const r = await call({ dataset: "https://OpenData.RDW.nl/resource/m9d7-ebf2.json", type: "socrata" });
    expect(rdwNotes(r)).toHaveLength(1);
    expect(notes(r)).toContain("rdw_vehicle, rdw_fleet_count");
  });
  test.each(["M9D7-EBF2", "m9d7-EBF2"])("upper-case 4x4 id %s resolves like the lower-case id", async (dataset) => {
    const r = await call({ dataset });
    expect(r.endpoint).toBe("https://opendata.rdw.nl/resource/m9d7-ebf2.json");
    expect(rdwNotes(r)).toHaveLength(1);
    expect(notes(r)).toContain("rdw_vehicle, rdw_fleet_count");
  });
  test.each([
    "https://OPENDATA.RDW.NL/resource/M9D7-EBF2.json",
    "HTTPS://OpenData.RDW.nl/api/views/M9D7-EBF2",
  ])("upper/mixed-case endpoint %s resolves without `type`", async (dataset) => {
    const r = await call({ dataset });
    expect(r.type).toBe("socrata");
    expect(rdwNotes(r)).toHaveLength(1);
    expect(r.rijen).toEqual([{ merk: "A" }]);
  });
  test("the query string keeps its case", async () => {
    const r = await call({ dataset: "https://OpenData.RDW.nl/resource/M9D7-EBF2.json?kenteken=GTZ35H" });
    expect(String(r.endpoint)).toContain("?kenteken=GTZ35H");
  });
  test("catalog name that resolves to a pinned set: one note, rows still returned", async () => {
    const r = await call({ dataset: "test-rdw-voertuigen" });
    expect(r.endpoint).toBe("https://opendata.rdw.nl/resource/m9d7-ebf2.json");
    expect(rdwNotes(r)).toHaveLength(1);
    expect(notes(r)).toContain("rdw_vehicle, rdw_fleet_count");
    expect(r.rijen).toEqual([{ merk: "A" }]);
  });
  test("non-pinned RDW id and other endpoints: no note", async () => {
    expect(notes(await call({ dataset: "abcd-ef12" }))).not.toContain("rdw_");
    expect(notes(await call({ dataset: "https://opendata.rdw.nl/resource/abcd-ef12.json" }))).not.toContain("rdw_");
    expect(notes(await call({ dataset: "https://opendata.rdw.nl/resource/m9d7-ebf2x.json" }))).not.toContain("rdw_");
  });
});
