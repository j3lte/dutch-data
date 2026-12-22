// A digits-only filter value is quoted by the column's type: BAG identificatie is text, bouwjaar a number.
import { describe, expect, test } from "bun:test";
import { arcgis } from "../../../src/sources/overheid/arcgis.ts";
import { arcgisWhere } from "../../../src/sources/overheid/arcgis.ts";
import { cql2, ogc } from "../../../src/sources/overheid/ogc.ts";
import { parseCond, type Spec } from "../../../src/sources/overheid/spec.ts";
import { json, runTest, world } from "../../support/effect.ts";

const PUBLIC = "https://93.184.216.34";

function spec(...filters: string[]): Spec {
  return { filters: filters.map(parseCond), limit: 5 };
}

describe("unknown column type", () => {
  test.each([
    ["1937", "1937"],
    ["-1.5", "-1.5"],
    ["0", "0"],
    ["0.5", "0.5"],
    ["123456789012345", "123456789012345"],
    ["0363", "'0363'"],
    ["0363100012061227", "'0363100012061227'"],
    ["1234567890123456", "'1234567890123456'"],
    ["abc", "'abc'"],
  ])("%s → %s", (v, out) => {
    expect(cql2([parseCond(`x=${v}`)], false)).toBe(`x = ${out}`);
    expect(arcgisWhere(spec(`x=${v}`))).toBe(`x = ${out}`);
  });
});

test("OGC: the queryables' types decide", async () => {
  await runTest(ogc(`${PUBLIC}/x/ogc/v1/collections/c`, spec("identificatie=12", "bouwjaar=0999")), {
    route: (u) => {
      if (u.pathname.endsWith("/conformance"))
        return json({ conformsTo: ["http://www.opengis.net/spec/ogcapi-features-3/1.0/conf/filter", "http://www.opengis.net/spec/cql2/1.0/conf/cql2-text"] });
      if (u.pathname.endsWith("/queryables")) return json({ properties: { identificatie: { type: "string" }, bouwjaar: { type: "integer" } } });
      return json({ features: [] });
    },
  });
  const items = world().calls.map((c) => new URL(c.url)).find((u) => u.pathname.endsWith("/items"));
  expect(items?.searchParams.get("filter")).toBe("identificatie = '12' AND bouwjaar = 0999");
});

test("ArcGIS: the layer's field types decide, whatever the case of the name", async () => {
  await runTest(arcgis(`${PUBLIC}/arcgis/rest/services/L/FeatureServer/0`, spec("code=12", "Jaar=0999")), {
    route: (u) => {
      if (u.pathname.endsWith("/query")) return json({ features: [] });
      return json({ fields: [{ name: "CODE", type: "esriFieldTypeString" }, { name: "jaar", type: "esriFieldTypeSmallInteger" }] });
    },
  });
  const q = world().calls.map((c) => new URL(c.url)).find((u) => u.pathname.endsWith("/query"));
  expect(q?.searchParams.get("where")).toBe("code = '12' AND Jaar = 0999");
});

test("OGC: a queryable declared boolean takes bare true or false", async () => {
  await runTest(ogc(`${PUBLIC}/x/ogc/v1/collections/c`, spec("geldig=True", "actief!=false", "naam=true")), {
    route: (u) => {
      if (u.pathname.endsWith("/conformance"))
        return json({ conformsTo: ["http://www.opengis.net/spec/ogcapi-features-3/1.0/conf/filter", "http://www.opengis.net/spec/cql2/1.0/conf/cql2-text"] });
      if (u.pathname.endsWith("/queryables")) return json({ properties: { geldig: { type: "boolean" }, actief: { type: "boolean" }, naam: { type: "string" } } });
      return json({ features: [] });
    },
  });
  const items = world().calls.map((c) => new URL(c.url)).find((u) => u.pathname.endsWith("/items"));
  expect(items?.searchParams.get("filter")).toBe("geldig = true AND actief <> false AND naam = 'true'");
});

test.each([
  ["esriFieldTypeDate", "d>=2024-01-01", "d >= DATE '2024-01-01'"],
  ["esriFieldTypeDateOnly", "D=2024-01-01", "D = DATE '2024-01-01'"],
  ["esriFieldTypeString", "d=2024-01-01", "d = '2024-01-01'"],
  ["esriFieldTypeDate", "d>=2024-01-01 10:00:00", "d >= '2024-01-01 10:00:00'"],
])("ArcGIS %s: %s", (type, filter, out) => {
  expect(arcgisWhere(spec(filter), [{ name: "d", type }])).toBe(out);
});
