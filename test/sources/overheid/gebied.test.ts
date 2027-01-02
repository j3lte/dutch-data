/**
 * overheid_query `gebied`: an area name → its envelope as bbox server-side, the exact boundary client-side.
 * Offline: a fake Locatieserver answers with a square that has a hole; fake OGC API, ArcGIS and WFS backends return
 * features inside, in the hole, outside and without geometry.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import { UpstreamSettings } from "../../../src/core/http/settings.ts";
import type { ToolDef, ToolServices } from "../../../src/core/tool.ts";
import { source } from "../../../src/sources/overheid/index.ts";
import { json, runTest, text, world, type Route } from "../../support/effect.ts";

type Obj = Record<string, unknown>;
const PUBLIC = "https://93.184.216.34";
const OGC = `${PUBLIC}/x/ogc/v1/collections/c`;
const ARC = `${PUBLIC}/arcgis/rest/services/L/FeatureServer/0`;
const WFS = `${PUBLIC}/wfs`;
/** Square 5.0..5.2 × 52.0..52.2 with a hole 5.09..5.11 × 52.09..52.11. */
const AREA =
  "MULTIPOLYGON(((5.0 52.0,5.2 52.0,5.2 52.2,5.0 52.2,5.0 52.0),(5.09 52.09,5.11 52.09,5.11 52.11,5.09 52.11,5.09 52.09)))";
const FIX = join(import.meta.dirname, "..", "..", "fixtures", "overheid");

const tool = source.tools.find((t) => t.name === "overheid_query") as ToolDef;
const fastRetry = Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), backoffMs: 1 });

function callE(input: Obj): Effect.Effect<Obj, unknown, ToolServices> {
  const decoded = Schema.decodeUnknownEffect(tool.parameters)(input) as Effect.Effect<ToolDef["parameters"]["Type"], Schema.SchemaError>;
  return Effect.flatMap(decoded, (i) => tool.handler(i) as Effect.Effect<Obj, unknown, ToolServices>).pipe(fastRetry);
}
function call(input: Obj, route: Route): Promise<Obj> {
  return runTest(callE(input), { route });
}
function fails(input: Obj, route: Route): Promise<Error> {
  return runTest(Effect.orDie(Effect.flip(callE(input))), { route }) as Promise<Error>;
}

function pt(id: number, lon: number, lat: number, props: Obj = {}): Obj {
  return { type: "Feature", id, properties: { naam: `f${id}`, ...props }, geometry: { type: "Point", coordinates: [lon, lat] } };
}
/** 1 inside, 2 in the hole, 3 outside, 4 without geometry, 5 a small polygon inside. */
const FEATURES: Obj[] = [
  pt(1, 5.05, 52.05),
  pt(2, 5.1, 52.1),
  pt(3, 5.3, 52.3),
  { type: "Feature", id: 4, properties: { naam: "f4" }, geometry: null },
  {
    type: "Feature",
    id: 5,
    properties: { naam: "f5" },
    geometry: { type: "Polygon", coordinates: [[[5.15, 52.15], [5.16, 52.15], [5.16, 52.16], [5.15, 52.16], [5.15, 52.15]]] },
  },
];

/** The Locatieserver: the test area for an area query, nothing else. */
function pdok(u: URL): Response | undefined {
  if (u.host !== "api.pdok.nl") return undefined;
  return json({ response: { numFound: 1, docs: [{ type: "gemeente", weergavenaam: "Gemeente Test", geometrie_ll: AREA }] } });
}

function ogcRoute(features: Obj[] = FEATURES): Route {
  return (u) => {
    if (u.pathname.endsWith("/conformance")) return json({ conformsTo: [] });
    if (u.pathname.endsWith("/items")) return json({ type: "FeatureCollection", features });
    return pdok(u);
  };
}

function ogcItems(): URL[] {
  return world()
    .calls.map((c) => new URL(c.url))
    .filter((u) => u.pathname.endsWith("/items"));
}

describe("overheid_query gebied", () => {
  test("OGC API: the envelope goes as bbox, only features inside the boundary come back, named area", async () => {
    const r = await call({ dataset: OGC, type: "ogc-api", gebied: "Test" }, ogcRoute());
    expect(r.gebied).toBe("Gemeente Test (gemeente)");
    expect((r.rijen as Obj[]).map((x) => x.id)).toEqual([1, 5]);
    expect(ogcItems()[0]?.searchParams.get("bbox")).toBe("5,52,5.2,52.2");
    expect((r.let as string[]).join(" ")).toContain("1 rijen zonder coördinaten");
  });

  test("rows have the same keys as without gebied; geo: true gives a FeatureCollection", async () => {
    const plain = await call({ dataset: OGC, type: "ogc-api", limit: 5 }, ogcRoute([pt(1, 5.05, 52.05)]));
    const area = await call({ dataset: OGC, type: "ogc-api", limit: 5, gebied: "Test" }, ogcRoute([pt(1, 5.05, 52.05)]));
    expect(Object.keys((area.rijen as Obj[])[0] ?? {})).toEqual(Object.keys((plain.rijen as Obj[])[0] ?? {}));
    const geo = await call({ dataset: OGC, type: "ogc-api", gebied: "Test", geo: true }, ogcRoute());
    expect(geo.type).toBe("FeatureCollection");
    expect((geo.features as Obj[]).map((f) => f.id)).toEqual([1, 5]);
  });

  test("select gives the same columns with and without gebied (no extra id)", async () => {
    const f = [pt(1, 5.05, 52.05)];
    const plain = await call({ dataset: OGC, type: "ogc-api", select: ["naam"] }, ogcRoute(f));
    const area = await call({ dataset: OGC, type: "ogc-api", select: ["naam"], gebied: "Test" }, ogcRoute(f));
    expect(area.rijen).toEqual(plain.rijen);
    expect(area.rijen).toEqual([{ naam: "f1" }]);
  });

  test("over-fetch: 4 × limit (at least 100) is asked, and a short answer says so", async () => {
    const many = [pt(1, 5.05, 52.05), ...Array.from({ length: 99 }, (_, i) => pt(100 + i, 5.3, 52.3))];
    const r = await call({ dataset: OGC, type: "ogc-api", gebied: "Test", limit: 5 }, ogcRoute(many));
    expect(ogcItems()[0]?.searchParams.get("limit")).toBe("100");
    expect((r.rijen as Obj[]).map((x) => x.id)).toEqual([1]);
    expect((r.let as string[]).join(" ")).toContain("alleen 100 features in de rechthoek bekeken");
  });

  test("ArcGIS: geometry asked in WGS84 with the envelope; rows filtered", async () => {
    const route: Route = (u) => {
      if (u.pathname.endsWith("/FeatureServer/0")) return json(JSON.parse(readFileSync(join(FIX, "arcgis-layer.json"), "utf8")));
      if (u.pathname.endsWith("/query")) return json({ type: "FeatureCollection", features: FEATURES.map((f) => ({ ...f, properties: { OBJECTID: f.id, ...(f.properties as Obj) } })) });
      return pdok(u);
    };
    const r = await call({ dataset: ARC, type: "arcgis", gebied: "Test", limit: 2 }, route);
    const q = world()
      .calls.map((c) => new URL(c.url))
      .find((u) => u.pathname.endsWith("/query"));
    expect(q?.searchParams.get("returnGeometry")).toBe("true");
    expect(q?.searchParams.get("outSR")).toBe("4326");
    expect(q?.searchParams.get("geometry")).toBe("5,52,5.2,52.2");
    expect((r.rijen as Obj[]).map((x) => x.OBJECTID)).toEqual([1, 5]);
  });

  test("WFS with a filter: one FES filter that carries the BBOX", async () => {
    const r = await call({ dataset: WFS, type: "wfs", layer: "gemeentegebied", filter: ["naam!=x"], gebied: "Test" }, (u) => {
      const req = u.searchParams.get("request");
      if (req === "GetCapabilities") return text(readFileSync(join(FIX, "wfs-capabilities.xml"), "utf8"), 200, "application/xml");
      if (req === "GetFeature") return json({ type: "FeatureCollection", features: FEATURES });
      return pdok(u);
    });
    const get = world()
      .calls.map((c) => new URL(c.url))
      .find((u) => u.searchParams.get("request") === "GetFeature");
    expect(get?.searchParams.get("filter")).toContain("<fes:BBOX>");
    expect(get?.searchParams.has("bbox")).toBe(false);
    expect((r.rijen as Obj[]).map((x) => x.id)).toEqual([1, 5]);
  });

  test("WFS without a filter: the envelope goes as a FES BBOX (lat lon), never as a lon-first KVP bbox", async () => {
    await call({ dataset: WFS, type: "wfs", layer: "gemeentegebied", gebied: "Test" }, (u) => {
      const req = u.searchParams.get("request");
      if (req === "GetCapabilities") return text(readFileSync(join(FIX, "wfs-capabilities.xml"), "utf8"), 200, "application/xml");
      if (req === "GetFeature") return json({ type: "FeatureCollection", features: FEATURES });
      return pdok(u);
    });
    const get = world()
      .calls.map((c) => new URL(c.url))
      .find((u) => u.searchParams.get("request") === "GetFeature");
    expect(get?.searchParams.has("bbox")).toBe(false);
    expect(get?.searchParams.get("filter")).toContain("<gml:lowerCorner>52 5</gml:lowerCorner>");
  });

  test("a MultiPoint feature is placed by its first point, not skipped as without coordinates", async () => {
    const mp = { type: "Feature", id: 9, properties: { naam: "f9" }, geometry: { type: "MultiPoint", coordinates: [[5.05, 52.05], [5.3, 52.3]] } };
    const r = await call({ dataset: OGC, type: "ogc-api", gebied: "Test" }, ogcRoute([mp]));
    expect((r.rijen as Obj[]).map((x) => x.id)).toEqual([9]);
    expect(r.let).toBeUndefined();
  });

  test.each(["ogc-api", "arcgis", "wfs"])("%s: count counts only what lies inside the boundary", async (type) => {
    const route: Route = (u) => {
      const req = u.searchParams.get("request");
      if (req === "GetCapabilities") return text(readFileSync(join(FIX, "wfs-capabilities.xml"), "utf8"), 200, "application/xml");
      if (u.pathname.endsWith("/FeatureServer/0")) return json(JSON.parse(readFileSync(join(FIX, "arcgis-layer.json"), "utf8")));
      if (u.pathname.endsWith("/conformance")) return json({ conformsTo: [] });
      return pdok(u) ?? json({ type: "FeatureCollection", features: FEATURES });
    };
    const dataset = { "ogc-api": OGC, arcgis: ARC, wfs: WFS }[type];
    const r = await call({ dataset, type, ...(type === "wfs" ? { layer: "gemeentegebied" } : {}), gebied: "Test", count: true }, route);
    expect(r.gebied).toBe("Gemeente Test (gemeente)");
    expect(r.totaal).toBe(2);
    expect(r.totaalMinimaal).toBeUndefined();
    expect(r.rijen).toEqual([]);
    expect(r.let).toEqual(["1 rijen zonder coördinaten niet meegeteld"]);
  });

  test("count over more than the scan cap is a lower bound and says so", async () => {
    const many = Array.from({ length: 1000 }, (_, i) => pt(i, i % 2 ? 5.05 : 5.3, i % 2 ? 52.05 : 52.3));
    let page = 0;
    const route: Route = (u) => {
      if (u.pathname.endsWith("/conformance")) return json({ conformsTo: [] });
      if (u.pathname.endsWith("/items")) return json({ features: many, links: [{ rel: "next", href: `${OGC}/items?p=${++page}` }] });
      return pdok(u);
    };
    const r = await call({ dataset: OGC, type: "ogc-api", gebied: "Test", count: true }, route);
    expect(r.totaal).toBeUndefined();
    expect(r.totaalMinimaal).toBe(5000);
    expect((r.let as string[]).join(" ")).toContain("ondergrens");
    expect((r.let as string[]).join(" ")).toContain("de eerste 10000 features");
  });

  test.each([
    ["bbox", { dataset: OGC, type: "ogc-api", bbox: [5, 52, 5.1, 52.1] }, "bbox"],
    ["group", { dataset: OGC, type: "ogc-api", group: ["naam"] }, "group"],
    ["offset", { dataset: OGC, type: "ogc-api", offset: 10 }, "offset"],
    ["Socrata", { dataset: "m9d7-ebf2" }, "socrata"],
    ["CSV", { dataset: `${PUBLIC}/f.csv` }, "download"],
  ])("gebied with %s is refused with a hint", async (_name, input, word) => {
    const e = await fails({ ...input, gebied: "Test" }, ogcRoute());
    expect(e.message).toContain("gebied");
    expect(e.message.toLowerCase()).toContain(word);
  });
});
