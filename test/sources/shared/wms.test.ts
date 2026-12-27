/** A WMS layer at one point (src/sources/shared/wms.ts): checks, requests, cache. Offline. */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { ToolInputError, UpstreamError } from "../../../src/core/errors.ts";
import { wmsService, wmsValue, type WmsCaller } from "../../../src/sources/shared/wms.ts";
import { runTest, text, world, type Route } from "../../support/effect.ts";

const C: WmsCaller = { source: "overheid", spec: (url) => ({ source: "overheid", url, retries: 0 }) };
const URL_ = "https://x.example/wms?request=GetCapabilities";
const P = { x: 140000.25, y: 455000.25, lat: 52.08, lon: 5.17, given: "rd" as const };

function layerXml(name: string, inner = "", attr = ' queryable="1"'): string {
  return `<Layer${attr}><Name>${name}</Name><Title>T ${name}</Title><CRS>EPSG:28992</CRS>${inner}</Layer>`;
}

const FAR = "<EX_GeographicBoundingBox><westBoundLongitude>6</westBoundLongitude><eastBoundLongitude>7</eastBoundLongitude><southBoundLatitude>50</southBoundLatitude><northBoundLatitude>51</northBoundLatitude></EX_GeographicBoundingBox>";

function caps(layers: string, formats = "<Format>application/json</Format>"): string {
  return `<WMS_Capabilities version="1.3.0"><Service><Title>Test</Title></Service><Capability><Request><GetFeatureInfo>${formats}</GetFeatureInfo></Request><Layer><Title>root</Title>${layers}</Layer></Capability></WMS_Capabilities>`;
}

const CAPS = caps([layerXml("dtm"), layerXml("group", layerXml("kid")), layerXml("picture", "", ""), layerXml("far", FAR), '<Layer queryable="1"><Name>nocrs</Name></Layer>'].join(""));

function route(info: string | (() => Response), capabilities = CAPS): Route {
  return (u) => {
    if (u.searchParams.get("request") === "GetCapabilities") return text(capabilities, 200, "text/xml");
    return typeof info === "string" ? text(info, 200, "application/json") : info();
  };
}

const VALUE = JSON.stringify({ features: [{ id: "", geometry: null, properties: { GRAY_INDEX: 2.5 } }] });

function fail(effect: ReturnType<typeof wmsValue>, r: Route): Promise<ToolInputError | UpstreamError> {
  return runTest(Effect.flip(effect), { route: r }) as Promise<ToolInputError | UpstreamError>;
}

describe("wmsService", () => {
  test("one GET of the capabilities, reduced and cached", async () => {
    const [a, b] = await runTest(Effect.all([wmsService(C, URL_), wmsService(C, "https://x.example/wms")], { concurrency: 1 }), { route: route(VALUE) });
    expect(a).toEqual(b);
    expect(a.layers.map((l) => l.name)).toEqual(["dtm", "group", "kid", "picture", "far", "nocrs"]);
    expect(world().calls.map((c) => [c.method, c.url])).toEqual([["GET", "https://x.example/wms?service=WMS&version=1.3.0&request=GetCapabilities"]]);
  });
  for (const [name, body, message] of [
    ["an HTML login page", "<!DOCTYPE html><html><body>Log in</body></html>", "no WMS capabilities"],
    ["an exception report", "<ServiceExceptionReport><ServiceException>down</ServiceException></ServiceExceptionReport>", "down"],
    ["a service without named layers", caps("<Layer><Title>t</Title></Layer>"), "no named layer"],
  ] as const) {
    test(`${name} is refused and not stored`, async () => {
      const errors = await runTest(Effect.all([Effect.flip(wmsService(C, URL_)), Effect.flip(wmsService(C, URL_))], { concurrency: 1 }), { route: () => text(body, 200, "text/xml") });
      expect(errors[0]).toBeInstanceOf(UpstreamError);
      expect((errors[0] as UpstreamError).reason).toBe("refused");
      expect(errors[0].message).toContain("x.example");
      expect(errors[0].message).toContain(message);
      expect(world().calls).toHaveLength(2);
    });
  }
  test("a report with an error status: the server's text after the status", async () => {
    const report = '<ServiceExceptionReport><ServiceException code="LayerNotDefined">down</ServiceException></ServiceExceptionReport>';
    const e = (await runTest(Effect.flip(wmsService(C, URL_)), { route: () => new Response(report, { status: 404, statusText: "Not Found" }) })) as UpstreamError;
    expect(e).toMatchObject({ status: 404, reason: "status", message: "404 Not Found: LayerNotDefined: down" });
  });
  test("over 4 MB after reducing is refused and not stored", async () => {
    const big = caps(Array.from({ length: 4000 }, (_, i) => `<Layer><Name>${"n".repeat(290)}${i}</Name><Title>${"t".repeat(300)}</Title><Abstract>${"a".repeat(600)}</Abstract></Layer>`).join(""));
    const errors = await runTest(Effect.all([Effect.flip(wmsService(C, URL_)), Effect.flip(wmsService(C, URL_))], { concurrency: 1 }), { route: route(VALUE, big) });
    expect(errors[0].message).toContain("over 4 MB");
    expect(errors[1].message).toContain("over 4 MB");
    expect(world().calls).toHaveLength(2);
  });
  test("over 8 MB is refused with a clear message", async () => {
    const e = await runTest(Effect.flip(wmsService(C, URL_)), { route: () => text("x".repeat(8 * 1024 * 1024 + 1)) });
    expect(e.message).toContain("x.example");
    expect(e.message).toContain("8 MB");
  });
});

describe("wmsValue", () => {
  test("the value, the service, the request and the pixel size; cached", async () => {
    const [a, b] = await runTest(Effect.all([wmsValue(C, URL_, "DTM", P), wmsValue(C, URL_, "dtm", P)], { concurrency: 1 }), { route: route(VALUE) });
    expect(a).toEqual(b);
    expect(a.layer.name).toBe("dtm");
    expect(a.service).toEqual({ title: "Test", version: "1.3.0" });
    expect(a.reading).toEqual({ kind: "raster", bands: [{ name: "GRAY_INDEX", value: 2.5, raw: 2.5, status: "value" }] });
    expect([a.pixelM, a.reachM, a.crs, a.converted, a.params]).toEqual([0.001, 0.003, "EPSG:28992", false, []]);
    expect(a.cut).toBe(false);
    expect(world().calls).toHaveLength(2);
    expect(a.request).toBe(world().calls[1]?.url as string);
    expect(world().calls.every((c) => c.method === "GET")).toBe(true);
  });
  for (const [layer, message, hint] of [
    ["dtn", 'no layer "dtn"', "dtm"],
    ["zzzzzzzz", 'no layer "zzzzzzzz"', "dtm, group, kid"],
    ["group", "group", "kid"],
    ["picture", "not queryable", undefined],
    ["far", "outside", "6, 50, 7, 51"],
    ["nocrs", "coordinate system", undefined],
  ] as const) {
    test(`${layer}: input error`, async () => {
      const e = await fail(wmsValue(C, URL_, layer, P), route(VALUE));
      expect(e).toBeInstanceOf(ToolInputError);
      expect(e.message).toContain(message);
      if (hint) expect((e as ToolInputError).hint).toContain(hint);
      expect(world().calls).toHaveLength(1);
    });
  }
  for (const [given, crs, converted] of [["wgs84", "CRS:84", false], ["rd", "EPSG:28992", false]] as const) {
    test(`a ${given} point is asked in ${crs}`, async () => {
      const both = caps(layerXml("dtm", "<CRS>CRS:84</CRS>"));
      const r = await runTest(wmsValue(C, URL_, "dtm", { ...P, given }), { route: route(VALUE, both) });
      expect([r.crs, r.converted]).toEqual([crs, converted]);
      expect(r.reachM > 3 * r.pixelM).toBe(crs === "CRS:84");
    });
  }
  for (const order of [["west", "east"], ["east", "west"]] as const) {
    test(`two points that share a request each get their own reading, ${order[0]} first`, async () => {
      // 0.5 m cells with their edge on EDGE; the cell east of it has no data, so the server leaves it out
      const EDGE = 5.1214;
      const lonM = 111_320 * Math.cos((52.0907 * Math.PI) / 180);
      const at = (east: number) => EDGE + east / lonM;
      const cell = (east: number, value: string) => ({ type: "Feature", geometry: { type: "Point", coordinates: [at(east), 52.0907] }, properties: { value_list: value } });
      const body = JSON.stringify({ features: [cell(-0.25, "1"), cell(-0.75, "2")] });
      const capabilities = caps(layerXml("dtm", "<CRS>CRS:84</CRS><MinScaleDenominator>1000</MinScaleDenominator>"));
      const ask = (side: "west" | "east") => wmsValue(C, URL_, "dtm", { ...P, lat: 52.0907, lon: at(side === "west" ? -0.02 : 0.02), given: "wgs84" });
      const got = await runTest(Effect.all(order.map(ask), { concurrency: 1 }), { route: route(body, capabilities) });
      expect(got[0]?.request).toBe(got[1]?.request as string);
      const readings = Object.fromEntries(order.map((side, k) => [side, got[k]?.reading]));
      expect(readings.west).toMatchObject({ kind: "raster", bands: [{ value: 1 }] });
      expect(readings.east).toEqual({ kind: "empty" });
    });
  }
  test("a point our formula has to convert says so; kept parameters that change the answer are named", async () => {
    const r = await runTest(wmsValue(C, "https://x.example/wms?map=a&time=2020", "dtm", { ...P, given: "wgs84" }), { route: route(VALUE) });
    expect([r.crs, r.converted, r.params]).toEqual(["EPSG:28992", true, ["time"]]);
    expect(r.request).toContain("map=a&time=2020&");
  });
  test("long names do not make a long message", async () => {
    const long = caps(Array.from({ length: 40 }, (_, i) => layerXml(`${"n".repeat(290)}${i}`)).join(""));
    const e = await fail(wmsValue(C, URL_, "nothing".repeat(200), P), route(VALUE, long));
    expect(e.message.length).toBeLessThan(500);
    expect((e as ToolInputError).hint?.length).toBeLessThan(2000);
  });
  test("a long layer list in the hint stops at 30", async () => {
    const many = caps(Array.from({ length: 40 }, (_, i) => layerXml(`q${String(i).padStart(2, "0")}`)).join(""));
    const e = await fail(wmsValue(C, URL_, "nothing", P), route(VALUE, many));
    expect((e as ToolInputError).hint).toContain("q29");
    expect((e as ToolInputError).hint).not.toContain("q30");
  });
  test("no JSON: the formats offered are named", async () => {
    const e = await fail(wmsValue(C, URL_, "dtm", P), route(VALUE, caps(layerXml("dtm"), "<Format>text/html</Format><Format>text/plain</Format>")));
    expect(e).toBeInstanceOf(ToolInputError);
    expect((e as ToolInputError).hint).toContain("text/html, text/plain");
  });
  for (const [name, info, message] of [
    ["an exception with 200", '<ServiceExceptionReport><ServiceException code="x">Java heap space</ServiceException></ServiceExceptionReport>', "Java heap space"],
    ["a login page", "<html></html>", "HTML page"],
    ["a cut raster", JSON.stringify({ features: Array.from({ length: 50 }, () => ({ id: "", geometry: null, properties: { GRAY_INDEX: 1 } })) }), "more raster cells"],
    ["a cut answer of cells without the point's own", JSON.stringify({ features: Array.from({ length: 50 }, (_, i) => ({ geometry: { type: "Point", coordinates: [140010 + i, 455000] }, properties: { value_list: "1" } })) }), "more raster cells"],
  ] as const) {
    test(`${name}: refused, not stored`, async () => {
      const errors = await runTest(Effect.all([Effect.flip(wmsValue(C, URL_, "dtm", P)), Effect.flip(wmsValue(C, URL_, "dtm", P))], { concurrency: 1 }), { route: route(info) });
      expect(errors[0]).toBeInstanceOf(UpstreamError);
      expect((errors[0] as UpstreamError).reason).toBe("refused");
      expect(errors[0].message).toContain("x.example");
      expect(errors[0].message).toContain(message);
      expect(world().calls).toHaveLength(3);
    });
  }
  test("cut features are answered and said so", async () => {
    const many = JSON.stringify({ features: Array.from({ length: 50 }, () => ({ geometry: { type: "Polygon", coordinates: [] }, properties: { a: "b" } })) });
    const r = await runTest(wmsValue(C, URL_, "dtm", P), { route: route(many) });
    expect(r.cut).toBe(true);
    expect(r.reading.kind).toBe("features");
  });
  test("over 8 MB is a clear message", async () => {
    const e = await fail(wmsValue(C, URL_, "dtm", P), route(" ".repeat(8 * 1024 * 1024 + 1)));
    expect(e.message).toContain("8 MB");
  });
});
