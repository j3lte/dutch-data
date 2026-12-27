import { describe, expect, test } from "bun:test";
import { CUT_RASTER, answerParams, capabilitiesUrl, featureInfoRequest, findLayer, insideExtent, parseCapabilities, parseFeatureInfo, serviceException, wmsBase, type WmsAnswer, type WmsCrs, type WmsLayer, type WmsRequest, type WmsService } from "../../src/lib/wms.ts";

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
    ["https://x.example/wms?buffer=10&map=a&Time=2020", "https://x.example/wms?map=a&Time=2020"],
    ["https://x.example/cgi?map=/a/b.map&service=wms&layers=a&QUERY_LAYERS=a&bbox=1,2,3,4&info_format=x&i=1&J=2&X=1&y=2&feature_count=1&exceptions=x&styles=&crs=a&srs=b&width=1&height=1&format=x&transparent=true&key=v", "https://x.example/cgi?map=/a/b.map&key=v"],
    // a GetMap preview's own limit for the drawing: GeoServer applies it to GetFeatureInfo too
    ["https://x.example/geoserver/a/wms?service=WMS&request=GetMap&layers=a:b&maxFeatures=40000", "https://x.example/geoserver/a/wms"],
    ["https://x.example/wms?map=a&MAXFEATURES=1", "https://x.example/wms?map=a"],
  ] as const) {
    test(from, () => expect(wmsBase(from)).toBe(to));
  }
  test("capabilitiesUrl appends to the base with ? or &", () => {
    expect(capabilitiesUrl("https://x.example/wms?request=GetMap")).toBe("https://x.example/wms?service=WMS&version=1.3.0&request=GetCapabilities");
    expect(capabilitiesUrl("https://x.example/wms?map=a")).toBe("https://x.example/wms?map=a&service=WMS&version=1.3.0&request=GetCapabilities");
  });
});

describe("answerParams", () => {
  test("the kept parameters that change the answer", () => {
    expect(answerParams("https://x.example/wms?map=a&TIME=2020&dim_height=2&CQL_FILTER=a%3D1&sld_body=x&env=a&key=v&elevation=0&filter=f&featureid=1&viewparams=a&SLD=u&layers=q&layerDefs=a&propertyName=b&FEATUREVERSION=1#f")).toEqual(["time", "dim_height", "cql_filter", "sld_body", "env", "elevation", "filter", "featureid", "viewparams", "sld", "layerdefs", "propertyname", "featureversion"]);
    expect(answerParams("https://x.example/wms?map=a")).toEqual([]);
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
  test("titles and abstracts escaped twice are decoded twice, names once", () => {
    const twice = parsed(`<WMS_Capabilities><Service><Title>A &amp;amp; B</Title></Service><Capability><Layer><Name>a&amp;amp;b</Name><Title>&amp;quot;t&amp;quot;</Title><Abstract>het &amp;#x27;AHN&amp;#x27;&amp;#10;x &amp; y &amp;onbekend;</Abstract></Layer></Capability></WMS_Capabilities>`);
    expect(twice.title).toBe("A & B");
    expect(twice.layers[0]).toMatchObject({ name: "a&amp;b", title: '"t"', abstract: "het 'AHN' x & y &onbekend;" });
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

const P = { x: 140000.25, y: 455000.25, lat: 52.08, lon: 5.17, given: "rd" as const };
const W = { ...P, given: "wgs84" as const };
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
  test("28992: 101x101, point in the centre of pixel 50,50, 1 mm", () => {
    const r = featureInfoRequest("https://x.example/wms?request=GetCapabilities", BASE, lyr(["EPSG:28992", "CRS:84"]), P);
    expect(r?.crs).toBe("EPSG:28992");
    expect(r?.at).toEqual([140000.25, 455000.25]);
    expect(r?.pixelM).toBe(0.001);
    expect(r?.url).toContain("layers=a%20b&query_layers=a%20b&styles=&");
    const q = params(r);
    expect(Object.fromEntries(q)).toEqual({ service: "WMS", version: "1.3.0", request: "GetFeatureInfo", layers: "a b", query_layers: "a b", styles: "", crs: "EPSG:28992", bbox: "140000.1995,455000.1995,140000.3005,455000.3005", width: "101", height: "101", format: "image/png", info_format: "application/json", feature_count: "50", i: "50", j: "50" });
  });
  test("CRS:84 is lon,lat; 4326 is lat,lon in 1.3.0", () => {
    const lon = featureInfoRequest("https://x.example/wms", BASE, lyr(["CRS:84"]), P);
    expect(params(lon).get("bbox")).toBe("5.169999,52.079999,5.170002,52.080001");
    expect([params(lon).get("width"), params(lon).get("height")]).toEqual(["201", "201"]);
    const lat = featureInfoRequest("https://x.example/wms", BASE, lyr(["EPSG:4326"]), P);
    expect(params(lat).get("bbox")).toBe("52.079999,5.169999,52.080001,5.170002");
  });
  test("1.1.1: srs, x, y, 4326 as lon,lat, and no CRS:84", () => {
    const old: WmsService = { ...BASE, version: "1.1.1" };
    const r = featureInfoRequest("https://x.example/wms", old, lyr(["CRS:84", "EPSG:4326"]), P);
    const q = params(r);
    const i130 = params(featureInfoRequest("https://x.example/wms", BASE, lyr(["EPSG:4326"]), P));
    expect([q.get("srs"), q.get("x"), q.get("y"), q.get("crs"), q.get("i"), q.get("version")]).toEqual(["EPSG:4326", i130.get("i"), i130.get("j"), null, null, "1.1.1"]);
    const b = bbox(r);
    expect((b[0]! + b[2]!) / 2).toBeCloseTo(5.17, 5);
    expect(featureInfoRequest("https://x.example/wms", old, lyr(["CRS:84"]), P)).toBeUndefined();
  });
  test("3857: spherical mercator with the pixel divided by cos(lat)", () => {
    const b = bbox(featureInfoRequest("https://x.example/wms", BASE, lyr(["EPSG:3857"]), P));
    expect((b[0]! + b[2]!) / 2).toBeCloseTo((6378137 * 5.17 * Math.PI) / 180, 2);
    expect((b[1]! + b[3]!) / 2).toBeCloseTo(6378137 * Math.log(Math.tan(Math.PI / 4 + (52.08 * Math.PI) / 360)), 2);
    expect((b[2]! - b[0]!) * Math.cos((52.08 * Math.PI) / 180)).toBeCloseTo(0.101, 3);
  });
  test("a MinScaleDenominator widens the pixel to 1.3 times it", () => {
    expect(featureInfoRequest("https://x.example/wms", BASE, lyr(["EPSG:28992"], { minScale: 2 }), P)?.pixelM).toBe(0.001);
    expect(featureInfoRequest("https://x.example/wms", BASE, lyr(["EPSG:28992"], { minScale: 3 }), P)?.pixelM).toBeCloseTo(3 * 1.3 * 0.00028, 9);
    const r = featureInfoRequest("https://x.example/wms", BASE, lyr(["EPSG:28992"], { minScale: 10_000 }), P);
    expect(r?.pixelM).toBeCloseTo(10_000 * 1.3 * 0.00028, 9);
    const [w, , e] = bbox(r);
    expect(e! - w!).toBeCloseTo(101 * r!.pixelM, 3);
  });
  const all: WmsCrs[] = ["EPSG:28992", "CRS:84", "EPSG:4326", "EPSG:3857"];
  for (const [crs, version, point, want] of [
    [all, "1.3.0", P, "EPSG:28992"],
    [all, "1.3.0", W, "CRS:84"],
    [all, "1.1.1", W, "EPSG:4326"],
    [["EPSG:28992", "EPSG:4326"], "1.3.0", W, "EPSG:4326"],
    [["EPSG:28992", "EPSG:3857"], "1.3.0", W, "EPSG:28992"],
    [["CRS:84", "EPSG:3857"], "1.3.0", P, "CRS:84"],
  ] as const) {
    test(`${point.given} point, ${crs.join(" ")} (${version}): ${want}`, () => {
      expect(featureInfoRequest("https://x.example/wms", { ...BASE, version }, lyr([...crs]), point)?.crs).toBe(want);
    });
  }
  test("no CRS or no JSON: undefined", () => {
    expect(featureInfoRequest("https://x.example/wms", BASE, lyr([]), P)).toBeUndefined();
    const { jsonFormat: _j, ...noJson } = BASE;
    expect(featureInfoRequest("https://x.example/wms", noJson, lyr(["EPSG:28992"]), P)).toBeUndefined();
  });
});

/** Points in the Netherlands: round ones, ones on half a micro-degree, and a fixed series (LCG, seed 179). */
function dutchPoints(): [lat: number, lon: number][] {
  let seed = 179;
  const next = (): number => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;
  const fixed: [number, number][] = [[52, 5], [53, 7], [52.5, 5.5], [52.1, 5.3], [52.0907, 5.1214], [52.1000005, 5.3], [52.1, 5.3000005], [52.0000015, 4.9999995], [50.7500005, 3.3600005], [53.5, 7.2]];
  const spread = Array.from({ length: 300 }, (): [number, number] => [50.75 + next() * 2.8, 3.36 + next() * 3.86]);
  return [...fixed, ...spread];
}

interface Asked {
  lat: number;
  lon: number;
  wanted: number;
  r: WmsRequest;
}

/** What is wrong with a degree request as MapServer reads it (6 decimals); empty when nothing is. */
function faults({ lat, lon, wanted, r }: Asked): string[] {
  const q = params(r);
  const text = (q.get("bbox") ?? "").split(",");
  const latFirst = r.crs === "EPSG:4326" && q.get("version") === "1.3.0";
  const [w, s, e, n] = (latFirst ? [1, 0, 3, 2] : [0, 1, 2, 3]).map((k) => Number(text[k])) as [number, number, number, number];
  const size = Number(q.get("width"));
  const [i, j] = [Number(q.get("i") ?? q.get("x")), Number(q.get("j") ?? q.get("y"))];
  const [dx, dy] = [(e - w) / size, (n - s) / size];
  const east = dx * 111_320 * Math.cos((lat * Math.PI) / 180);
  const north = dy * 111_320;
  const checks = {
    "more than 6 decimals": text.every((t) => /^\d+(\.\d{1,6})?$/.test(t)),
    "edges collapse or are out of order": Math.round(w * 1e6) < Math.round(e * 1e6) && Math.round(s * 1e6) < Math.round(n * 1e6),
    "pixel does not hold the point": Math.abs(lon - (w + (i + 0.5) * dx)) <= dx / 2 + 1e-12 && Math.abs(lat - (n - (j + 0.5) * dy)) <= dy / 2 + 1e-12,
    "pixel outside the image": Number.isInteger(i) && Number.isInteger(j) && i >= 0 && i < size && j >= 0 && j < size && q.get("height") === q.get("width"),
    "pixel smaller than wanted": Math.min(east, north) >= wanted * (1 - 1e-6),
    "pixelM is not the larger side": Math.abs(r.pixelM - Math.max(east, north)) < 1e-6 * r.pixelM,
    "at is not the point": r.at[0] === lon && r.at[1] === lat,
  };
  return Object.entries(checks).filter(([, ok]) => !ok).map(([name]) => `${lat},${lon} ${r.crs}: ${name} (${text.join(",")} i=${i} j=${j})`);
}

describe("featureInfoRequest: degree boxes on whole micro-degrees", () => {
  for (const [crs, version] of [["CRS:84", "1.3.0"], ["EPSG:4326", "1.3.0"], ["EPSG:4326", "1.1.1"]] as const) {
    for (const minScale of [undefined, 3, 2_000, 50_000]) {
      test(`${crs} ${version}, minScale ${minScale}`, () => {
        const wanted = Math.max(0.001, (minScale ?? 0) * 1.3 * 0.00028);
        const found = dutchPoints().flatMap(([lat, lon]) => {
          const r = featureInfoRequest("https://x.example/wms", { ...BASE, version }, lyr([crs], minScale ? { minScale } : {}), { ...W, lat, lon }) as WmsRequest;
          const near = minScale || r.pixelM < 0.002 ? [] : [`${lat},${lon}: pixel of ${r.pixelM} m`];
          return [...faults({ lat, lon, wanted, r }), ...near];
        });
        expect(found).toEqual([]);
      });
    }
  }
});

describe("featureInfoRequest: reachM", () => {
  // degrees: MapServer searches 3 x the larger side in degrees all round, plus half a pixel on the ground
  for (const [crs, minScale, want] of [
    ["EPSG:28992", undefined, 0.003],
    ["EPSG:28992", 700, 0.7644],
    ["EPSG:3857", undefined, 0.003],
    ["EPSG:3857", 700, 0.7644],
    ["CRS:84", undefined, 0.005538],
    ["CRS:84", 700, 1.370454],
    ["EPSG:4326", undefined, 0.005538],
    ["EPSG:4326", 700, 1.370454],
  ] as const) {
    test(`${crs}, minScale ${minScale}: ${want} m at latitude 52`, () => {
      const r = featureInfoRequest("https://x.example/wms", BASE, lyr([crs], minScale ? { minScale } : {}), { ...W, lat: 52, lon: 5 });
      expect(r?.reachM).toBeCloseTo(want, 6);
    });
  }
});

const RD: WmsRequest = { url: "u", crs: "EPSG:28992", at: [140000, 455000], pixelM: 0.01, reachM: 0.03 };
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
    const req: WmsRequest = { url: "u", crs: "EPSG:4326", at: [5.17, 52.08], pixelM: 0.01, reachM: 0.03 };
    for (const swap of [false, true]) {
      const at = (lon: number, v: string) => (swap ? cellF(52.08, lon, v) : cellF(lon, 52.08, v));
      const r = reading(fc(at(5.1699, "1"), at(5.1700001, "2")), req);
      expect(r.kind === "raster" && r.bands[0]?.value).toBe(2);
      expect(r.kind === "raster" && r.cell).toBeUndefined();
    }
  });
  test("several bands are named and never doubtful; no-data is still no data", () => {
    expect(bands(fc(cellF(140000.25, 455000.25, "255, 0,-9999"))).map((b) => [b.name, b.value, b.status])).toEqual([["band1", 255, "value"], ["band2", 0, "value"], ["band3", null, "nodata"]]);
  });
  for (const [why, body] of [
    ["two values for one cell", fc(cellF(1, 1, "1"), cellF(1, 1, "2"))],
    ["several cells without a centre", fc(geo({ value_list: "1" }), geo({ value_list: "2" }))],
    ["centres nowhere near the point", fc(cellF(5.1, 52, "1"), cellF(5.2, 52, "2"))],
  ] as const) {
    test(`${why}: no answer`, () => expect(parseFeatureInfo(body, RD).ok).toBe(false));
  }
  test("49 cells are answered; 50 may be a cut answer without the point's own cell: refused", () => {
    const many = (n: number) => fc(...Array.from({ length: n }, (_, i) => cellF(140010 + i, 455000, "1")));
    expect(reading(many(49))).toEqual({ kind: "empty" });
    expect(parseFeatureInfo(many(50), RD)).toEqual({ ok: false, reason: CUT_RASTER });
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
  test("an empty value_list is no data", () => expect(bands(fc(cellF(140000.25, 455000.25, "")))[0]?.status).toBe("nodata"));
  test("a value_list that is no number is not given as a value", () => expect(bands(fc(cellF(140000.25, 455000.25, "abc")))[0]).toEqual({ name: "value_list", value: null, raw: "abc", status: "doubtful" }));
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

function caps(layers: string): WmsService {
  return parsed(`<WMS_Capabilities><Capability><Layer>${layers}</Layer></Capability></WMS_Capabilities>`);
}
function named(name: string, inner = ""): string {
  return `<Layer><Name>${name}</Name>${inner}</Layer>`;
}

describe("capabilities limits", () => {
  test("own MinScaleDenominator beats the parent's", () => {
    const s = caps(named("a", `<MinScaleDenominator>5000</MinScaleDenominator>${named("b", "<MinScaleDenominator>100</MinScaleDenominator>")}`));
    expect(layer(s, "b").minScale).toBe(100);
  });
  test("a Dimension default stays when the Extent has none", () => {
    const s = caps(named("a", '<Dimension name="time" default="2020"/><Extent name="time">2019,2020</Extent>'));
    expect(layer(s, "a").dimensions).toEqual([{ name: "time", default: "2020" }]);
  });
  test("at most 10 dimensions", () => {
    const dims = (p: string) => Array.from({ length: 8 }, (_, i) => `<Dimension name="${p}${i}"/>`).join("");
    const s = caps(named("a", `${dims("x")}${named("b", dims("y"))}`));
    expect(layer(s, "a").dimensions).toHaveLength(8);
    expect(layer(s, "b").dimensions).toHaveLength(10);
  });
  test("a dimension name and default are at most 100 characters", () => {
    const s = caps(named("a", `<Dimension name="${"n".repeat(200)}" default="${"d".repeat(200)}"/>`));
    expect(layer(s, "a").dimensions).toEqual([{ name: "n".repeat(100), default: "d".repeat(100) }]);
  });
  test("at most 5 000 layers; a group keeps 30 child names and the count", () => {
    const s = caps(named("g", Array.from({ length: 5100 }, (_, i) => named(`l${i}`)).join("")));
    expect(s.layers).toHaveLength(5000);
    expect(layer(s, "g").children).toHaveLength(30);
    expect(layer(s, "g").childCount).toBe(5100);
    expect(layer(s, "l0").childCount).toBeUndefined();
  });
  test("a long title is cut; a layer with a long name is dropped, not cut, and still makes its parent a group", () => {
    const s = caps(named("g", `<Title>${"t".repeat(500)}</Title>${named("n".repeat(301))}`) + named("m".repeat(300), "<Title>ok</Title>"));
    expect(s.layers.map((l) => l.name)).toEqual(["g", "m".repeat(300)]);
    expect(layer(s, "g").title).toHaveLength(300);
    expect(layer(s, "g").childCount).toBe(1);
    expect(layer(s, "g").children).toEqual([]);
  });
  test("a name that is not well-formed or holds U+FFFD is dropped", () => {
    const s = caps(named("a&#xD800;") + named("caf\ufffd") + named("ok", "<Title>x&#xD800;</Title>"));
    expect(s.layers.map((l) => l.name)).toEqual(["ok"]);
    expect(s.layers[0]?.title.isWellFormed()).toBe(true);
  });
  test("only usable CRS codes are inherited", () => {
    const many = Array.from({ length: 3000 }, (_, i) => `<CRS>EPSG:${i}</CRS>`).join("");
    expect(caps(`${many}<CRS>epsg:28992</CRS>${named("a")}`).layers[0]?.crs).toEqual(["EPSG:28992"]);
  });
  test("a root named <constructor> is no capabilities document", () => expect(parseCapabilities("<constructor/>")).toBeUndefined());
  test("the code of an exception is bounded", () => {
    const message = serviceException(`<ServiceExceptionReport><ServiceException code="${"c".repeat(5000)}">x</ServiceException></ServiceExceptionReport>`);
    expect(message?.length).toBeLessThan(500);
  });
});

function raster(body: string, req = RD) {
  const r = reading(body, req);
  if (r.kind !== "raster") throw new Error(r.kind);
  return r;
}

describe("parseFeatureInfo: ArcGIS raster", () => {
  for (const [key, raw, value, status] of [
    ["Stretch.Pixel Value", "51", 51, "value"],
    ["Classify.Pixel Value", "8.239285", 8.239285, "value"],
    ["UniqueValue.Pixel Value", "NoData", null, "nodata"],
    ["Raster.PIXEL VALUE", "-9999", null, "nodata"],
    ["pixel value", "255", null, "doubtful"],
  ] as const) {
    test(`${key} ${raw}`, () => expect(raster(fc(geo({ [key]: raw }))).bands).toEqual([{ name: key, value, raw: typeof value === "number" || raw === "-9999" || raw === "255" ? Number(raw) : raw, status }]));
  }
  test("a class name is the label, a band per pixel value key", () => {
    const r = raster(fc(geo({ OBJECTID: "3", "Raster.Klasse": "50-55 dB", "Stretch.Pixel Value": "51", "Classify.Pixel Value": "2" })));
    expect(r.label).toBe("50-55 dB");
    expect(r.bands.map((b) => [b.name, b.value])).toEqual([["Stretch.Pixel Value", 51], ["Classify.Pixel Value", 2]]);
  });
  test("with a geometry it is a vector row", () => {
    expect(reading(fc({ geometry: { type: "Point", coordinates: [1, 2] }, properties: { "Pixel Value": "1" } })).kind).toBe("features");
  });
  test("two different pixels: no answer", () => expect(parseFeatureInfo(fc(geo({ "Pixel Value": "1" }), geo({ "Pixel Value": "2" })), RD).ok).toBe(false));
});

describe("parseFeatureInfo: what is a GeoServer raster", () => {
  test("a feature without an id is a vector row", () => {
    expect(reading(fc({ geometry: null, properties: { objectid: 4711 } })).kind).toBe("features");
  });
  test('"Mean pixel value" is an ordinary field', () => {
    expect(reading(fc(geo({ "Mean pixel value": "3", naam: "a" }))).kind).toBe("features");
  });
  test('an ArcGIS object with nothing but "Null" is not a raster', () => {
    expect(reading(fc({ geometry: null, properties: { "Stretch.Pixel Value": "Null", naam: "Null" } })).kind).toBe("features");
  });
  test("a feature with an id is a vector row", () => {
    expect(reading(fc({ id: "percelen.12", geometry: null, properties: { objectid: 4711 } }))).toMatchObject({ kind: "features", features: [{ objectid: 4711 }] });
  });
  test("every property and every feature must be a number", () => {
    expect(reading(fc(geo({ a: 1, b: "x" }))).kind).toBe("features");
    expect(reading(fc(geo({ n: 1 }), geo({ n: "x" }))).kind).toBe("features");
  });
});

describe("parseFeatureInfo: no data and attributes", () => {
  for (const raw of [2147483647, 4294967295, 1e20, -1e25, -99999.5, -32767]) {
    test(`${raw} is no data`, () => expect(bands(fc(geo({ G: raw })))[0]?.status).toBe("nodata"));
  }
  for (const raw of [99999, 999999, -999999]) {
    test(`${raw} is doubtful`, () => expect(bands(fc(geo({ G: raw })))[0]?.status).toBe("doubtful"));
  }
  test("in attributes the size rule is for numbers and decimal strings only", () => {
    const props = { code: "25E31", id: "1".repeat(32), big: 1e25, text: "-3.4028234663852886e+38", sentinel: "-9999" };
    expect(reading(fc({ geometry: {}, properties: props }))).toMatchObject({ features: [{ code: "25E31", id: "1".repeat(32), big: null, text: null, sentinel: null }], noData: ["big", "sentinel", "text"] });
  });
  test("__proto__ is an ordinary key", () => {
    const r = reading('{"features":[{"geometry":{},"properties":{"__proto__":{"a":1},"b":2}}]}');
    const row = r.kind === "features" ? r.features[0] : undefined;
    expect(Object.keys(row ?? {})).toEqual(["__proto__", "b"]);
    expect(Object.getPrototypeOf(row)).toBe(Object.prototype);
  });
  for (const [body, reason] of [
    ['{"features":[],"error":{"code":400,"message":"Invalid layer"}}', "Invalid layer"],
    ['{"features":[],"error":"boom"}', "boom"],
    ['{"features":[],"exceptions":[{"code":"NoApplicableCode","text":"Java heap space"}]}', "Java heap space"],
    ['{"exceptions":[{"text":"nope"}]}', "nope"],
  ] as const) {
    test(`refused: ${reason}`, () => expect(parseFeatureInfo(body, RD)).toEqual({ ok: false, reason }));
  }
  test("an empty error field is none", () => expect(reading('{"features":[],"error":null,"exceptions":[]}')).toEqual({ kind: "empty" }));
});

describe("parseFeatureInfo: cells", () => {
  const at = (x: number, y: number): WmsRequest => ({ ...RD, at: [x, y] });
  test("a single centre far from the point: no answer", () => expect(parseFeatureInfo(fc(cellF(5.1, 52, "1")), RD).ok).toBe(false));
  test("the point's cell is left out: the neighbours are not its value", () => {
    // 0.5 m cells, both west of the point: the one holding it, east of x=140000, has no data
    const west = fc(cellF(139999.25, 455000.25, "1.3452"), cellF(139999.75, 455000.25, "1.4"));
    // half a cell plus 6 % is 0.265 m, plus 1 mm
    expect(reading(west, at(140000.02, 455000.1))).toEqual({ kind: "empty" });
    expect(reading(west, at(140000.015, 455000.1)).kind).toBe("raster");
  });
  test("one centre is kept", () => expect(raster(fc(cellF(139999.75, 455000.25, "1")), at(140000.002, 455000.1)).bands[0]?.value).toBe(1));
  test("10 x 20 m cells: the spacing on one axis says nothing about the other", () => {
    const row = fc(cellF(140005, 455010, "1"), cellF(140015, 455010, "2"));
    expect(raster(row, at(140010, 455003)).bands[0]?.value).toBe(2);
  });
  test("neighbours counts the cells", () => {
    expect(raster(fc(cellF(139999.75, 455000.25, "1"), cellF(140000.25, 455000.25, "2")), at(140000, 455000.1)).neighbours).toEqual({ cells: 2, min: 1, max: 2 });
    const four = fc(...[[139999.75, 455000.25], [140000.25, 455000.25], [139999.75, 454999.75], [140000.25, 454999.75]].map(([x, y], i) => cellF(x!, y!, String(i))));
    expect(raster(four).neighbours).toEqual({ cells: 4, min: 0, max: 3 });
  });
  test("within 1 mm is a tie (largest x), beyond it the nearest wins", () => {
    const pair = fc(cellF(139999.75, 455000, "west"), cellF(140000.25, 455000, "east")).replaceAll('"west"', '"1"').replaceAll('"east"', '"2"');
    expect(raster(pair, at(139999.9997, 455000)).bands[0]?.value).toBe(2);
    expect(raster(pair, at(139999.999, 455000)).bands[0]?.value).toBe(1);
  });
  test("in 3857 distances are ground metres: the mercator distance times cos(lat)", () => {
    const y = 6378137 * Math.log(Math.tan(Math.PI / 4 + (52 * Math.PI) / 360));
    // 1.4 mm apart in mercator metres is 0.86 mm on the ground: a tie
    const req: WmsRequest = { url: "u", crs: "EPSG:3857", at: [575000 - 0.0007, y], pixelM: 0.001, reachM: 0.003 };
    expect(raster(fc(cellF(574999.6, y, "1"), cellF(575000.4, y, "2")), req).bands[0]?.value).toBe(2);
  });
  test("a turned grid in degrees still picks the cell that holds the point", () => {
    const cos = Math.cos((52 * Math.PI) / 180);
    const deg = (e: number, n: number): [number, number] => [5 + e / (111320 * cos), 52 + n / 111320];
    const turn = (x: number, y: number) => deg(x * Math.cos(0.025) - y * Math.sin(0.025), x * Math.sin(0.025) + y * Math.cos(0.025));
    const cells = [[-0.25, 0.25], [0.25, 0.25], [-0.25, -0.25], [0.25, -0.25]].map(([x, y], i) => cellF(...turn(x!, y!), String(i + 1)));
    const req: WmsRequest = { url: "u", crs: "CRS:84", at: turn(0.002, 0.001), pixelM: 0.001, reachM: 0.003 };
    expect(raster(fc(...cells), req).bands[0]?.value).toBe(2);
  });
});
