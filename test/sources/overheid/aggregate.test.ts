/**
 * An aggregate without `group` comes back under its own name on every backend, and `totaal` is the row count or absent.
 * Groups cut at `limit` say so.
 */
import { describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import type { ToolDef, ToolServices } from "../../../src/core/tool.ts";
import { source } from "../../../src/sources/overheid/index.ts";
import { json, runTest, text, world, type Route } from "../../support/effect.ts";

type Obj = Record<string, unknown>;
const PUBLIC = "https://93.184.216.34";
const OGC = `${PUBLIC}/x/ogc/v1/collections/c`;
const ARC = `${PUBLIC}/arcgis/rest/services/L/FeatureServer/0`;
const WFS = `${PUBLIC}/wfs`;
const CSV = `${PUBLIC}/f.csv`;
const tool = source.tools.find((t) => t.name === "overheid_query") as ToolDef;

function call(input: Obj, route: Route): Promise<Obj> {
  const decoded = Schema.decodeUnknownEffect(tool.parameters)(input) as Effect.Effect<ToolDef["parameters"]["Type"], Schema.SchemaError>;
  return runTest(Effect.flatMap(decoded, (i) => tool.handler(i) as Effect.Effect<Obj, unknown, ToolServices>), { route });
}

const ROWS = [
  { g: "a", n: "5" },
  { g: "b", n: "7" },
  { g: "c", n: "1" },
];
const FEATURES = ROWS.map((properties, id) => ({ type: "Feature", id, properties, geometry: null }));

const csvRoute: Route = () => text(`g;n\n${ROWS.map((r) => `${r.g};${r.n}`).join("\n")}\n`, 200, "text/csv");
const ogcRoute: Route = (u) => {
  if (u.pathname.endsWith("/conformance")) return json({ conformsTo: [] });
  return json({ features: FEATURES });
};
const wfsRoute: Route = (u) => {
  if (u.searchParams.get("request") === "GetCapabilities") return text("<FeatureType><Name>t</Name></FeatureType>", 200, "application/xml");
  if (u.searchParams.get("resultType") === "hits") return text('<x numberMatched="3"/>', 200, "application/xml");
  return json({ features: FEATURES, numberMatched: 3 });
};
/** Three groups, or the sum, or the count. */
const arcRoute: Route = (u) => {
  if (!u.pathname.endsWith("/query")) return json({ name: "L", fields: [{ name: "g", type: "esriFieldTypeString" }, { name: "n", type: "esriFieldTypeInteger" }] });
  if (u.searchParams.get("returnCountOnly")) return json({ count: 3 });
  if (u.searchParams.get("groupByFieldsForStatistics")) return json({ features: [{ attributes: { g: "b", aantal: 9 } }, { attributes: { g: "a", aantal: 5 } }, { attributes: { g: "c", aantal: 1 } }] });
  return json({ features: [{ attributes: { sum_n: 13 } }] });
};

const BACKENDS: [string, string, Route][] = [
  ["csv", CSV, csvRoute],
  ["ogc-api", OGC, ogcRoute],
  ["wfs", WFS, wfsRoute],
  ["arcgis", ARC, arcRoute],
];

describe("aggregate without group", () => {
  test.each(BACKENDS)("%s: count + sum → sum_n in a row, totaal is the row count", async (type, dataset, route) => {
    const r = await call({ dataset, type, count: true, agg: "sum:n" }, route);
    expect(r.rijen).toEqual([{ sum_n: 13 }]);
    expect(r.totaal).toBe(3);
  });

  test.each(BACKENDS)("%s: without count the same row, totaal the row count or absent", async (type, dataset, route) => {
    const r = await call({ dataset, type, agg: "sum:n", limit: 1 }, route);
    expect(r.rijen).toEqual([{ sum_n: 13 }]);
    expect([3, undefined]).toContain(r.totaal as number);
  });

  test("socrata: one request with the sum and the row count", async () => {
    const r = await call({ dataset: "m9d7-ebf2", count: true, agg: "sum:n" }, () => json([{ sum_n: "13", aantal: "3" }]));
    expect(r.rijen).toEqual([{ sum_n: 13 }]);
    expect(r.totaal).toBe(3);
    expect(new URL(world().calls[0]!.url).searchParams.get("$select")).toBe("sum(n) as sum_n,count(*) as aantal");
  });

  test("socrata: a sum of nothing is null, and no totaal without count", async () => {
    const r = await call({ dataset: "m9d7-ebf2", agg: "sum:n" }, () => json([{}]));
    expect(r.rijen).toEqual([{ sum_n: null }]);
    expect(r.totaal).toBeUndefined();
  });

  test("no matching row: one row with null", async () => {
    const r = await call({ dataset: CSV, type: "csv", agg: "max:n", filter: ["g=zz"] }, csvRoute);
    expect(r.rijen).toEqual([{ max_n: null }]);
  });
});

describe("groups cut at limit", () => {
  test.each(BACKENDS)("%s: offset skips groups and a note says there are more", async (type, dataset, route) => {
    const all = await call({ dataset, type, group: ["g"], limit: 10 }, route);
    expect(all.let).toBeUndefined();
    const r = await call({ dataset, type, group: ["g"], offset: 1, limit: 1 }, route);
    expect(r.rijen).toEqual([(all.rijen as Obj[])[1]!]);
    expect((r.let as string[]).join(" ")).toContain("niet alle groepen");
  });

  test("socrata: a full page of groups may not be all", async () => {
    const r = await call({ dataset: "m9d7-ebf2", group: ["g"], limit: 2 }, () => json([{ g: "a", aantal: "2" }, { g: "b", aantal: "1" }]));
    expect((r.let as string[]).join(" ")).toContain("mogelijk meer groepen");
  });
});

describe("agg count without group", () => {
  test.each(BACKENDS)("%s: it means count: true", async (type, dataset, route) => {
    const r = await call({ dataset, type, agg: "count" }, route);
    expect(r.totaal).toBe(3);
    expect(r.rijen).toEqual([]);
  });
});
