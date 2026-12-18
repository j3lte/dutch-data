import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Effect, Schema } from "effect";
import { sources } from "../../../src/app/registry.ts";
import { ToolInputError, UpstreamError } from "../../../src/core/errors.ts";
import { UpstreamSettings } from "../../../src/core/http/settings.ts";
import type { ToolDef, ToolServices } from "../../../src/core/tool.ts";
import { source } from "../../../src/sources/rws/index.ts";
import { json, type Route, runTest, type TestOptions, world } from "../../support/effect.ts";

type Obj = Record<string, unknown>;

export function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`../../fixtures/rws/${name}`, import.meta.url), "utf8"));
}
const CATALOG = fixture("catalog.json");

function tool(name: string): ToolDef {
  const t = source.tools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
}
const fastRetry = Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), backoffMs: 1 });

/** Decode like the CLI, then run the handler. */
export function callE(name: string, input: Obj = {}): Effect.Effect<Obj, unknown, ToolServices> {
  const t = tool(name);
  const decoded = Schema.decodeUnknownEffect(t.parameters)(input) as Effect.Effect<ToolDef["parameters"]["Type"], Schema.SchemaError>;
  return Effect.flatMap(decoded, (i) => t.handler(i) as Effect.Effect<Obj, unknown, ToolServices>).pipe(fastRetry);
}
function call(name: string, input: Obj, route: Route, o: TestOptions = {}): Promise<Obj> {
  return runTest(callE(name, input), { ...o, route });
}
function fails(name: string, input: Obj, route: Route): Promise<unknown> {
  return runTest(Effect.orDie(Effect.flip(callE(name, input))), { route });
}
/** The catalog route plus `more`. */
function routes(more: Route = () => undefined): Route {
  return (u, c) => (u.pathname.endsWith("/OphalenCatalogus") ? json(CATALOG) : more(u, c));
}

describe("rws source", () => {
  test("registered, read-only tools", () => {
    expect(sources.some((src) => src.id === "rws" && src.tools.some((t) => t.name === "rws_locations"))).toBe(true);
    for (const t of source.tools) expect(t.readOnly).toBe(true);
  });
});

describe("rws_locations", () => {
  test("by name: code, naam, lat, lon, grootheden", async () => {
    const r = (await call("rws_locations", { query: "lobith" }, routes())) as { locaties: Obj[] };
    expect(r.locaties.map((l) => l.code)).toEqual(["lobith.bovenrijn.haven", "lobith.bovenrijn.tolkamer"]);
    expect(r.locaties[1]).toEqual({ code: "lobith.bovenrijn.tolkamer", naam: "Lobith Tolkamer", lat: 51.855, lon: 6.11, grootheden: ["OW:WATHTE", "OW:Q"] });
  });
  test("narrowed to a grootheid", async () => {
    const r = (await call("rws_locations", { query: "lobith", grootheid: "WATHTE" }, routes())) as { locaties: Obj[] };
    expect(r.locaties.map((l) => l.code)).toEqual(["lobith.bovenrijn.tolkamer"]);
  });
  test("an upstream 500 is an UpstreamError", async () => {
    const e = await fails("rws_locations", { query: "lobith" }, () => json({}, 500));
    expect(e).toBeInstanceOf(UpstreamError);
    expect(world().calls.length).toBeGreaterThan(0);
  });
  test("nothing found: an empty list with a hint in let", async () => {
    const r = await call("rws_locations", { query: "atlantis" }, routes());
    expect(r.locaties).toEqual([]);
    expect(String(r.let)).toContain("shorter");
  });
});

const LATEST = fixture("latest.json");

describe("rws_water_now", () => {
  const latestRoute = routes((u) => (u.pathname.endsWith("/OphalenLaatsteWaarnemingen") ? json(LATEST) : undefined));
  test("resolves names, one POST with every code, rows for each", async () => {
    const r = (await call("rws_water_now", { locaties: ["Lobith", "hoekvanholland"] }, latestRoute)) as { waarnemingen: Obj[] };
    const posts = world().calls.filter((c) => c.url.includes("OphalenLaatsteWaarnemingen"));
    expect(posts).toHaveLength(1);
    const body = JSON.parse(posts[0]?.body ?? "{}") as { LocatieLijst: { Code: string }[]; AquoPlusWaarnemingMetadataLijst: unknown[] };
    expect(body.LocatieLijst.map((l) => l.Code)).toEqual(["lobith.bovenrijn.tolkamer", "hoekvanholland"]);
    expect(body.AquoPlusWaarnemingMetadataLijst).toEqual([{ AquoMetadata: { Compartiment: { Code: "OW" }, Grootheid: { Code: "WATHTE" } } }]);
    expect(new Set(r.waarnemingen.map((w) => w.locatie))).toEqual(new Set(["lobith.bovenrijn.tolkamer", "hoekvanholland"]));
  });
  test("more than 10 locations: refused by the schema", async () => {
    const e = await fails("rws_water_now", { locaties: Array.from({ length: 11 }, (_, i) => `x${i}`) }, latestRoute);
    expect(e).toBeInstanceOf(Schema.SchemaError);
  });
  test("Succesvol false: a ToolInputError with the upstream message", async () => {
    const e = await fails("rws_water_now", { locaties: ["hoekvanholland"] }, routes((u) => (u.pathname.endsWith("/OphalenLaatsteWaarnemingen") ? json({ Succesvol: false, Foutmelding: "Geen gegevens gevonden" }) : undefined)));
    expect(e).toBeInstanceOf(ToolInputError);
    expect((e as ToolInputError).hint).toContain("Geen gegevens gevonden");
  });
});

describe("rws_water_series", () => {
  const SERIES = { Succesvol: true, WaarnemingenLijst: [{ Locatie: { Code: "hoekvanholland", Naam: "Hoek van Holland" }, AquoMetadata: { Compartiment: { Code: "OW" }, Grootheid: { Code: "WATHTE" }, Hoedanigheid: { Code: "NAP" }, Eenheid: { Code: "cm" }, ProcesType: "verwachting" }, MetingenLijst: [{ Tijdstip: "2026-12-18T14:00:00.000+01:00", Meetwaarde: { Waarde_Numeriek: 12 } }, { Tijdstip: "2026-12-18T14:10:00.000+01:00", Meetwaarde: { Waarde_Numeriek: 15 } }] }] };
  test("POSTs OphalenWaarnemingen with ProcesType and the period; returns the series", async () => {
    const r = (await call("rws_water_series", { locatie: "hoekvanholland", soort: "verwachting", van: "2026-12-18", tot: "2026-12-19" }, routes((u) => (u.pathname.endsWith("/OphalenWaarnemingen") ? json(SERIES) : undefined)))) as Obj;
    const post = world().calls.find((c) => c.url.endsWith("/OphalenWaarnemingen"));
    expect(JSON.parse(post?.body ?? "{}")).toEqual({
      Locatie: { Code: "hoekvanholland" },
      AquoPlusWaarnemingMetadata: { AquoMetadata: { Compartiment: { Code: "OW" }, Grootheid: { Code: "WATHTE" }, ProcesType: "verwachting" } },
      Periode: { Begindatumtijd: "2026-12-18T00:00:00.000+01:00", Einddatumtijd: "2026-12-19T00:00:00.000+01:00" },
    });
    expect(r).toEqual({
      locatie: "hoekvanholland",
      naam: "Hoek van Holland",
      grootheid: "WATHTE",
      eenheid: "cm",
      van: "2026-12-18T00:00:00.000+01:00",
      tot: "2026-12-19T00:00:00.000+01:00",
      series: [{ procestype: "verwachting", hoedanigheid: "NAP", resolutie: "raw", punten: [{ tijd: "2026-12-18T14:00:00+01:00", waarde: 12 }, { tijd: "2026-12-18T14:10:00+01:00", waarde: 15 }] }],
    });
  });
  test("deadlineSeconds 180", () => {
    expect(source.tools.find((t) => t.name === "rws_water_series")?.deadlineSeconds).toBe(180);
  });
});

describe("rws_raw", () => {
  test("POSTs the JSON body verbatim to the named DD-API service; raw passthrough", async () => {
    const body = '{"LocatieLijst":[{"Code":"hoekvanholland"}]}';
    const r = await call("rws_raw", { dienst: "OphalenLaatsteWaarnemingen", body }, (u) => (u.pathname === "/ONLINEWAARNEMINGENSERVICES/OphalenLaatsteWaarnemingen" ? json({ Succesvol: true, WaarnemingenLijst: [] }) : undefined));
    expect(r).toEqual({ Succesvol: true, WaarnemingenLijst: [] });
    expect(world().calls[0]?.method).toBe("POST");
    expect(world().calls[0]?.body).toBe(body);
    expect(source.tools.find((t) => t.name === "rws_raw")?.raw).toBe(true);
  });
  test("the catalog service lives under METADATASERVICES", async () => {
    await call("rws_raw", { dienst: "OphalenCatalogus", body: "{}" }, (u) => (u.pathname === "/METADATASERVICES/OphalenCatalogus" ? json({ Succesvol: true }) : undefined));
    expect(world().calls).toHaveLength(1);
  });
  test("a body that is not JSON is a ToolInputError, nothing sent", async () => {
    const e = await fails("rws_raw", { dienst: "OphalenWaarnemingen", body: "Code=lobith" }, () => json({}));
    expect(e).toBeInstanceOf(ToolInputError);
    expect(world().calls).toHaveLength(0);
  });
});
