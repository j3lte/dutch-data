import { describe, expect, test } from "bun:test";
import { capabilitiesUrl, featureInfoRequest, findLayer, insideExtent, parseCapabilities, parseFeatureInfo, serviceException, wmsBase, type WmsAnswer, type WmsCrs, type WmsLayer, type WmsRequest, type WmsService } from "../../src/lib/wms.ts";

const BOX = `<EX_GeographicBoundingBox><westBoundLongitude>3.0</westBoundLongitude><eastBoundLongitude>7.5</eastBoundLongitude><southBoundLatitude>50.5</southBoundLatitude><northBoundLatitude>53.7</northBoundLatitude></EX_GeographicBoundingBox>`;

/** The shape of a 1.3.0 answer: a nameless root layer, a group, inheritance, Style and Attribution with own names. */
const CAPS = `<?xml version="1.0" encoding="UTF-8"?>
<WMS_Capabilities version="1.3.0" xmlns="http://www.opengis.net/wms">
  <Service><Name>WMS</Name><Title>Test &amp; maps</Title></Service>
  <Capability>
    <Request>
      <GetCapabilities><Format>text/xml</Format></GetCapabilities>
      <GetMap><Format>image/png</Format><Format>application/json;type=utfgrid</Format></GetMap>
      <GetFeatureInfo><Format>text/plain</Format><Format>application/json; subtype=geojson</Format><Format>application/json</Format></GetFeatureInfo>
    </Request>
    <Layer queryable="1">
      <Title>root</Title>
      <CRS>CRS:84</CRS><CRS>EPSG:28992</CRS><CRS>EPSG:900913</CRS>
      ${BOX}
      <Attribution><Title>Someone</Title></Attribution>
      <Layer>
        <Name>grp</Name><Title>Group</Title>
        <MinScaleDenominator>5000</MinScaleDenominator>
        <Layer>
          <Name>ank:heat</Name><Title>Heat</Title>
          <Abstract>  Hot
             spots  </Abstract>
          <CRS>EPSG:4326</CRS><CRS>EPSG:3857</CRS>
          <Dimension name="time" default="2022">2020,2022</Dimension>
          <Style><Name>styleName</Name><Title>styleTitle</Title></Style>
        </Layer>
        <Layer queryable="0"><Name>deeper</Name><Title>Deeper</Title>
          <EX_GeographicBoundingBox><westBoundLongitude>5</westBoundLongitude><eastBoundLongitude>6</eastBoundLongitude><southBoundLatitude>52</southBoundLatitude><northBoundLatitude>53</northBoundLatitude></EX_GeographicBoundingBox>
        </Layer>
      </Layer>
      <Layer><Name>badbox</Name><LatLonBoundingBox minx="9" miny="1" maxx="2" maxy="3"/></Layer>
    </Layer>
  </Capability>
</WMS_Capabilities>`;

const CAPS_111 = `<?xml version="1.0"?>
<!DOCTYPE WMT_MS_Capabilities SYSTEM "http://schemas.opengis.net/wms/1.1.1/WMS_MS_Capabilities.dtd" [ <!ELEMENT VendorSpecificCapabilities EMPTY> ]>
<WMT_MS_Capabilities version="1.1.1">
  <Service><Title>Old</Title></Service>
  <Capability>
    <Request><GetFeatureInfo><Format>text/javascript</Format><Format>application/x-jsonp</Format><Format>application/vnd.geo+json</Format></GetFeatureInfo></Request>
    <Layer>
      <SRS>EPSG:4326 EPSG:28992</SRS><SRS>CRS:84</SRS>
      <LatLonBoundingBox minx="3" miny="50" maxx="7" maxy="54"/>
      <Layer queryable="1"><Name>a</Name><Title><![CDATA[A <b>]]></Title>
        <ScaleHint min="140" max="1000"/>
        <Dimension name="time" units="ISO8601"/><Extent name="time" default="2021">2021</Extent>
      </Layer>
    </Layer>
  </Capability>
</WMT_MS_Capabilities>`;

function parsed(xml: string): WmsService {
  const s = parseCapabilities(xml);
  if (!s) throw new Error("not parsed");
  return s;
}

function layer(s: WmsService, name: string): WmsLayer {
  const l = s.layers.find((x) => x.name === name);
  if (!l) throw new Error(`no layer ${name}`);
  return l;
}

describe("wmsBase and capabilitiesUrl", () => {
  for (const [from, to] of [
    ["https://x.example/geo/wms", "https://x.example/geo/wms"],
    ["https://x.example/wms?", "https://x.example/wms"],
    ["https://x.example/wms?SERVICE=WMS&Request=GetCapabilities&VERSION=1.1.1#top", "https://x.example/wms"],
    ["https://x.example/cgi?map=/a/b.map&service=wms&layers=a&QUERY_LAYERS=a&bbox=1,2,3,4&info_format=x&i=1&J=2&X=1&y=2&feature_count=1&exceptions=x&styles=&crs=a&srs=b&width=1&height=1&format=x&transparent=true&key=v", "https://x.example/cgi?map=/a/b.map&key=v"],
  ] as const) {
    test(from, () => expect(wmsBase(from)).toBe(to));
  }
  test("capabilitiesUrl appends to the base with ? or &", () => {
    expect(capabilitiesUrl("https://x.example/wms?request=GetMap")).toBe("https://x.example/wms?service=WMS&version=1.3.0&request=GetCapabilities");
    expect(capabilitiesUrl("https://x.example/wms?map=a")).toBe("https://x.example/wms?map=a&service=WMS&version=1.3.0&request=GetCapabilities");
  });
});

describe("parseCapabilities 1.3.0", () => {
  const s = parsed(CAPS);
  test("version, title, formats; JSON is chosen from GetFeatureInfo only", () => {
    expect(s.version).toBe("1.3.0");
    expect(s.title).toBe("Test & maps");
    expect(s.infoFormats).toEqual(["text/plain", "application/json; subtype=geojson", "application/json"]);
    expect(s.jsonFormat).toBe("application/json");
  });
  test("named layers in document order; a nameless layer only passes on", () => {
    expect(s.layers.map((l) => l.name)).toEqual(["grp", "ank:heat", "deeper", "badbox"]);
  });
  test("a group lists its named descendants; a leaf has none", () => {
    expect(layer(s, "grp").children).toEqual(["ank:heat", "deeper"]);
    expect(layer(s, "ank:heat").children).toBeUndefined();
  });
  test("Style and Attribution names are not the layer's", () => {
    expect(layer(s, "ank:heat").title).toBe("Heat");
    expect(s.layers.some((l) => l.name === "styleName")).toBe(false);
  });
  test("abstract collapsed, inherited queryable, crs, extent, minScale, dimensions", () => {
    const l = layer(s, "ank:heat");
    expect(l.abstract).toBe("Hot spots");
    expect(l.queryable).toBe(true);
    expect(l.crs).toEqual(["EPSG:28992", "CRS:84", "EPSG:4326", "EPSG:3857"]);
    expect(l.extent).toEqual([3, 50.5, 7.5, 53.7]);
    expect(l.minScale).toBe(5000);
    expect(l.dimensions).toEqual([{ name: "time", default: "2022" }]);
  });
  test("own queryable 0 and own extent win; an impossible extent counts as absent", () => {
    expect(layer(s, "deeper").queryable).toBe(false);
    expect(layer(s, "deeper").extent).toEqual([5, 52, 6, 53]);
    expect(layer(s, "badbox").extent).toEqual([3, 50.5, 7.5, 53.7]);
  });
  test("an abstract is cut at 600 characters", () => {
    const long = parsed(`<WMS_Capabilities><Capability><Layer><Name>a</Name><Abstract>${"x".repeat(900)}</Abstract></Layer></Capability></WMS_Capabilities>`);
    expect(long.layers[0]?.abstract).toHaveLength(600);
    expect(long.layers[0]?.queryable).toBe(false);
    expect(long.layers[0]?.crs).toEqual([]);
    expect(long.jsonFormat).toBeUndefined();
  });
  test("an element prefix as the root has it is read", () => {
    const p = parsed(`<w:WMS_Capabilities xmlns:w="x"><w:Capability><w:Layer><w:Name>a</w:Name></w:Layer></w:Capability></w:WMS_Capabilities>`);
    expect(p.layers.map((l) => l.name)).toEqual(["a"]);
  });
});

describe("parseCapabilities 1.1.1 and other documents", () => {
  const s = parsed(CAPS_111);
  test("version, SRS list without CRS:84, LatLonBoundingBox, ScaleHint, Extent default", () => {
    expect(s.version).toBe("1.1.1");
    expect(s.jsonFormat).toBe("application/vnd.geo+json");
    const a = layer(s, "a");
    expect(a.title).toBe("A <b>");
    expect(a.crs).toEqual(["EPSG:28992", "EPSG:4326"]);
    expect(a.extent).toEqual([3, 50, 7, 54]);
    expect(a.minScale).toBeCloseTo(140 / Math.SQRT2 / 0.00028, 6);
    expect(a.dimensions).toEqual([{ name: "time", default: "2021" }]);
  });
  test("a service without named layers is still a service", () => {
    expect(parsed("<WMS_Capabilities><Capability><Layer><Title>t</Title></Layer></Capability></WMS_Capabilities>").layers).toEqual([]);
  });
  for (const [name, body] of [
    ["an HTML login page", '<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>Login</body></html>'],
    ["an exception report", '<ServiceExceptionReport><ServiceException>no</ServiceException></ServiceExceptionReport>'],
    ["a truncated document", CAPS.slice(0, 900)],
    ["text", "nope"],
  ] as const) {
    test(`${name} is not a capabilities document`, () => expect(parseCapabilities(body)).toBeUndefined());
  }
});

describe("serviceException", () => {
  for (const [body, want] of [
    ['<?xml version="1.0"?><ServiceExceptionReport version="1.3.0" xmlns="http://www.opengis.net/ogc"><ServiceException code="LayerNotDefined" locator="layers">\n  Could not find layer x\n</ServiceException></ServiceExceptionReport>', "LayerNotDefined: Could not find layer x"],
    ['<!DOCTYPE ServiceExceptionReport SYSTEM "x.dtd"><ServiceExceptionReport version="1.1.1"><ServiceException><![CDATA[Java heap space]]></ServiceException></ServiceExceptionReport>', "Java heap space"],
    ['<ows:ExceptionReport xmlns:ows="x"><ows:Exception exceptionCode="InvalidParameterValue"><ows:ExceptionText>bad</ows:ExceptionText></ows:Exception></ows:ExceptionReport>', "InvalidParameterValue: bad"],
    ["<html><body>x</body></html>", undefined],
    ['{"type":"FeatureCollection"}', undefined],
  ] as const) {
    test(String(want), () => expect(serviceException(body)).toBe(want));
  }
});

describe("findLayer", () => {
  const s: WmsService = {
    version: "1.3.0",
    title: "",
    infoFormats: [],
    layers: ["ank:heat", "Heat", "ank:x", "rivm:x", "noise", "ank:only"].map((name) => ({ name, title: name, queryable: true, crs: [] })),
  };
  for (const [asked, want] of [
    ["ank:heat", "ank:heat"],
    ["Heat", "Heat"],
    ["heat", "Heat"],
    ["ANK:HEAT", "ank:heat"],
    ["only", "ank:only"],
    ["ank:noise", "noise"],
    ["x", undefined],
    ["other:only", undefined],
    ["nothing", undefined],
  ] as const) {
    test(`${asked} -> ${want}`, () => expect(findLayer(s, asked)?.name).toBe(want));
  }
});

const P = { x: 140000.25, y: 455000.25, lat: 52.08, lon: 5.17 };
const BASE: WmsService = { version: "1.3.0", title: "t", infoFormats: ["application/json"], jsonFormat: "application/json", layers: [] };
function lyr(crs: WmsCrs[], extra: Partial<WmsLayer> = {}): WmsLayer {
  return { name: "a b", title: "a", queryable: true, crs, ...extra };
}
function params(r: WmsRequest | undefined): URLSearchParams {
  return new URL(r?.url ?? "").searchParams;
}
function bbox(r: WmsRequest | undefined): number[] {
  return (params(r).get("bbox") ?? "").split(",").map(Number);
}

describe("insideExtent", () => {
  const l = lyr([], { extent: [5, 52, 6, 53] });
  for (const [lat, lon, want] of [[52.5, 5.5, true], [51.995, 5.5, true], [51.98, 5.5, false], [52.5, 6.009, true], [52.5, 6.02, false]] as const) {
    test(`${lat},${lon} ${want}`, () => expect(insideExtent(l, { ...P, lat, lon })).toBe(want));
  }
  test("no extent: inside", () => expect(insideExtent(lyr([]), P)).toBe(true));
});

describe("featureInfoRequest", () => {
  test("28992: 101x101, point in the centre of pixel 50,50, 0.01 m", () => {
    const r = featureInfoRequest("https://x.example/wms?request=GetCapabilities", BASE, lyr(["EPSG:28992", "CRS:84"]), P);
    expect(r?.crs).toBe("EPSG:28992");
    expect(r?.at).toEqual([140000.25, 455000.25]);
    expect(r?.pixelM).toBe(0.01);
    expect(r?.url).toContain("layers=a%20b&query_layers=a%20b&styles=&");
    const q = params(r);
    expect(Object.fromEntries(q)).toEqual({ service: "WMS", version: "1.3.0", request: "GetFeatureInfo", layers: "a b", query_layers: "a b", styles: "", crs: "EPSG:28992", bbox: "139999.745,454999.745,140000.755,455000.755", width: "101", height: "101", format: "image/png", info_format: "application/json", feature_count: "50", i: "50", j: "50" });
  });
  test("CRS:84 is lon,lat; 4326 is lat,lon in 1.3.0", () => {
    const [w, s, e, n] = bbox(featureInfoRequest("https://x.example/wms", BASE, lyr(["CRS:84"]), P));
    expect((w! + e!) / 2).toBeCloseTo(5.17, 9);
    expect((s! + n!) / 2).toBeCloseTo(52.08, 9);
    expect((n! - s!) * 111320).toBeCloseTo(1.01, 3);
    expect((e! - w!) * 111320 * Math.cos((52.08 * Math.PI) / 180)).toBeCloseTo(1.01, 3);
    const lat = bbox(featureInfoRequest("https://x.example/wms", BASE, lyr(["EPSG:4326"]), P));
    expect((lat[0]! + lat[2]!) / 2).toBeCloseTo(52.08, 9);
    expect((lat[1]! + lat[3]!) / 2).toBeCloseTo(5.17, 9);
    expect(params(featureInfoRequest("https://x.example/wms", BASE, lyr(["CRS:84"]), P)).get("bbox")).not.toMatch(/e/i);
  });
  test("1.1.1: srs, x, y, 4326 as lon,lat, and no CRS:84", () => {
    const old: WmsService = { ...BASE, version: "1.1.1" };
    const r = featureInfoRequest("https://x.example/wms", old, lyr(["CRS:84", "EPSG:4326"]), P);
    const q = params(r);
    expect([q.get("srs"), q.get("x"), q.get("y"), q.get("crs"), q.get("i"), q.get("version")]).toEqual(["EPSG:4326", "50", "50", null, null, "1.1.1"]);
    const b = bbox(r);
    expect((b[0]! + b[2]!) / 2).toBeCloseTo(5.17, 9);
    expect(featureInfoRequest("https://x.example/wms", old, lyr(["CRS:84"]), P)).toBeUndefined();
  });
  test("3857: spherical mercator with the pixel divided by cos(lat)", () => {
    const b = bbox(featureInfoRequest("https://x.example/wms", BASE, lyr(["EPSG:3857"]), P));
    expect((b[0]! + b[2]!) / 2).toBeCloseTo((6378137 * 5.17 * Math.PI) / 180, 2);
    expect((b[1]! + b[3]!) / 2).toBeCloseTo(6378137 * Math.log(Math.tan(Math.PI / 4 + (52.08 * Math.PI) / 360)), 2);
    expect((b[2]! - b[0]!) * Math.cos((52.08 * Math.PI) / 180)).toBeCloseTo(1.01, 3);
  });
  test("a MinScaleDenominator widens the pixel just past it", () => {
    expect(featureInfoRequest("https://x.example/wms", BASE, lyr(["EPSG:28992"], { minScale: 20 }), P)?.pixelM).toBe(0.01);
    const r = featureInfoRequest("https://x.example/wms", BASE, lyr(["EPSG:28992"], { minScale: 10_000 }), P);
    expect(r?.pixelM).toBeCloseTo(10_000 * 1.01 * 0.00028, 9);
    const [w, , e] = bbox(r);
    expect(e! - w!).toBeCloseTo(101 * r!.pixelM, 3);
  });
  test("no CRS or no JSON: undefined", () => {
    expect(featureInfoRequest("https://x.example/wms", BASE, lyr([]), P)).toBeUndefined();
    const { jsonFormat: _j, ...noJson } = BASE;
    expect(featureInfoRequest("https://x.example/wms", noJson, lyr(["EPSG:28992"]), P)).toBeUndefined();
  });
});

const RD: WmsRequest = { url: "u", crs: "EPSG:28992", at: [140000, 455000], pixelM: 0.01 };
function fc(...features: unknown[]): string {
  return JSON.stringify({ type: "FeatureCollection", features });
}
function cellF(x: number, y: number, value_list: string, extra: Record<string, unknown> = {}): unknown {
  return { type: "Feature", geometry: { type: "Point", coordinates: [x, y] }, properties: { value_list, ...extra } };
}
function geo(properties: Record<string, unknown>): unknown {
  return { type: "Feature", id: "", geometry: null, properties };
}
function reading(body: string, req = RD) {
  const a: WmsAnswer = parseFeatureInfo(body, req);
  if (!a.ok) throw new Error(a.reason);
  return a.reading;
}
function bands(body: string) {
  const r = reading(body);
  if (r.kind !== "raster") throw new Error(r.kind);
  return r.bands;
}

describe("parseFeatureInfo: MapServer raster", () => {
  const four = fc(cellF(139999.75, 455000.25, "2.0519"), cellF(140000.25, 455000.25, "2.0363"), cellF(139999.75, 454999.75, "2.0402"), cellF(140000.25, 454999.75, "2.0371"));
  test("a corner of four cells: the one with the largest x and then the smallest y, the range of all", () => {
    expect(reading(four)).toEqual({ kind: "raster", bands: [{ name: "value_list", value: 2.0371, raw: 2.0371, status: "value" }] as never, cell: [140000.25, 454999.75], neighbours: { cells: 4, min: 2.0363, max: 2.0519 } });
  });
  test("an interior point: the nearest cell", () => {
    const r = reading(four, { ...RD, at: [139999.76, 455000.24] });
    expect(r.kind === "raster" && r.bands[0]?.value).toBe(2.0519);
  });
  test("one cell, with its class as label; equal centres count once", () => {
    expect(reading(fc(cellF(140000.25, 455000.25, "3", { class: "Zand", x: 1, red: 2 }), cellF(140000.25, 455000.25, "3", { class: "Zand" })))).toEqual({ kind: "raster", bands: [{ name: "value_list", value: 3, raw: 3, status: "value" }] as never, label: "Zand", cell: [140000.25, 455000.25] });
  });
  test("cell only in RD; degrees are compared in metres, in either axis order", () => {
    const req: WmsRequest = { url: "u", crs: "EPSG:4326", at: [5.17, 52.08], pixelM: 0.01 };
    for (const swap of [false, true]) {
      const at = (lon: number, v: string) => (swap ? cellF(52.08, lon, v) : cellF(lon, 52.08, v));
      const r = reading(fc(at(5.1699, "1"), at(5.1700001, "2")), req);
      expect(r.kind === "raster" && r.bands[0]?.value).toBe(2);
      expect(r.kind === "raster" && r.cell).toBeUndefined();
    }
  });
  test("several bands are named and never doubtful; no-data is still no data", () => {
    expect(bands(fc(cellF(0, 0, "255, 0,-9999"))).map((b) => [b.name, b.value, b.status])).toEqual([["band1", 255, "value"], ["band2", 0, "value"], ["band3", null, "nodata"]]);
  });
  for (const [why, body] of [
    ["two values for one cell", fc(cellF(1, 1, "1"), cellF(1, 1, "2"))],
    ["several cells without a centre", fc(geo({ value_list: "1" }), geo({ value_list: "2" }))],
    ["centres nowhere near the point", fc(cellF(5.1, 52, "1"), cellF(5.2, 52, "2"))],
  ] as const) {
    test(`${why}: no answer`, () => expect(parseFeatureInfo(body, RD).ok).toBe(false));
  }
  test("50 features or more is cut", () => {
    const many = fc(...Array.from({ length: 50 }, (_, i) => cellF(140000 + i, 455000, "1")));
    const a = parseFeatureInfo(many, RD);
    expect(a.ok && a.cut).toBe(true);
    const b = parseFeatureInfo(four, RD);
    expect(b.ok && b.cut).toBe(false);
  });
});

describe("parseFeatureInfo: GeoServer raster and no data", () => {
  test("properties of numbers, no geometry", () => {
    expect(reading(fc(geo({ GRAY_INDEX: 2.186876 })))).toEqual({ kind: "raster", bands: [{ name: "GRAY_INDEX", value: 2.186876, raw: 2.186876, status: "value" }] });
    expect(bands(fc(geo({ RED_BAND: 255, GREEN_BAND: 0 }))).map((b) => b.status)).toEqual(["value", "value"]);
  });
  for (const raw of [null, "NaN", -9999, -9999.9, -99999, -99997, -99990, -32768, -2147483648, -3.4028234663852886e38, 1e30, "-Infinity"]) {
    test(`${raw} is no data`, () => expect(bands(fc(geo({ GRAY_INDEX: raw })))[0]).toEqual({ name: "GRAY_INDEX", value: null, raw: raw as never, status: "nodata" }));
  }
  test("an empty value_list is no data", () => expect(bands(fc(cellF(0, 0, "")))[0]?.status).toBe("nodata"));
  test("a value_list that is no number is not given as a value", () => expect(bands(fc(cellF(0, 0, "abc")))[0]).toEqual({ name: "value_list", value: null, raw: "abc", status: "doubtful" }));
  for (const raw of [255, -127, -128, -99, -999, 9999, 65535, 32767]) {
    test(`${raw} is doubtful`, () => expect(bands(fc(geo({ GRAY_INDEX: raw })))[0]).toEqual({ name: "GRAY_INDEX", value: null, raw, status: "doubtful" }));
  }
  for (const raw of [0, -9998.5, -99989, -10000, 254]) {
    test(`${raw} is a value`, () => expect(bands(fc(geo({ GRAY_INDEX: raw })))[0]?.value).toBe(raw));
  }
  test("two different rasters at one place: no answer", () => expect(parseFeatureInfo(fc(geo({ GRAY_INDEX: 1 }), geo({ GRAY_INDEX: 2 })), RD).ok).toBe(false));
});

describe("parseFeatureInfo: features and failures", () => {
  test("attributes without nested geometry; a no-data number becomes null and is named", () => {
    const poly = { type: "Polygon", coordinates: [] };
    expect(reading(fc({ type: "Feature", geometry: poly, properties: { soilcode: "Rn44C", n: -99997, m: "-9999", z: 255, extent: poly } }, { type: "Feature", geometry: poly, properties: { n: -9999 } }))).toEqual({
      kind: "features",
      features: [{ soilcode: "Rn44C", n: null, m: null, z: 255 }, { n: null }],
      total: 2,
      noData: ["m", "n"],
    });
  });
  test("empty", () => expect(reading(fc())).toEqual({ kind: "empty" }));
  for (const [body, reason] of [
    ['<ServiceExceptionReport><ServiceException code="LayerNotDefined">nope</ServiceException></ServiceExceptionReport>', "LayerNotDefined: nope"],
    ["<!DOCTYPE html><html></html>", "an HTML page"],
    ["GetFeatureInfo results:", "text that is not JSON"],
    ['{"type":"x"}', "JSON without features"],
    ["null", "JSON without features"],
  ] as const) {
    test(reason, () => expect(parseFeatureInfo(body, RD)).toEqual({ ok: false, reason }));
  }
});
