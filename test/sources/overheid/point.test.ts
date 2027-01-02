// overheid_query `point`: one value of a WMS map layer at one place. Offline.
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { CacheStore } from "../../../src/core/cache/store.ts";
import { HostResolver } from "../../../src/core/http/public-url.ts";
import { UpstreamSettings } from "../../../src/core/http/settings.ts";
import { runTool, type ToolOutcome } from "../../../src/core/runner.ts";
import type { ToolDef } from "../../../src/core/tool.ts";
import { source } from "../../../src/sources/overheid/index.ts";
import { PDOK_INDEX_URL } from "../../../src/sources/overheid/pdok-index.ts";
import { json, runDriven, runTest, text, world, type Route } from "../../support/effect.ts";
import { nested } from "../../support/nested.ts";
import { INDEX_BODY } from "./pdok-fixture.ts";

type Obj = Record<string, unknown>;

const PUBLIC_IP = "93.184.216.34";
const WMS = "https://maps.example.nl/geo/wms";
const OTHER = "https://other.example.nl/geo/wms";
const RD = "136700,455850";
const fmtUri = (f: string) => `http://publications.europa.eu/resource/authority/file-type/${f}`;

interface LayerDef {
  name: string;
  queryable?: boolean;
  abstract?: string;
  children?: LayerDef[];
  extra?: string;
}

function layerXml(l: LayerDef): string {
  const attr = (l.queryable ?? true) ? ' queryable="1"' : ' queryable="0"';
  const abstract = l.abstract ? `<Abstract>${l.abstract}</Abstract>` : "";
  return `<Layer${attr}><Name>${l.name}</Name><Title>Titel ${l.name}</Title>${abstract}<CRS>EPSG:28992</CRS><CRS>CRS:84</CRS>${l.extra ?? ""}${(l.children ?? []).map(layerXml).join("")}</Layer>`;
}

function caps(layers: LayerDef[]): string {
  return `<WMS_Capabilities version="1.3.0"><Service><Title>Dienst</Title></Service><Capability><Request><GetFeatureInfo><Format>application/json</Format></GetFeatureInfo></Request><Layer><Title>root</Title>${layers.map(layerXml).join("")}</Layer></Capability></WMS_Capabilities>`;
}

const HEAT: LayerDef[] = [{ name: "heat", abstract: "Hitte in graden C." }];
const THREE: LayerDef[] = [{ name: "per_gemeente" }, { name: "per_wijk" }, { name: "per_buurt" }];

const grid = (properties: Obj) => ({ features: [{ type: "Feature", id: "", geometry: null, properties }] });
const cell = (x: number, y: number, value: string) => ({ type: "Feature", geometry: { type: "Point", coordinates: [x, y] }, properties: { value_list: value, class: "klasse A" } });
const object = (properties: Obj) => ({ type: "Feature", id: "x.1", geometry: { type: "Point", coordinates: [1, 2] }, properties });

function res(name: string, format: string, url: string): Obj {
  return { name, format: fmtUri(format), url };
}
function record(resources: Obj[], extra: Obj = {}): Obj {
  return { name: "kaart", title: "Een kaart", notes: "Uitleg van de dataset.", modified: "2020-01-01T00:00:00", resources, ...extra };
}
const HEAT_RECORD = record([res("heat", "WMS_SRVC", `${WMS}?request=GetCapabilities`), res("download GIS bestand", "ZIP", "https://maps.example.nl/heat.zip")]);

interface Fakes {
  record?: Obj;
  /** capabilities by service URL path host */
  caps?: Record<string, string | (() => Response)>;
  info?: unknown;
  geocode?: Obj;
  hits?: Obj[];
  /** The time of the call; the real one when absent. */
  now?: string;
}

function routes(f: Fakes): Route {
  return (u, call) => {
    const host = call.headers.host ?? u.host;
    if (u.href === PDOK_INDEX_URL) return json(INDEX_BODY);
    if (u.pathname.endsWith("/package_show")) return json({ success: true, result: f.record ?? HEAT_RECORD });
    if (u.pathname.endsWith("/package_search")) return json({ success: true, result: { count: (f.hits ?? []).length, results: f.hits ?? [], search_facets: {} } });
    if (u.pathname.includes("/locatieserver/")) return json({ response: { numFound: f.geocode ? 1 : 0, docs: f.geocode ? [f.geocode] : [] } });
    const request = u.searchParams.get("request");
    if (request === "GetCapabilities") {
      const c = f.caps?.[host] ?? caps(HEAT);
      return typeof c === "string" ? text(c, 200, "text/xml") : c();
    }
    if (request === "GetFeatureInfo") return typeof f.info === "function" ? (f.info as () => Response)() : json(f.info ?? grid({ GRAY_INDEX: 2.186876 }));
    return undefined;
  };
}

const tool = source.tools.find((t) => t.name === "overheid_query") as ToolDef;

function outcome(input: Obj, f: Fakes = {}, name: ToolDef = tool): Promise<ToolOutcome> {
  const call = runTool(name, input, { decode: true, deadline: false, format: "json" }).pipe(
    Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), backoffMs: 1 }),
    Effect.provideService(HostResolver, async (host: string) => [{ address: host.startsWith("intern.") ? "10.0.0.5" : PUBLIC_IP, family: 4 }]),
  );
  if (f.now === undefined) return runTest(call, { route: routes(f) });
  // set inside the drive, which starts at the real time
  return runDriven(Effect.andThen(TestClock.setTime(Date.parse(f.now)), call), { route: routes(f) });
}

async function answer(input: Obj, f: Fakes = {}): Promise<Obj> {
  const o = await outcome(input, f);
  if (o.isError) throw new Error(o.text);
  return JSON.parse(o.text) as Obj;
}

async function refusal(input: Obj, f: Fakes = {}): Promise<string> {
  const o = await outcome(input, f);
  expect(o.isError).toBe(true);
  return o.text;
}

const at = (extra: Obj = {}) => ({ dataset: "kaart", point: RD, ...extra });
const lets = (r: Obj) => ((r.let ?? []) as string[]).join("\n");
const mapCalls = () => world().calls.filter((c) => c.url.includes("request=Get"));

describe("refusals before any request", () => {
  const given: [string, unknown][] = [
    ["schema", true],
    ["filter", ["a=1"]],
    ["where", "a=1"],
    ["select", ["a"]],
    ["group", ["a"]],
    ["agg", "count"],
    ["order", "a"],
    ["offset", 5],
    ["count", true],
    ["bbox", [4, 52, 5, 53]],
    ["geo", true],
    ["gebied", "Utrecht"],
    ["type", "wfs"],
  ];
  test.each(given)("%s with point", async (key, value) => {
    const t = await refusal(at({ [key]: value }));
    expect(t).toContain(`\`${key}\``);
    expect(t).toContain("point reads one map value; ask rows without it");
    expect(world().calls).toHaveLength(0);
  });
  test("empty values and limit are no request for rows", async () => {
    const r = await answer(at({ limit: 3, filter: [], schema: false, offset: 0 }));
    expect(r.waarde).toBe(2.186876);
  });
  test.each([[""], ["  "]])("a blank point (%j) is no point: a row query", async (point) => {
    const t = await refusal({ dataset: "kaart", point, filter: ["a=1"] });
    expect(t).toContain("is a map");
    expect(t).not.toContain("point is empty");
    expect(t).not.toContain("does not go with");
  });
  test("a blank point does not skip the check for a covered dataset", async () => {
    const t = await refusal({ dataset: "kaart", point: " " }, { record: record([res("x", "WMS", WMS)], { identifier: "https://opendata.cbs.nl/ODataApi/OData/83765NED" }) });
    expect(t).toContain("covered by skill cbs-data");
  });
});

describe("the output", () => {
  test("one raster value, with the place, the request and the unit note", async () => {
    const r = await answer(at());
    expect(Object.keys(r)).toEqual(["dataset", "titel", "type", "endpoint", "laag", "laagTitel", "punt", "request", "waarde", "veld", "omschrijving", "gewijzigd", "let"]);
    expect(r).toMatchObject({ dataset: "kaart", titel: "Een kaart", type: "wms", endpoint: WMS, laag: "heat", laagTitel: "Titel heat", waarde: 2.186876, veld: "GRAY_INDEX", omschrijving: "Hitte in graden C.", gewijzigd: "2020-01-01" });
    expect(r.punt).toMatchObject({ naam: RD, x: 136700, y: 455850 });
    expect(r.request).toContain("request=GetFeatureInfo");
    expect(lets(r)).toContain("eenheid en jaar staan niet in het antwoord van de kaartdienst");
    expect(lets(r)).not.toContain("omgerekend");
  });
  test("without a layer abstract the record's notes, cut at 500", async () => {
    const r = await answer(at(), { record: record([res("heat", "WMS", WMS)], { notes: "n".repeat(900) }), caps: { "maps.example.nl": caps([{ name: "heat" }]) } });
    expect((r.omschrijving as string).length).toBe(500);
    expect(r.omschrijving as string).toEndWith("…");
  });
  test("no data: null, the raw code and no unit note", async () => {
    const r = await answer(at(), { info: grid({ GRAY_INDEX: -9999 }) });
    expect(r).toMatchObject({ waarde: null, ruweWaarde: -9999 });
    expect(lets(r)).toContain("geen data");
    expect(lets(r)).not.toContain("eenheid");
  });
  test("a doubtful number is not a value", async () => {
    const r = await answer(at(), { info: grid({ GRAY_INDEX: 255 }) });
    expect(r).toMatchObject({ waarde: null, ruweWaarde: 255 });
    expect(lets(r)).toContain("twijfelachtig");
    expect(lets(r)).toContain("eenheid");
  });
  test("more bands are colours, not a measurement", async () => {
    const r = await answer(at(), { info: grid({ RED_BAND: 10, GREEN_BAND: 20 }) });
    expect(r.waarden).toEqual({ RED_BAND: 10, GREEN_BAND: 20 });
    expect(r).not.toHaveProperty("waarde");
    expect(lets(r)).toContain("geen meting");
  });
  test("MapServer cells on an edge: class, cell and the range around it", async () => {
    const info = { features: [cell(136699.75, 455850.25, "2.05"), cell(136700.25, 455850.25, "2.03"), cell(136699.75, 455849.75, "2.04"), cell(136700.25, 455849.75, "2.0371")] };
    const r = await answer(at(), { info });
    expect(r).toMatchObject({ waarde: 2.0371, veld: "value_list", klasse: "klasse A", cel: { x: 136700.25, y: 455849.75 } });
    expect(lets(r)).toContain("4 cellen, van 2.03 tot 2.05");
  });
  test("nothing at the point: waarde null, never 0", async () => {
    const r = await answer(at(), { info: { features: [] } });
    expect(r.waarde).toBeNull();
    expect(lets(r)).toContain("geen data of buiten");
    expect(lets(r)).toContain("Lijnen en punten");
    expect(lets(r)).not.toContain("eenheid");
    expect(lets(r)).not.toContain("adrespunt");
  });
  test("objects: at most 10, uniform, no-data fields named, long text cut", async () => {
    const info = { features: Array.from({ length: 12 }, (_, i) => object(i === 0 ? { naam: "x".repeat(900), pct: -9999 } : { naam: `n${i}` })) };
    const r = await answer(at(), { info });
    expect(r).toMatchObject({ totaal: 12, getoond: 10 });
    const rows = r.objecten as Obj[];
    expect(rows).toHaveLength(10);
    expect(Object.keys(rows[1] as Obj)).toEqual(["naam", "pct"]);
    expect((rows[0] as Obj).naam as string).toHaveLength(501);
    expect((rows[0] as Obj).pct).toBeNull();
    expect(lets(r)).toContain("pct");
    expect(lets(r)).toContain("10 van 12");
    expect(lets(r)).toContain("eenheid");
    expect(r).not.toHaveProperty("waarde");
  });
  test("a very deeply nested map feature is refused", async () => {
    const info = { features: [object({ a: nested("arrays", 100) })] };
    expect(await refusal(at(), { info })).toContain("JSON nested very deeply (over 64 levels)");
  });
  test("a deep value already in the cache: a tool error", async () => {
    const run = runTool(tool, at(), { decode: true, deadline: false, format: "json" });
    const out = await runTest(
      Effect.gen(function* () {
        yield* run;
        const store = yield* CacheStore;
        const rows = (yield* store.query("overheid", "select key from entries where key like 'wmsfi3:%'")) as { key: string }[];
        const row = yield* store.get("overheid", rows[0]!.key);
        const value = { reading: { kind: "features", features: [{ a: nested("arrays", 100) }], total: 1, noData: [] }, cut: false };
        yield* store.put("overheid", { ...row!, body: JSON.stringify(value) });
        return yield* run;
      }).pipe(Effect.provideService(HostResolver, async () => [{ address: PUBLIC_IP, family: 4 }])),
      { route: routes({ info: { features: [object({ a: 1 })] } }) },
    );
    expect(out.text).toContain("the result is very deeply nested (over 64 levels)");
    expect(out.isError).toBe(true);
  });
  test("objects at a coarse scale can lie further off", async () => {
    const layer = { name: "heat", extra: "<MinScaleDenominator>5000</MinScaleDenominator>" };
    const r = await answer(at(), { info: { features: [object({ a: 1 })] }, caps: { "maps.example.nl": caps([layer]) } });
    expect(lets(r)).toContain("objecten tot");
  });
  test("the server's feature limit is said", async () => {
    const r = await answer(at(), { info: { features: Array.from({ length: 50 }, (_, i) => object({ i })) } });
    expect(lets(r)).toContain("er kunnen er meer zijn");
  });
  test("coarse scale, time dimension, kept parameters", async () => {
    const layer = { name: "heat", extra: '<MinScaleDenominator>5000</MinScaleDenominator><Dimension name="time" default="2022">2020,2022</Dimension>' };
    const r = await answer(at(), { caps: { "maps.example.nl": caps([layer]) } });
    expect(lets(r)).toContain("cel tot");
    expect(lets(r)).toContain('dimensie "time"');
    expect(lets(r)).toContain("2022");
    const p = await answer({ dataset: `${WMS}?time=2020&map=a`, point: RD }, { caps: { "maps.example.nl": caps([layer]) } });
    expect(lets(p)).toContain("parameters die het antwoord veranderen: time");
    expect(lets(p)).not.toContain('dimensie "time"');
  });
  test("a geocoded address is the BAG point, and a conversion is said", async () => {
    const geocode = { type: "adres", weergavenaam: "Dam 1, 1012JS Amsterdam", centroide_ll: "POINT(4.8926 52.3731)", centroide_rd: "POINT(121000 487000)" };
    const layer = { name: "heat", extra: "" };
    const r = await answer({ dataset: "kaart", point: "Dam 1, Amsterdam" }, { geocode, caps: { "maps.example.nl": caps([layer]).replace("<CRS>CRS:84</CRS>", "") } });
    expect(r.punt).toMatchObject({ naam: "Dam 1, 1012JS Amsterdam", lat: 52.3731, lon: 4.8926 });
    expect(lets(r)).toContain("BAG-adrespunt");
    expect(lets(r)).toContain("omgerekend naar EPSG:28992");
  });
  test("a place that is no address is refused before the map service", async () => {
    const t = await refusal({ dataset: "kaart", point: "Utrecht" }, { geocode: { type: "gemeente", weergavenaam: "Gemeente Utrecht", centroide_ll: "POINT(5.1 52.09)" } });
    expect(t).toContain('point "Utrecht" is not an address');
    expect(mapCalls()).toHaveLength(0);
  });
});

describe("which WMS service", () => {
  test("a record without WMS names the way to its rows", async () => {
    const t = await refusal(at(), { record: record([res("laag", "WFS_SRVC", "https://maps.example.nl/geo/wfs")]) });
    expect(t).toContain("has no WMS map layer");
    expect(t).toContain("`gebied`, `bbox` or `filter`");
    expect(mapCalls()).toHaveLength(0);
  });
  test("a record with a CSV and no WMS: filter", async () => {
    const t = await refusal(at(), { record: record([res("data", "CSV", "https://maps.example.nl/a.csv")]) });
    expect(t).toContain("`filter`");
    expect(t).not.toContain("gebied");
  });
  test("a WMS on a retired service", async () => {
    const t = await refusal(at(), { record: record([res("x", "WMS", "https://geodata.nationaalgeoregister.nl/x/wms"), res("data", "CSV", "https://maps.example.nl/a.csv")]) });
    expect(t).toContain("no longer exists");
    expect(t).toContain("geodata.nationaalgeoregister.nl");
    expect(t).toContain("`filter`");
  });
  test("only links that are gone", async () => {
    const t = await refusal(at(), { record: record([res("x", "WMS", "https://geodata.nationaalgeoregister.nl/x/wms")]) });
    expect(t).toContain("no longer exists");
    expect(t).toContain("overheid_route");
  });
  test("a dataset another skill covers keeps that refusal", async () => {
    const t = await refusal(at(), { record: record([res("x", "WMS", WMS)], { identifier: "https://opendata.cbs.nl/ODataApi/OData/83765NED" }) });
    expect(t).toContain("covered by skill cbs-data");
    expect(mapCalls()).toHaveLength(0);
  });
  test.each([
    ["https://maps.example.nl/geo/ows?service=WFS"],
    ["https://services.example.nl/arcgis/rest/services/x/MapServer"],
    ["m9d7-ebf2"],
    ["https://maps.example.nl/a.csv"],
  ])("a direct rows address is refused: %s", async (dataset) => {
    const t = await refusal({ dataset, point: RD });
    expect(t).toContain("no WMS address");
    expect(world().calls).toHaveLength(0);
  });
  test.each([[`${WMS}?service=WMS&request=GetCapabilities`], ["https://maps.example.nl/arcgis/services/x/MapServer/WMSServer?request=GetCapabilities"], ["https://maps.example.nl/kaartdienst"]])(
    "a direct map address is read: %s",
    async (dataset) => {
      const r = await answer({ dataset, point: RD });
      expect(r.waarde).toBe(2.186876);
      expect(r).not.toHaveProperty("dataset");
    },
  );
  test("`resource` picks a service; a resource that is no WMS is refused", async () => {
    const two = record([res("heat", "WMS", WMS), res("heat", "WMS", OTHER), res("zip", "ZIP", "https://maps.example.nl/a.zip")]);
    const r = await answer(at({ resource: "2" }), { record: two });
    expect(r.endpoint).toBe(OTHER);
    expect(lets(r)).not.toContain("meer WMS-diensten");
    const t = await refusal(at({ resource: "3" }), { record: two });
    expect(t).toContain("resource 3 of kaart is not a WMS map");
    expect(t).toContain("1=heat");
  });
  test("`resource` picks among resources that share one address", async () => {
    const same = record(THREE.map((l) => res(l.name, "WMS", `${WMS}?request=GetCapabilities`)));
    const r = await answer(at({ resource: "2" }), { record: same, caps: { "maps.example.nl": caps(THREE) } });
    expect(r.laag).toBe("per_wijk");
  });
  test("a chosen resource on a retired service says so, though others are live", async () => {
    const t = await refusal(at({ resource: "1" }), { record: record([res("x", "WMS", "https://geodata.nationaalgeoregister.nl/x/wms"), res("y", "WMS", WMS)]) });
    expect(t).toContain("no longer exists");
    expect(t).toContain("2=y");
  });
  test("services that name the same layer: the first, and the others are named", async () => {
    const r = await answer(at(), { record: record([res("heat_2022", "WMS", WMS), res("Heat_2022", "WMS", OTHER)]) });
    expect(r.endpoint).toBe(WMS);
    expect(lets(r)).toContain("meer WMS-diensten");
    expect(lets(r)).toContain("2=Heat_2022");
  });
  test.each([["WMS"], ["WMS service"], ["kaart.zip"], [""], ["WMS_1.3.0"], ["wms-2"], ["geoserver_wms"], ["INSPIRE_WMS"], ["wms_srvc_1"]])("services that only share the generic name %j are a choice", async (name) => {
    const t = await refusal(at(), { record: record([res(name, "WMS", WMS), res(name, "WMS", OTHER)]) });
    expect(t).toContain("`resource`");
    expect(mapCalls()).toHaveLength(0);
  });
  test.each([["noise_wms_2020", "noise_wms_2022"], ["wms_noise_2020", "wms_noise_2022"], ["INSPIRE.WMS.v1", "INSPIRE.WMS.v2"], ["ahn_wms", "ahn3_wms"], ["wms_2020", "wms_2022"]])("services named %s and %s are a choice", async (a, b) => {
    expect(await refusal(at(), { record: record([res(a, "WMS", WMS), res(b, "WMS", OTHER)]) })).toContain("several WMS maps");
  });
  test("services that name different layers: listed, nothing is read", async () => {
    const t = await refusal(at(), { record: record([res("heat 2020", "WMS", WMS), res("zip", "ZIP", "https://maps.example.nl/a.zip"), res("heat 2022", "WMS", OTHER)]) });
    expect(t).toContain("1=heat 2020 · 3=heat 2022");
    expect(t).toContain("`resource`");
    expect(t).toContain("`layer`");
    expect(mapCalls()).toHaveLength(0);
  });
  const WORKSPACE = "https://maps.example.nl/geoserver/RUIMTE";
  test("/ows and /wms of one workspace are one map, read where the link names the layer", async () => {
    const two = record([res("Cool Spots WMS", "WMS", `${WORKSPACE}/ows?service=WMS`), res("Cool Spots Preview", "WMS", `${WORKSPACE}/wms?layers=heat&request=GetMap`)]);
    const r = await answer(at(), { record: two });
    expect(r).toMatchObject({ endpoint: `${WORKSPACE}/wms`, laag: "heat" });
    expect(lets(r)).not.toContain("meer WMS-diensten");
  });
  test.each([
    ["another workspace", "https://maps.example.nl/geoserver/GROEN/wms"],
    ["another host", "https://other.example.nl/geoserver/RUIMTE/wms"],
    ["another path part", `${WORKSPACE}/wfs2`],
  ])("%s stays a second map", async (_what, second) => {
    const two = record([res("a", "WMS", `${WORKSPACE}/ows`), res("b", "WMS", second)]);
    expect(await refusal(at(), { record: two })).toContain("several WMS maps");
  });
  const named = res("Preview", "WMS", "http://maps.example.nl/geoserver/R/wms?layers=heat");
  const secure = res("R", "WMS", "https://maps.example.nl/geoserver/R/ows");
  const secureSame = res("S", "WMS", "https://maps.example.nl/geoserver/R/wms");
  test.each([
    ["/wms last", [`${WORKSPACE}/ows?layers=heat`, `${WORKSPACE}/wms`]],
    ["/wms first", [`${WORKSPACE}/wms`, `${WORKSPACE}/ows?layers=heat`]],
  ])("the link that names the layer is read at its own /ows address (%s)", async (_order, urls) => {
    const r = await answer(at(), { record: record(urls.map((u) => res("Kaart", "WMS", u))) });
    expect(r).toMatchObject({ endpoint: `${WORKSPACE}/ows`, laag: "heat" });
  });
  test.each([
    ["named first", [named, secure, secureSame]],
    ["named last", [secureSame, secure, named]],
  ])("the https form of the named link's own address is read (%s)", async (_order, resources) => {
    expect((await answer(at(), { record: record(resources) })).endpoint).toBe("https://maps.example.nl/geoserver/R/wms");
  });
  test.each([
    ["named first", [res("Preview", "WMS", `${WORKSPACE}/wms?layers=heat`), res("R", "WMS", `${WORKSPACE}/ows`)]],
    ["named last", [res("R", "WMS", `${WORKSPACE}/ows`), res("Preview", "WMS", `${WORKSPACE}/wms?layers=heat`)]],
  ])("the link that names the layer is read (%s)", async (_order, resources) => {
    expect((await answer(at(), { record: record(resources) })).endpoint).toBe(`${WORKSPACE}/wms`);
  });
  test("the same names, other layers in the address: listed", async () => {
    const two = record([res("map", "WMS", `${WMS}?layers=a`), res("map", "WMS", `${OTHER}?layers=b`)]);
    expect(await refusal(at(), { record: two })).toContain("1=map");
  });
  const PLAIN = WMS.replace("https:", "http:");
  test.each([
    ["http first", [res("old", "WMS", PLAIN), res("new", "WMS", WMS)]],
    ["https first", [res("new", "WMS", WMS), res("old", "WMS", PLAIN)]],
  ])("http and https of one address are one service, read over https (%s)", async (_order, resources) => {
    const layers = { "maps.example.nl": caps([{ name: "old" }, { name: "new" }]) };
    const t = await refusal(at(), { record: record(resources), caps: layers });
    expect(t).toContain("names several layers");
    expect(t).toContain("old (Titel old)");
    expect(t).toContain("`layer`");
    const r = await answer(at({ layer: "new" }), { record: record(resources), caps: layers });
    expect(r).toMatchObject({ endpoint: WMS, laag: "new" });
    expect(lets(r)).not.toContain("meer WMS-diensten");
  });
  test("a chosen http resource is read over https when the record has that address", async () => {
    const r = await answer(at({ resource: "1" }), { record: record([res("heat", "WMS", PLAIN), res("heat", "WMS", WMS)]) });
    expect(r.endpoint).toBe(WMS);
  });
  test("an address the record only has over http stays as given", async () => {
    const r = await answer(at(), { record: record([res("heat", "WMS", PLAIN)]) });
    expect(r.endpoint).toBe(PLAIN);
  });
  const preview = (base: string, layer: string) => res("Preview", "WMS", `${base}?service=WMS&version=1.1.0&request=GetMap&layers=${layer}&maxFeatures=40000`);
  test("a preview with a prefix and maxFeatures is the service of the named link", async () => {
    const two = record([res("heat", "WMS", `${WORKSPACE}/wms?service=WMS&request=GetCapabilities`), preview(`${WORKSPACE}/wms`, "RUIMTE:heat")]);
    const r = await answer(at(), { record: two });
    expect(r).toMatchObject({ endpoint: `${WORKSPACE}/wms`, laag: "heat", waarde: 2.186876 });
    expect(r.request).not.toContain("maxFeatures");
    expect(lets(r)).not.toContain("meer WMS-diensten");
    expect(r).toEqual(await answer(at({ layer: "heat" }), { record: two }));
  });
  test("one local name in two workspaces on one service is a choice", async () => {
    const two = record([preview(WMS, "a:roads"), preview(WMS, "b:roads")]);
    const t = await refusal(at(), { record: two, caps: { "maps.example.nl": caps([{ name: "a:roads" }, { name: "b:roads" }]) } });
    expect(t).toContain("names several layers");
  });
  test.each([
    ["two hosts", WMS, OTHER],
    ["two workspaces", `${WORKSPACE}/wms`, "https://maps.example.nl/geoserver/GROEN/wms"],
  ])("a prefixed and a bare layer name on %s is a choice", async (_what, first, second) => {
    const two = record([preview(first, "RUIMTE:heat"), preview(second, "heat")]);
    expect(await refusal(at(), { record: two })).toContain("several WMS maps");
    expect(mapCalls()).toHaveLength(0);
  });
  test("`layer` points to the service that has it", async () => {
    const f = { record: record([res("heat", "WMS", WMS), res("x", "WMS", OTHER)]), caps: { "other.example.nl": caps([{ name: "noise" }]) } };
    const r = await answer(at({ layer: "noise" }), f);
    expect(r).toMatchObject({ endpoint: OTHER, laag: "noise" });
  });
  test("a broken first service does not hide the layer in the second; else its failure is the answer", async () => {
    const f = { record: record([res("heat", "WMS", WMS), res("x", "WMS", OTHER)]), caps: { "maps.example.nl": () => text("<html></html>", 200, "text/html"), "other.example.nl": caps([{ name: "noise" }]) } };
    expect((await answer(at({ layer: "noise" }), f)).laag).toBe("noise");
    const t = await refusal(at({ layer: "zzz" }), f);
    expect(t).toContain("maps.example.nl");
  });
});

describe("which layer", () => {
  const rec = (...names: string[]) => record(names.map((n) => res(n, "WMS", `${WMS}?request=GetCapabilities`)));
  const three = { "maps.example.nl": caps(THREE) };
  test("`layer`, unknown: near names", async () => {
    const t = await refusal(at({ layer: "per_wjk" }), { record: rec("per_wijk"), caps: three });
    expect(t).toContain('no layer "per_wjk"');
    expect(t).toContain("per_wijk");
  });
  test("the one layer the record names", async () => {
    expect((await answer(at(), { record: rec("per_wijk"), caps: three })).laag).toBe("per_wijk");
  });
  test("the layer in the record's URL", async () => {
    const r = await answer(at(), { record: record([res("Web Map Service", "WMS", `${WMS}?layers=per_buurt&request=GetMap`)]), caps: three });
    expect(r.laag).toBe("per_buurt");
  });
  test("several named layers: they are listed", async () => {
    const t = await refusal(at(), { record: rec("per_gemeente", "per_wijk", "per_buurt"), caps: three });
    expect(t).toContain("per_gemeente (Titel per_gemeente)");
    expect(t).toContain("per_buurt");
    expect(t).toContain("`layer`");
  });
  test("a named group: its one queryable child", async () => {
    const tree = [{ name: "g", children: [{ name: "drawn", queryable: false }, { name: "kid" }] }, { name: "other" }];
    expect((await answer(at(), { record: rec("g"), caps: { "maps.example.nl": caps(tree) } })).laag).toBe("kid");
  });
  test("a named group with several: listed", async () => {
    const tree = [{ name: "g", children: [{ name: "a" }, { name: "b" }] }, { name: "other" }];
    const t = await refusal(at(), { record: rec("g"), caps: { "maps.example.nl": caps(tree) } });
    expect(t).toContain("a (Titel a)");
    expect(t).not.toContain("other");
  });
  test("a named group without a queryable child never becomes another layer", async () => {
    const tree = [{ name: "g", children: [{ name: "drawn", queryable: false }] }, { name: "other" }];
    const t = await refusal(at(), { record: rec("g"), caps: { "maps.example.nl": caps(tree) } });
    expect(t).toContain("has no queryable layer");
  });
  test("no name matches: the only queryable layer", async () => {
    const r = await answer(at(), { record: rec("Een mooie titel") });
    expect(r.laag).toBe("heat");
  });
  test("a layer named in the address that the service lacks is said", async () => {
    const r = await answer({ dataset: `${WMS}?layers=weg&request=GetMap`, point: RD });
    expect(r.laag).toBe("heat");
    expect(lets(r)).toContain('"weg"');
  });
  test("no name matches, several layers: the service's are listed, at most 30", async () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ name: `q${String(i).padStart(2, "0")}` }));
    const t = await refusal(at(), { record: rec("titel"), caps: { "maps.example.nl": caps(many) } });
    expect(t).toContain("q29 (Titel q29)");
    expect(t).not.toContain("q30 ");
    expect(t).toContain("and 10 more");
  });
});

describe("the description belongs to the layer that was read", () => {
  const NAMES = ["heat_2020", "heat_2022", "pm10", "heat_actueel"];
  const map = { "maps.example.nl": caps(NAMES.map((name) => ({ name }))) };
  const rec = (...names: string[]) => record(names.map((n) => res(n, "WMS", WMS)));
  const read = (layer: string, ...names: string[]) => answer(at({ layer }), { record: rec(...names), caps: map });
  test("a layer the record does not name: no title, description or date of the record", async () => {
    const r = await read("pm10", "heat_2022");
    expect(r).not.toHaveProperty("titel");
    expect(r).not.toHaveProperty("omschrijving");
    expect(r).not.toHaveProperty("gewijzigd");
    expect(r.laagTitel).toBe("Titel pm10");
    expect(lets(r)).toContain("het record beschrijft deze laag niet");
    expect(lets(r)).not.toContain("haal ze uit titel/omschrijving");
  });
  test.each([["heat_2020"], ["pm10"]])("%s of several named layers: kept, and said", async (layer) => {
    const r = await read(layer, "heat_2020", "heat_2022", "pm10");
    expect(r.omschrijving).toBe("Uitleg van de dataset.");
    expect(lets(r)).toContain("een andere versie");
  });
  test.each([["heat_2022"], ["heat_actueel"]])("%s, the newest version of the named layers: no note", async (layer) => {
    const r = await read(layer, "heat_2020", layer);
    expect(r.titel).toBe("Een kaart");
    expect(lets(r)).not.toContain("record");
  });
  test("a chosen resource with an older layer of a record with a newer one", async () => {
    const r = await answer(at({ resource: "1" }), { record: rec("heat_2020", "heat_2022"), caps: map });
    expect(r.laag).toBe("heat_2020");
    expect(lets(r)).toContain("een andere versie");
  });
  test("a record that names no layer of the service: the description is of the dataset", async () => {
    const r = await read("pm10", "Een mooie titel");
    expect(r.omschrijving).toBe("Uitleg van de dataset.");
    expect(lets(r)).toContain("van de dataset als geheel");
  });
  const withOwn = { "maps.example.nl": caps([{ name: "a_1" }, { name: "b_1", abstract: "Eigen uitleg." }]) };
  test("its own abstract does not make the record about it", async () => {
    const r = await answer(at({ layer: "b_1" }), { record: rec("a_1"), caps: withOwn });
    expect(r.omschrijving).toBe("Eigen uitleg.");
    expect(r).not.toHaveProperty("titel");
    expect(r).not.toHaveProperty("gewijzigd");
    expect(lets(r)).toContain("het record beschrijft een andere laag");
    expect(lets(r)).not.toContain("onbekend (zie laagTitel)");
    expect(lets(r)).toContain("haal ze uit titel/omschrijving");
  });
  test("its own abstract in a map of several layers, a record without layer names: title and date are the dataset's", async () => {
    const r = await answer(at({ layer: "b_1" }), { record: rec("Een mooie titel"), caps: withOwn });
    expect(r.titel).toBe("Een kaart");
    expect(r.omschrijving).toBe("Eigen uitleg.");
    expect(lets(r)).toContain("titel en datum zijn van de dataset als geheel");
    expect(lets(r)).not.toContain("de omschrijving is van de dataset");
  });
  test("its own abstract in a map of one layer: nothing to add", async () => {
    const r = await answer(at(), { record: rec("Een mooie titel") });
    expect(lets(r)).not.toContain("dataset als geheel");
  });
  test.each([
    ["a newer version that is only drawn", "heat_2022", true],
    ["an older version that is only drawn", "heat_2016", false],
    ["a background that is only drawn", "labels", false],
  ])("beside %s", async (_what, other, said) => {
    const drawn = { "maps.example.nl": caps([{ name: "heat_2020", abstract: "Hitte." }, { name: other, queryable: false }]) };
    const r = await answer(at(), { record: rec("Een mooie titel"), caps: drawn });
    expect(r.laag).toBe("heat_2020");
    expect(lets(r).includes("titel en datum zijn van de dataset als geheel")).toBe(said);
  });
});

describe("the turn of the year, in Amsterdam", () => {
  const DAYS = { "31 December": "2026-12-31T22:30:00Z", "1 January": "2026-12-31T23:30:00Z" };
  const own = (name: string, queryable = true): LayerDef => ({ name, queryable, abstract: "Geluid." });
  const here = (...names: string[]) => names.map((n) => res(n, "WMS", WMS));
  const NONE = "no note";
  const VERSION = "een andere versie";
  const DATASET = "van de dataset als geheel";

  // [case, layer read, layers of the service, resources of the record, note in December, note in January]
  test.each<[string, string, LayerDef[], Obj[], string, string]>([
    ["the map of the old year, alone", "noise_2026", [own("noise_2026")], here("noise_2026"), NONE, NONE],
    ["beside an older one", "noise_2026", [own("noise_2026"), own("noise_2025")], here("noise_2026", "noise_2025"), NONE, NONE],
    ["with an older one on another service", "noise_2026", [own("noise_2026")], [...here("noise_2026"), res("noise_2025", "WMS", OTHER)], NONE, NONE],
    ["with an older one on a service that is gone", "noise_2026", [own("noise_2026")], [...here("noise_2026"), res("x", "WMS", "https://geodata.nationaalgeoregister.nl/x/wms?layers=noise_2025")], NONE, NONE],
    ["of a record that names no layer", "noise_2026", [own("noise_2026"), own("noise_2025", false)], here("Een mooie titel"), NONE, NONE],
    ["an older map beside that of the old year", "noise_2025", [own("noise_2026"), own("noise_2025")], here("noise_2026", "noise_2025"), VERSION, VERSION],
    ["the map of the old year, when that of the new year is there", "noise_2026", [own("noise_2026"), own("noise_2027")], here("noise_2026", "noise_2027"), VERSION, VERSION],
    // what does change: a year to come is a scenario, and that of this year is a version
    ["the map of the new year", "noise_2027", [own("noise_2026"), own("noise_2027")], here("noise_2026", "noise_2027"), VERSION, NONE],
    ["a map of the new year that is only drawn", "noise_2026", [own("noise_2026"), own("noise_2027", false)], here("Een mooie titel"), NONE, DATASET],
  ])("%s", async (_case, layer, layers, resources, december, january) => {
    const noteOn = async (now: string) => {
      const r = await answer(at({ layer, resource: "1" }), { record: record(resources), caps: { "maps.example.nl": caps(layers) }, now });
      expect(r).toMatchObject({ laag: layer, titel: "Een kaart" });
      return [VERSION, DATASET].find((n) => lets(r).includes(n)) ?? NONE;
    };
    expect([await noteOn(DAYS["31 December"]), await noteOn(DAYS["1 January"])]).toEqual([december, january]);
  });
});

describe("names the service lost still say what the record is about", () => {
  const roads = { "maps.example.nl": caps([{ name: "noise_2016", abstract: "Geluid." }, { name: "rail_2016" }]) };
  const byUrl = record([res("map", "WMS", `${WMS}?layers=noise_2016,noise_2022`)]);
  test("a named layer next to a lost one is at most a version", async () => {
    const r = await answer(at({ layer: "noise_2016" }), { record: byUrl, caps: roads });
    expect(r.titel).toBe("Een kaart");
    expect(lets(r)).toContain("een andere versie");
  });
  test.each([
    ["a resource name", record([res("noise_2022", "WMS", WMS)])],
    ["a name in the address", record([res("map", "WMS", `${WMS}?layers=noise_2022`)])],
  ])("the only named layer is gone (%s): another layer is not what the record describes", async (_what, rec) => {
    const r = await answer(at({ layer: "rail_2016" }), { record: rec, caps: roads });
    expect(r).not.toHaveProperty("titel");
    expect(r).not.toHaveProperty("gewijzigd");
    expect(lets(r)).toContain("het record beschrijft deze laag niet");
  });
});

describe("layer names with wms in them", () => {
  const map = { "maps.example.nl": caps([{ name: "noise_2020", abstract: "Geluid." }, { name: "rail_2020" }]) };
  const read = (name: string) => answer(at({ layer: "rail_2020" }), { record: record([res(name, "WMS", WMS)]), caps: map });
  test.each([["noise_wms_2022"], ["wms_noise_2022"], ["noise_2022_wms"], ["noise_wms2022"], ["noise_wms_20220101"]])("%s, gone from the service: the record is about that one", async (name) => {
    const r = await read(name);
    expect(r).not.toHaveProperty("titel");
    expect(r).not.toHaveProperty("gewijzigd");
    expect(lets(r)).toContain("het record beschrijft deze laag niet");
  });
  test.each([["ahn_wms"], ["ahn3_wms"], ["wms_v2"], ["wms_2022"], ["WMS_1.3.0"], ["INSPIRE.WMS.v1"], ["OGC:WMS"], ["utrecht_geo_wms"], ["INSPIRE_WMS_2022"], ["WMS_v2_2022"], ["wms2022"]])("%s names the service: the dataset's title is kept", async (name) => {
    const r = await read(name);
    expect(r.titel).toBe("Een kaart");
    expect(lets(r)).toContain("van de dataset als geheel");
  });
});

describe("layer names the record gives on another service", () => {
  const here = { "maps.example.nl": caps([{ name: "noise_2016", abstract: "Geluid 2016." }, { name: "noise_2022" }, { name: "green", abstract: "Groen." }]) };
  const two = (first: string, second: string) => record([res(first, "WMS", WMS), res(second, "WMS", OTHER)]);
  const read = (layer: string, resource: string, rec: Obj) => answer(at({ layer, resource }), { record: rec, caps: { ...here, "other.example.nl": caps([{ name: layer }]) } });
  test.each([
    ["a newer version there", "noise_2016", "1", two("noise_2016", "noise_2022")],
    ["another layer there, behind the chosen resource", "noise_2016", "2", two("noise_2022", "noise_2016")],
    ["another subject there", "green", "1", two("Groenkaart", "trees_2020")],
    ["a name in the address there", "green", "1", record([res("Groenkaart", "WMS", WMS), res("kaart", "WMS", `${OTHER}?layers=trees_2020`)])],
  ])("%s: the record may be about that one", async (_what, layer, resource, rec) => {
    expect(lets(await read(layer, resource, rec))).toContain("een andere versie");
  });
  test.each([
    ["the same name", "noise_2022", two("noise_2022", "noise_2022")],
    ["the same name with a workspace", "noise_2022", two("noise_2022", "verkeer:noise_2022")],
    ["an older version", "noise_2022", two("noise_2022", "verkeer:noise_2016")],
    ["a title", "noise_2022", two("noise_2022", "Geluid in Nederland")],
  ])("%s there: nothing to add", async (_what, layer, rec) => {
    const r = await read(layer, "1", rec);
    expect(r.titel).toBe("Een kaart");
    expect(lets(r)).not.toContain("record");
  });
  test.each([
    ["a newer version", "noise_2022", true],
    ["a newer version with a workspace", "verkeer:noise_2022", true],
    ["an older version", "noise_2010", false],
    ["another subject", "trees_2022", false],
  ])("%s named only on a service that no longer exists", async (_what, name, said) => {
    const r = await answer(at(), { record: record([res("noise_2016", "WMS", WMS), res("x", "WMS", `https://geodata.nationaalgeoregister.nl/x/wms?layers=${name}`)]), caps: here });
    expect(r.laag).toBe("noise_2016");
    expect(lets(r).includes("een andere versie")).toBe(said);
  });
});

describe("a layer that is gone from the service", () => {
  const map = { "maps.example.nl": caps([{ name: "noise_2020" }, { name: "noise_2024" }, { name: "x" }]) };
  const byUrl = record([res("map", "WMS", `${WMS}?layers=noise_2020,noise_2022`)]);
  test("one of the address's layers is gone: an error that says which, and what to pick", async () => {
    const t = await refusal(at(), { record: byUrl, caps: map });
    expect(t).toContain("noise_2022");
    expect(t).toContain("noise_2024 (Titel noise_2024)");
    expect(t).toContain("`layer`");
    expect((await answer(at({ layer: "noise_2024" }), { record: byUrl, caps: map })).laag).toBe("noise_2024");
  });
  test("a resource name is gone: read the other, and name the missing one", async () => {
    const r = await answer(at(), { record: record([res("noise_2020", "WMS", WMS), res("noise_2022", "WMS", WMS)]), caps: map });
    expect(r.laag).toBe("noise_2020");
    expect(lets(r)).toContain('"noise_2022"');
  });
  test.each([["noise_2022", true], ["WMS", false], ["WMS service", false], ["noise_2022.zip", false], ["Geluid", false]])(
    "the only layer of the service, resource name %j: said %p",
    async (name, said) => {
      const r = await answer(at(), { record: record([res(name, "WMS", WMS)]) });
      expect(r.laag).toBe("heat");
      expect(lets(r).includes(`"${name}"`)).toBe(said);
    },
  );
});

describe("many services", () => {
  const many = record(Array.from({ length: 60 }, (_, i) => res(`kaart_${i}`, "WMS", `https://h${i}.example.nl/wms`)));
  test("at most 5 are read for one layer; the others are offered as resources", async () => {
    const t = await refusal(at({ layer: "nergens" }), { record: many });
    expect(mapCalls()).toHaveLength(5);
    expect(t).toContain("6=kaart_5");
    expect(t).toContain("`resource`");
  });
  test("the service whose record names the layer is among them", async () => {
    const r = await answer(at({ layer: "kaart_59" }), { record: many, caps: { "h59.example.nl": caps([{ name: "kaart_59" }]) } });
    expect(r.endpoint).toBe("https://h59.example.nl/wms");
    expect(mapCalls()).toHaveLength(2);
  });
  test("near names come from every service that was read", async () => {
    const two = record([res("heat", "WMS", WMS), res("noise_2022", "WMS", OTHER)]);
    const t = await refusal(at({ layer: "noise_2023" }), { record: two, caps: { "other.example.nl": caps([{ name: "noise_2022" }]) } });
    expect(t).toContain("Near: noise_2022");
  });
});

describe("what else the answer says", () => {
  test("no JSON from the service: another resource or dataset", async () => {
    const noJson = caps(HEAT).replace("application/json", "text/html");
    const t = await refusal(at(), { record: record([res("heat_1", "WMS", WMS), res("heat_1", "WMS", OTHER)]), caps: { "maps.example.nl": noJson } });
    expect(t).toContain("another resource or dataset");
    expect(t).toContain("2=heat_1");
  });
  test.each([["3511 CE"], ["3511ce"]])("only a postcode (%s): several addresses, and which was read", async (point) => {
    const geocode = { type: "adres", weergavenaam: "Oudegracht 1, 3511CE Utrecht", centroide_ll: "POINT(5.12 52.09)" };
    const r = await answer({ dataset: "kaart", point }, { geocode });
    expect(lets(r)).toContain("meer adressen");
    expect(lets(r)).toContain("Oudegracht 1, 3511CE Utrecht");
  });
  test("an address with a postcode is one address", async () => {
    const geocode = { type: "adres", weergavenaam: "Dam 1, 1012JS Amsterdam", centroide_ll: "POINT(4.8926 52.3731)" };
    const r = await answer({ dataset: "kaart", point: "Dam 1, 1012 JS Amsterdam" }, { geocode });
    expect(lets(r)).not.toContain("meer adressen");
  });
});

describe("errors are results with isError", () => {
  const broken = () => text('<ServiceExceptionReport><ServiceException code="x">Java heap space</ServiceException></ServiceExceptionReport>', 200, "text/xml");
  const rows = (...more: Obj[]) => record([res("heat", "WMS", WMS), ...more]);
  test.each([
    ["a WFS", res("laag", "WFS_SRVC", "https://maps.example.nl/geo/wfs"), "The record also lists rows (wfs): leave out point and use `gebied`, `bbox` or `filter`"],
    ["a WFS at a /wms address", res("laag", "WFS_SRVC", "https://maps.example.nl/geoserver/x/wms?service=WFS"), "The record also lists rows (wfs)"],
    ["a CSV", res("data", "CSV", "https://maps.example.nl/a.csv"), "The record also lists rows (download): leave out point and use `filter`"],
  ])("a map that fails, in a record with %s: the way to its rows", async (_what, other, hint) => {
    const t = await refusal(at(), { record: rows(other), info: broken });
    expect(t).toContain("no value was read");
    expect(t).toContain(hint);
    expect(t).toContain('overheid_query {dataset: "kaart", schema: true}');
  });
  test("a map that fails, in a record with only a zip: no rows promised", async () => {
    expect(await refusal(at(), { info: broken })).not.toContain("rows");
  });
  test("a map that fails at an ArcGIS address, and nothing else: no rows promised", async () => {
    const only = record([res("heat", "WMS", "https://maps.example.nl/arcgis/services/x/MapServer/WMSServer")]);
    expect(await refusal(at(), { record: only, info: broken })).not.toContain("rows");
  });
  test("a map that gives no JSON, in a record with a WFS: the way to its rows", async () => {
    const xml = caps(HEAT).replace("application/json", "text/html");
    const t = await refusal(at(), { record: rows(res("laag", "WFS_SRVC", "https://maps.example.nl/geo/wfs")), caps: { "maps.example.nl": xml } });
    expect(t).toContain("cannot answer about a point in JSON");
    expect(t).toContain("The record also lists rows (wfs)");
  });
  test("an exception report", async () => {
    const t = await refusal(at(), { info: () => text('<ServiceExceptionReport><ServiceException code="x">Java heap space</ServiceException></ServiceExceptionReport>', 200, "text/xml") });
    expect(t).toContain("Java heap space");
    expect(t).toContain("no value was read");
  });
  test("an exception report with an error status", async () => {
    const t = await refusal(at(), { info: () => new Response('<ServiceExceptionReport><ServiceException code="x">Java heap space</ServiceException></ServiceExceptionReport>', { status: 400, statusText: "Bad Request" }) });
    expect(t).toContain("400 Bad Request: x: Java heap space — no value was read");
  });
  test("a private address is never fetched", async () => {
    for (const dataset of ["http://127.0.0.1/geo/wms", "https://intern.example.nl/geo/wms"]) {
      const t = await refusal({ dataset, point: RD });
      expect(t).toContain("overheid upstream error");
      expect(world().calls).toHaveLength(0);
    }
  });
  test("a redirect to a private address is not followed", async () => {
    const t = await refusal(at(), { caps: { "maps.example.nl": () => new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest" } }) } });
    expect(t).toContain("overheid upstream error");
    expect(world().calls.filter((c) => c.url.includes("169.254"))).toHaveLength(0);
  });
});

describe("without point", () => {
  const hint = 'overheid_query {dataset: "kaart", point: "<address or lat,lon>"}';
  test("a WMS record says it is a map", async () => {
    const t = await refusal({ dataset: "kaart" }, { record: record([res("heat", "WMS", WMS)]) });
    expect(t).toContain("is a map");
    expect(t).toContain(hint);
  });
  test("a zip download next to a WMS", async () => {
    for (const extra of [{}, { schema: true }]) {
      const t = await refusal({ dataset: "kaart", ...extra });
      expect(t).toContain("is a map");
      expect(t).toContain(hint);
      expect(world().calls).toHaveLength(1);
    }
  });
  test.each([
    ["atom", res("a", "ATOM", "https://maps.example.nl/atom.xml")],
    ["wcs", res("c", "WCS_SRVC", "https://maps.example.nl/geo/wcs")],
    ["webpagina", res("p", "HTML", "https://maps.example.nl/over.html")],
    ["sparql", res("s", "HTML", "https://maps.example.nl/sparql")],
    ["onbekend", res("o", "UNKNOWN", "https://maps.example.nl/iets")],
  ])("access type %s next to a WMS is a map too", async (_type, other) => {
    const t = await refusal({ dataset: "kaart" }, { record: record([res("heat", "WMS", WMS), other]) });
    expect(t).toContain("is a map (WMS): it has no rows overheid_query can read");
    expect(t).toContain(hint);
  });
  test("such a type without a WMS keeps its own error", async () => {
    const t = await refusal({ dataset: "kaart" }, { record: record([res("a", "ATOM", "https://maps.example.nl/atom.xml")]) });
    expect(t).toContain("access type 'atom'");
  });
  test("a CSV behind a ZIP is read", async () => {
    const csv = record([res("heat", "WMS", WMS), res("zip", "ZIP", "https://maps.example.nl/a.zip"), res("data", "CSV", "https://maps.example.nl/a.csv")]);
    const o = await outcome({ dataset: "kaart" }, { record: csv });
    expect(o.text).not.toContain("is a map");
    expect(world().calls.some((c) => c.url.endsWith("/a.csv"))).toBe(true);
  });
  test("a CSV by its format only does not pass over an earlier file", async () => {
    const two = record([res("heat", "WMS", WMS), res("xml", "XML", "https://maps.example.nl/a.xml"), res("data", "CSV", "https://maps.example.nl/api/endpoint")]);
    await outcome({ dataset: "kaart" }, { record: two });
    expect(world().calls.some((c) => c.url.endsWith("/api/endpoint"))).toBe(false);
  });
  test("a download that may be a CSV is read", async () => {
    const csv = record([res("heat", "WMS", WMS), res("data", "CSV", "https://maps.example.nl/download?id=1")]);
    const o = await outcome({ dataset: "kaart" }, { record: csv });
    expect(o.text).not.toContain("is a map");
  });
  test("the call it suggests keeps the chosen resource", async () => {
    const t = await refusal({ dataset: "kaart", resource: "1" });
    expect(t).toContain('overheid_query {dataset: "kaart", resource: "1", point: "<address or lat,lon>"}');
  });
  test("a chosen resource stays the caller's choice", async () => {
    const t = await refusal({ dataset: "kaart", resource: "2" });
    expect(t).not.toContain("is a map");
  });
});

describe("the route tip", () => {
  const route = source.tools.find((t) => t.name === "overheid_route") as ToolDef;
  const tip = 'Kaartlaag (WMS), alleen voor één plek: overheid_query {dataset: "kaart", point: "<adres of lat,lon>"}';
  async function advice(hits: Obj[], question = "stedelijk hitte eiland"): Promise<string[]> {
    const o = await outcome({ question }, { hits }, route);
    return (JSON.parse(o.text) as Obj).advies as string[];
  }
  test("a map with a zip: the tip, and no rows call that would fail", async () => {
    const tips = await advice([HEAT_RECORD]);
    expect(tips).toContain(tip);
    expect(tips.join("\n")).not.toContain("Bevragen");
    expect(tips.join("\n")).toContain("overheid_dataset");
  });
  const rows = { ...record([res("w", "WFS", "https://maps.example.nl/geo/wfs")]), name: "rows" };
  const table = { ...record([], { identifier: "https://opendata.cbs.nl/ODataApi/OData/83765NED" }), name: "tabel" };
  test("next to a hit with rows: the map tip is the last one", async () => {
    const tips = await advice([rows, HEAT_RECORD]);
    expect(tips.join("\n")).toContain('Bevragen (wfs): overheid_query {dataset: "rows"');
    expect(tips.at(-1)).toBe(tip);
  });
  test("next to a PDOK API", async () => {
    const tips = await advice([HEAT_RECORD], "ligt dit in een Natura 2000 gebied");
    expect(tips.join("\n")).toContain("Landelijke PDOK-API");
    expect(tips).toContain(tip);
  });
  test("next to a sibling table", async () => {
    const tips = await advice([table, HEAT_RECORD]);
    expect(tips.join("\n")).toContain("Catalogus-tabel");
    expect(tips.at(-1)).toBe(tip);
  });
  test("a map that has rows itself gives no tip", async () => {
    const own = record([res("heat", "WMS", WMS), res("w", "WFS", "https://maps.example.nl/geo/wfs")]);
    expect((await advice([own])).join("\n")).not.toContain("Kaartlaag (WMS), alleen");
  });
  test.each([
    ["atom", res("a", "ATOM", "https://maps.example.nl/atom.xml")],
    ["wcs", res("c", "WCS_SRVC", "https://maps.example.nl/geo/wcs")],
  ])("a map next to %s gives the tip", async (_type, other) => {
    expect(await advice([record([res("heat", "WMS", WMS), other])])).toContain(tip);
  });
  test("a CSV behind a ZIP keeps its call, and has no tip", async () => {
    const tips = await advice([record([res("heat", "WMS", WMS), res("zip", "ZIP", "https://maps.example.nl/a.zip"), res("data", "CSV", "https://maps.example.nl/a.csv")])]);
    expect(tips.join("\n")).toContain("Bevragen (download)");
    expect(tips).not.toContain(tip);
  });
  test("a CSV download keeps its call, and has no tip", async () => {
    const tips = await advice([record([res("heat", "WMS", WMS), res("data", "CSV", "https://maps.example.nl/a.csv")])]);
    expect(tips.join("\n")).toContain("Bevragen (download)");
    expect(tips).not.toContain(tip);
  });
  test("no tip for a map on a retired service", async () => {
    const tips = await advice([record([res("x", "WMS", "https://geodata.nationaalgeoregister.nl/x/wms"), res("z", "ZIP", "https://maps.example.nl/a.zip")])]);
    expect(tips.join("\n")).not.toContain("Kaartlaag (WMS), alleen");
  });
});
