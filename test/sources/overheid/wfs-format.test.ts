// The GeoJSON name differs per WFS server (ArcGIS: GEOJSON): it is read from the capabilities. A refusal that comes as
// an XML report with HTTP 200 is shown with its text.
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { UpstreamError } from "../../../src/core/errors.ts";
import type { Spec } from "../../../src/sources/overheid/spec.ts";
import { jsonFormat, wfs, wfsSchema } from "../../../src/sources/overheid/wfs.ts";
import { json, runTest, text, world, type Route, type TestServices } from "../../support/effect.ts";

const WFS = "https://93.184.216.34/wfs";
const ARCGIS = "https://93.184.216.34/arcgis/services/x/MapServer/WFSServer";
const REPORT =
  '<?xml version="1.0" encoding="utf-8"?><ows:ExceptionReport xmlns:ows="http://www.opengis.net/ows/1.1" version="2.0.0"><ows:Exception exceptionCode="InvalidParameterValue" locator="outputFormat"><ows:ExceptionText>Unknown format</ows:ExceptionText></ows:Exception></ows:ExceptionReport>';
const NOTE = "hoofdletters";

function spec(x: Partial<Spec>): Spec {
  return { filters: [], limit: 25, ...x };
}

/** An operation with its `outputFormat` values, as GeoServer and ArcGIS write them. */
function operation(name: string, formats: readonly string[]): string {
  const values = formats.map((f) => `<ows:Value>${f}</ows:Value>`).join("");
  return `<ows:Operation name="${name}"><ows:DCP/><ows:Parameter name="resultType"><ows:AllowedValues><ows:Value>results</ows:Value></ows:AllowedValues></ows:Parameter><ows:Parameter name="outputFormat"><ows:AllowedValues>${values}</ows:AllowedValues></ows:Parameter></ows:Operation>`;
}

function capabilities(formats: readonly string[]): string {
  return `<wfs:WFS_Capabilities><ows:OperationsMetadata>${operation("GetFeature", formats)}</ows:OperationsMetadata><wfs:FeatureTypeList><wfs:FeatureType><wfs:Name>t</wfs:Name></wfs:FeatureType></wfs:FeatureTypeList></wfs:WFS_Capabilities>`;
}

function xml(body: string): Response {
  return text(body, 200, "application/xml");
}

/** A server that answers GeoJSON under `format` only; `broken`: propertyName gives invalid JSON, as two ArcGIS hosts do. */
function server(format: string, o: { broken?: boolean; hits?: string } = {}): Route {
  return (u) => {
    const p = u.searchParams;
    if (p.get("request") === "GetCapabilities") return xml(capabilities(["application/gml+xml; version=3.2", format]));
    if (p.get("resultType") === "hits") return xml(o.hits ?? '<wfs:FeatureCollection numberMatched="7"/>');
    if (p.get("outputFormat") !== format) return xml(REPORT);
    if (o.broken && p.has("propertyName")) return text('{"features":[{"geometry":{"type":"MultiPolygon",}}]}', 200, "application/json");
    return json({ features: [{ properties: { naam: "a" }, geometry: { type: "Point", coordinates: [5.1, 52.1] } }], numberMatched: 1 });
  };
}

function featureUrls(): string[] {
  return world()
    .calls.map((c) => c.url)
    .filter((u) => u.includes("request=GetFeature"));
}

describe("jsonFormat", () => {
  test.each<[string, string[], string]>([
    ["application/json among others", ["GEOJSON", "application/json"], "application/json"],
    ["application/json in another case", ["Application/JSON"], "application/json"],
    ["ArcGIS", ["GML32", "ESRIGEOJSON", "GEOJSON+ZIP", "GEOJSON"], "GEOJSON"],
    ["geo+json before geojson", ["geojson", "application/geo+json"], "application/geo+json"],
    ["vnd.geo+json", ["json", "application/vnd.geo+json"], "application/vnd.geo+json"],
    ["geojson before json", ["json", "GeoJSON"], "GeoJSON"],
    ["a subtype, spaces around ; ignored", ["application/json;  subtype=geojson"], "application/json;  subtype=geojson"],
    ["look-alikes only", ["ESRIGEOJSON", "GEOJSON+ZIP", "jsonp", "application/fg+json"], "application/json"],
    ["nothing listed", [], "application/json"],
  ])("%s", (_name, formats, expected) => {
    expect(jsonFormat(capabilities(formats))).toBe(expected);
  });

  test.each<[string, string]>([
    ["no prefix, single quotes, no AllowedValues", "<Operation name='GetFeature'><Parameter name='outputFormat'><Value>GEOJSON</Value></Parameter></Operation>"],
    ["another prefix", '<o:Operation name="GetFeature"><o:Parameter name="outputFormat"><o:AllowedValues><o:Value>GEOJSON</o:Value></o:AllowedValues></o:Parameter></o:Operation>'],
  ])("%s", (_name, caps) => {
    expect(jsonFormat(caps)).toBe("GEOJSON");
  });

  test.each<[string, string]>([
    ["another operation", operation("DescribeFeatureType", ["GEOJSON"]) + operation("GetFeature", ["text/xml"])],
    ["GetFeature without outputFormat, the next operation with one", `<ows:Operation name="GetFeature"></ows:Operation>${operation("GetGmlObject", ["GEOJSON"])}`],
    ["no capabilities", "<html>error</html>"],
  ])("%s is not read", (_name, caps) => {
    expect(jsonFormat(caps)).toBe("application/json");
  });
});

describe("WFS of a server that names GeoJSON GEOJSON", () => {
  const route = server("GEOJSON", { broken: true });

  test("rows", async () => {
    const r = await runTest(wfs(ARCGIS, spec({})), { route });
    expect(r.rijen).toEqual([{ naam: "a" }]);
    expect(r.let).toBeUndefined();
  });

  test("schema", async () => {
    const r = await runTest(wfsSchema(ARCGIS), { route });
    expect(r.velden).toEqual([{ veld: "naam", voorbeeld: "a" }]);
  });

  test("a group: propertyName breaks the answer, so whole features are asked", async () => {
    const r = await runTest(wfs(ARCGIS, spec({ group: ["naam"] })), { route });
    expect(r.rijen).toEqual([{ naam: "a", aantal: 1 }]);
    expect(featureUrls().map((u) => new URL(u).searchParams.has("propertyName"))).toEqual([true, false]);
  });

  test("count", async () => {
    const r = await runTest(wfs(ARCGIS, spec({ count: true })), { route });
    expect(r.totaal).toBe(7);
  });

  test("geo", async () => {
    const r = await runTest(wfs(ARCGIS, spec({ geo: true })), { route });
    expect(featureUrls()[0]).toContain("outputFormat=GEOJSON");
    expect(JSON.stringify(r)).toContain("5.1");
  });
});

test("a server that lists application/json gets the same URL as before", async () => {
  await runTest(wfs(WFS, spec({})), { route: server("application/json") });
  expect(featureUrls()).toEqual([`${WFS}?service=WFS&version=2.0.0&request=GetFeature&typeNames=t&outputFormat=application%2Fjson&count=25&startIndex=0`]);
});

describe("an XML report with HTTP 200", () => {
  const refused: Route = (u) => (u.searchParams.get("request") === "GetCapabilities" ? xml(capabilities([])) : xml(REPORT));

  test.each<[string, () => Effect.Effect<unknown, unknown, TestServices>]>([
    ["rows", () => wfs(WFS, spec({}))],
    ["schema", () => wfsSchema(WFS)],
    ["count", () => wfs(WFS, spec({ count: true }))],
  ])("%s: the server's text", async (_name, run) => {
    const e = (await runTest(Effect.flip(run()), { route: refused })) as UpstreamError;
    expect(e).toBeInstanceOf(UpstreamError);
    expect(e).toMatchObject({ status: 200, reason: "refused", message: "93.184.216.34: InvalidParameterValue: Unknown format" });
  });

  test("a long text is cut", async () => {
    const route: Route = (u) => (u.searchParams.get("request") === "GetCapabilities" ? xml(capabilities([])) : xml(REPORT.replace("Unknown format", "x".repeat(5000))));
    const e = (await runTest(Effect.flip(wfsSchema(WFS)), { route })) as UpstreamError;
    expect(e.message.length).toBeLessThan(360);
  });

  test("a body that is no report keeps the old message", async () => {
    const route: Route = (u) => (u.searchParams.get("request") === "GetCapabilities" ? xml(capabilities([])) : text("<html><body>Busy</body></html>", 200, "text/html"));
    const e = (await runTest(Effect.flip(wfsSchema(WFS)), { route })) as UpstreamError;
    expect(e).toMatchObject({ status: 200, reason: "refused", message: "invalid JSON from 93.184.216.34" });
  });
});

describe("`~` and case", () => {
  const filters = [{ veld: "naam", op: "~" as const, waarde: "a" }];

  test.each([{ count: true }, {}])("an ArcGIS server may mind case: a note (%o)", async (x) => {
    const r = await runTest(wfs(ARCGIS, spec({ filters, ...x })), { route: server("GEOJSON") });
    expect(r.let?.join(" ")).toContain(NOTE);
  });

  test("no note on another server", async () => {
    const r = await runTest(wfs(WFS, spec({ filters })), { route: server("application/json") });
    expect(r.let).toBeUndefined();
  });

  test("no note without `~`", async () => {
    const r = await runTest(wfs(ARCGIS, spec({ filters: [{ veld: "naam", op: "=", waarde: "a" }] })), { route: server("GEOJSON") });
    expect(r.let).toBeUndefined();
  });
});
