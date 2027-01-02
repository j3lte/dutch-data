/**
 * overheid_query on a catalog dataset: the WFS layer the record names (resource name or typeName in its URL) is used
 * without `layer`. Offline: a fake CKAN record and fake WFS services.
 */
import { describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { UpstreamSettings } from "../../../src/core/http/settings.ts";
import { ToolInputError } from "../../../src/core/errors.ts";
import type { ToolDef, ToolServices } from "../../../src/core/tool.ts";
import { wfsNames, type CkanResource } from "../../../src/sources/overheid/access.ts";
import { source } from "../../../src/sources/overheid/index.ts";
import { matchLayers } from "../../../src/sources/overheid/wfs.ts";
import { json, runDriven, text, world, type Route } from "../../support/effect.ts";

type Obj = Record<string, unknown>;
const PUBLIC = "https://93.184.216.34";
const WFS = `${PUBLIC}/geo/wfs`;
const OTHER = `${PUBLIC}/other/wfs`;
const AREA = "MULTIPOLYGON(((5.0 52.0,5.2 52.0,5.2 52.2,5.0 52.2,5.0 52.0)))";

const tool = source.tools.find((t) => t.name === "overheid_query") as ToolDef;
const fastRetry = Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), backoffMs: 1 });

function callE(input: Obj): Effect.Effect<Obj, unknown, ToolServices> {
  const decoded = Schema.decodeUnknownEffect(tool.parameters)(input) as Effect.Effect<ToolDef["parameters"]["Type"], Schema.SchemaError>;
  return Effect.flatMap(decoded, (i) => tool.handler(i) as Effect.Effect<Obj, unknown, ToolServices>).pipe(fastRetry);
}
function call(input: Obj, route: Route): Promise<Obj> {
  return runDriven(callE(input), { route });
}
function fails(input: Obj, route: Route): Promise<ToolInputError> {
  return runDriven(Effect.orDie(Effect.flip(callE(input))), { route }) as Promise<ToolInputError>;
}

function res(name: string, url = `${WFS}?request=GetCapabilities`, format = "WFS"): CkanResource {
  return { name, url, format };
}

/** A capabilities document; deegree puts namespace attributes on Name. */
function caps(types: readonly string[], attrs = ""): Response {
  const list = types.map((t) => `<FeatureType><Name${attrs}>${t}</Name><Title>x</Title></FeatureType>`).join("");
  return text(`<WFS_Capabilities><FeatureTypeList>${list}</FeatureTypeList></WFS_Capabilities>`, 200, "application/xml");
}

/** The record and the services by path; every GetFeature answers one point feature inside AREA. */
function route(resources: CkanResource[], services: Record<string, string[]>): Route {
  return (u) => {
    if (u.pathname.endsWith("/package_show")) return json({ success: true, result: { name: "d", title: "D", resources } });
    if (u.host === "api.pdok.nl") return json({ response: { numFound: 1, docs: [{ type: "gemeente", weergavenaam: "Gemeente Test", geometrie_ll: AREA }] } });
    if (u.searchParams.get("request") === "GetCapabilities") {
      const types = services[u.pathname];
      return types ? caps(types) : undefined;
    }
    if (u.searchParams.get("resultType") === "hits") return text('<FeatureCollection numberMatched="7"/>', 200, "application/xml");
    return json({ features: [{ id: "f.1", properties: { naam: "a" }, geometry: { type: "Point", coordinates: [5.1, 52.1] } }], numberMatched: 1 });
  };
}

/** The typeNames of every GetFeature request. */
function sent(): string[] {
  return world()
    .calls.map((c) => new URL(c.url).searchParams)
    .filter((p) => p.get("request") === "GetFeature")
    .map((p) => p.get("typeNames") ?? "");
}

const TWO = { "/geo/wfs": ["ns:een", "ns:twee"] };
const rows = { dataset: "d" };

describe("wfsNames", () => {
  const names = (rs: CkanResource[], endpoint = WFS) => wfsNames({ name: "d", resources: rs }, endpoint);

  test.each<[string, CkanResource[], string[]]>([
    ["the resource name", [res("alo:laag")], ["alo:laag"]],
    ["typeName wins over a title", [res("Voorscholen CSV", `${WFS}?request=GetFeature&typeName=Utrecht:VOORSCHOLEN`)], ["Utrecht:VOORSCHOLEN"]],
    ["typeNames, comma split, any case", [res("t", `${WFS}?TYPENAMES=a,%20b&x=1`)], ["a", "b"]],
    ["a space in the name, + and %20", [res("t", `${WFS}?typeName=ngr_c:Knelpunt+Hydrologie%20lijnen`)], ["ngr_c:Knelpunt Hydrologie lijnen"]],
    ["a malformed escape stays", [res("t", `${WFS}?typeName=a%zz#frag`)], ["a%zz"]],
    ["unique, in record order, trimmed", [res(" b "), res("a"), res("b")], ["b", "a"]],
    ["an empty typeName falls back to the name", [res("a", `${WFS}?typeName=`)], ["a"]],
    ["a non-WFS resource does not name a layer", [res("x", `${PUBLIC}/geo/wms`, "WMS")], []],
  ])("%s", (_name, rs, expected) => {
    expect(names(rs)).toMatchObject({ namen: expected, elders: [] });
  });

  test("which names come from a typeName", () => {
    expect(names([res("Mooie titel"), res("t", `${WFS}?typeName=ns:Oude%20laag`)])).toEqual({ namen: ["Mooie titel", "ns:Oude laag"], uitUrl: ["ns:Oude laag"], elders: [] });
  });

  test.each([
    ["scheme, host case, slash and query", "https://Geo.Example.nl/a/wfs/", "http://geo.example.nl/a/wfs?x=1"],
    ["ows and wfs of one GeoServer", "https://h.nl/geoserver/ws/ows", "https://h.nl/geoserver/ws/wfs"],
    ["wms of one GeoServer", "https://h.nl/geoserver/wms", "https://h.nl/geoserver/wfs"],
  ])("same service: %s", (_name, a, b) => {
    expect(names([res("l", a)], b)).toMatchObject({ namen: ["l"], elders: [] });
  });

  test.each([
    ["another workspace", "https://h.nl/geoserver/a/wfs", "https://h.nl/geoserver/b/wfs"],
    ["ows and wfs outside GeoServer", "https://h.nl/a/ows", "https://h.nl/a/wfs"],
    ["path case", "https://h.nl/A/wfs", "https://h.nl/a/wfs"],
  ])("other service: %s", (_name, a, b) => {
    expect(names([res("l", a)], b)).toMatchObject({ namen: [], elders: ["1=l"] });
  });
});

describe("matchLayers", () => {
  test.each<[string, string[], string[], string[], string[]]>([
    ["full name", ["ns:a"], ["ns:a", "ns:b"], ["ns:a"], []],
    ["bare name behind a prefix", ["a"], ["ns:a", "ns:b"], ["ns:a"], []],
    ["prefixed name, bare type", ["ns:a"], ["a", "b"], ["a"], []],
    ["the exact name before the prefixed one", ["a"], ["ns:a", "a"], ["a"], []],
    ["a bare name in two workspaces", ["a"], ["x:a", "y:a"], ["x:a", "y:a"], []],
    ["two different prefixes", ["x:a"], ["y:a"], [], ["x:a"]],
    ["case differs", ["A"], ["ns:a"], [], ["A"]],
    ["a title is not reported", ["Voorscholen WFS"], ["ns:a"], [], []],
    ["several, one missing, once each", ["a", "ns:a", "c"], ["ns:a"], ["ns:a"], ["c"]],
  ])("%s", (_name, namen, types, lagen, onbekend) => {
    expect(matchLayers(namen, types)).toEqual({ lagen, onbekend });
  });

  test("a name with a space from a typeName is a layer name, so it is reported", () => {
    expect(matchLayers(["Een titel", "ns:Oude laag"], ["ns:a"], ["ns:Oude laag"])).toEqual({ lagen: [], onbekend: ["ns:Oude laag"] });
  });
});

describe("overheid_query: the record's layer", () => {
  test.each(["een", "ns:een"])("one layer, named %s", async (name) => {
    const r = await call(rows, route([res(name)], TWO));
    expect(r.laag).toBe("ns:een");
    expect(r.let).toBeUndefined();
    expect(sent()).toEqual(["ns:een"]);
  });

  test("the typeName of the URL wins over a title", async () => {
    const r = await call(rows, route([res("Twee CSV", `${WFS}?request=GetFeature&typeName=ns:twee&outputFormat=CSV`)], TWO));
    expect(r.laag).toBe("ns:twee");
  });

  test("/ows and /wfs of one GeoServer are one service", async () => {
    const gs = `${PUBLIC}/geoserver/u`;
    const rs = [res("WFS titel", `${gs}/ows`), res("ns:twee", `${gs}/wfs`)];
    const r = await call(rows, route(rs, { "/geoserver/u/ows": ["ns:een", "ns:twee"] }));
    expect(r.laag).toBe("ns:twee");
    expect(r.let).toBeUndefined();
  });

  const elsewhere = [res("een"), res("twee", OTHER)];
  const both = { "/geo/wfs": ["ns:een", "ns:twee"], "/other/wfs": ["ns:een", "ns:twee"] };

  test("the layer of the queried service, with a note about the other one", async () => {
    const r = await call(rows, route(elsewhere, both));
    expect(r.laag).toBe("ns:een");
    expect(r.let).toEqual(["de dataset heeft ook WFS-lagen op een andere service: kies die met `resource` (2=twee)"]);
  });

  test.each(["2", "twee"])("`resource` %s picks the second service", async (resource) => {
    const r = await call({ ...rows, resource }, route(elsewhere, both));
    expect(r).toMatchObject({ endpoint: `${OTHER}`, laag: "ns:twee" });
    expect(r.let).toBeUndefined();
  });

  test("the same name on two services: the note gives the number, which picks the other one", async () => {
    const rs = [res("een"), res("een", `${PUBLIC}/geo/wms`, "WMS"), res("een", OTHER)];
    const r = await call(rows, route(rs, both));
    expect(r.let).toEqual(["de dataset heeft ook WFS-lagen op een andere service: kies die met `resource` (3=een)"]);
    expect(await call({ ...rows, resource: "3" }, route(rs, both))).toMatchObject({ endpoint: OTHER, laag: "ns:een" });
  });

  test("`resource` picks a layer of the same service", async () => {
    const r = await call({ ...rows, resource: "twee" }, route([res("een"), res("twee")], TWO));
    expect(r.laag).toBe("ns:twee");
  });

  test("several layers: only those are listed", async () => {
    const e = await fails(rows, route([res("een"), res("twee")], { "/geo/wfs": ["ns:een", "ns:twee", "ns:drie"] }));
    expect(e).toBeInstanceOf(ToolInputError);
    expect(e.message).toBe("the dataset record names several layers: choose one with `layer`");
    expect(e.hint).toBe("Layers: ns:een, ns:twee");
  });

  test("an ambiguous bare name is a choice", async () => {
    const e = await fails(rows, route([res("a")], { "/geo/wfs": ["x:a", "y:a", "y:b"] }));
    expect(e.hint).toBe("Layers: x:a, y:a");
  });

  test("a name not in the service: the closest first", async () => {
    const e = await fails(rows, route([res("ns:twe")], TWO));
    expect(e.message).toBe("choose a feature type with `layer`");
    expect(e.hint).toBe("Closest: ns:twee. Feature types: ns:een, ns:twee");
  });

  test("an explicit layer that is wrong: the closest to it", async () => {
    const e = await fails({ ...rows, layer: "eem" }, route([res("twee")], TWO));
    expect(e.hint).toBe("Closest: ns:een. Feature types: ns:een, ns:twee");
  });

  test.each([
    ["a prefix that differs", "other:een"],
    ["a case that differs", "Een"],
  ])("%s does not match", async (_name, name) => {
    const e = await fails(rows, route([res(name)], TWO));
    expect(e.message).toBe("choose a feature type with `layer`");
  });

  test("one match and one missing name: a note", async () => {
    const r = await call(rows, route([res("een"), res("weg")], TWO));
    expect(r.laag).toBe("ns:een");
    expect(r.let).toEqual(["de dataset noemt laag weg, die niet in deze service staat"]);
  });

  test("notes cap the names they list", async () => {
    const r = await call(rows, route([res("een"), ...["a", "b", "c", "d", "e", "f", "g"].map((n) => res(n))], TWO));
    expect(r.let).toEqual(["de dataset noemt lagen a, b, c, d, e, …, die niet in deze service staan"]);
  });

  test("an explicit layer wins, an exact bare name before a prefixed one", async () => {
    const rs = [res("een"), res("elders", OTHER)];
    const r = await call({ ...rows, layer: "twee" }, route(rs, { "/geo/wfs": ["ns:twee", "twee", "ns:een"] }));
    expect(r.laag).toBe("twee");
    expect(r.let).toBeUndefined();
  });

  test("a typeName with a space that the service does not have: a note", async () => {
    const r = await call(rows, route([res("t", `${WFS}?typeName=ns:Oude+laag`)], { "/geo/wfs": ["ns:een"] }));
    expect(r.laag).toBe("ns:een");
    expect(r.let).toEqual(["de dataset noemt laag ns:Oude laag, die niet in deze service staat"]);
  });

  test("the errors name the resources on other services by number", async () => {
    const others = [res("vier", OTHER), res("vijf", OTHER)];
    const several = await fails(rows, route([res("een"), res("twee"), ...others], TWO));
    expect(several.hint).toBe("Layers: ns:een, ns:twee. Other services: pass the number as `resource`: 3=vier, 4=vijf");
    const none = await fails(rows, route([res("Mooie titel"), ...others], TWO));
    expect(none.hint).toBe("Feature types: ns:een, ns:twee. Other services: pass the number as `resource`: 2=vier, 3=vijf");
  });

  describe("an explicit layer", () => {
    const direct = { dataset: WFS, type: "wfs" };
    test.each<[string, string, string[], string]>([
      ["the full name", "b:x", ["a:x", "b:x"], "b:x"],
      ["an exact bare name before prefixed ones", "x", ["a:x", "b:x", "x"], "x"],
      ["a bare name in one workspace", "x", ["a:x", "b:y"], "a:x"],
      ["the same case before another case", "Weg", ["a:weg", "b:Weg", "c:WEG"], "b:Weg"],
      ["another case, once", "WEG", ["a:weg", "b:pad"], "a:weg"],
      ["a type listed twice is one", "x", ["a:x", "a:x"], "a:x"],
    ])("%s", async (_name, layer, types, laag) => {
      const r = await call({ ...direct, layer }, route([], { "/geo/wfs": types }));
      expect(r.laag).toBe(laag);
    });

    test.each<[string, string, string[], string]>([
      ["in two workspaces", "x", ["a:x", "b:x", "a:y"], "Layers: a:x, b:x"],
      ["in another case, twice", "WEG", ["a:weg", "b:Weg", "a:y"], "Layers: a:weg, b:Weg"],
    ])("a bare name %s is a choice", async (_name, layer, types, hint) => {
      const e = await fails({ ...direct, layer }, route([], { "/geo/wfs": types }));
      expect(e.message).toBe(`\`layer\` '${layer}' matches several feature types: pass the full name`);
      expect(e.hint).toBe(hint);
      expect(sent()).toEqual([]);
    });

    test.each(["b:x", "A:x"])("the prefix of %s is not ignored", async (layer) => {
      const e = await fails({ ...direct, layer }, route([], { "/geo/wfs": ["a:x"] }));
      expect(e.message).toBe("choose a feature type with `layer`");
      expect(e.hint).toBe("Closest: a:x. Feature types: a:x");
    });
  });

  test("a direct URL is unchanged: no record, so the choice is the caller's", async () => {
    const e = await fails({ dataset: WFS, type: "wfs" }, route([], TWO));
    expect(e.hint).toBe("Feature types: ns:een, ns:twee");
  });

  test("a service with one type is used, though the record names another", async () => {
    const r = await call(rows, route([res("oud"), res("elders", OTHER)], { "/geo/wfs": ["ns:een"] }));
    expect(r.laag).toBe("ns:een");
    // the layer did not come from the record: no note about the other service
    expect(r.let).toEqual(["de dataset noemt laag oud, die niet in deze service staat"]);
  });

  test("a single-type service with a title is unchanged", async () => {
    const r = await call(rows, route([res("Mooie titel")], { "/geo/wfs": ["ns:een"] }));
    expect(r.laag).toBe("ns:een");
    expect(r.let).toBeUndefined();
  });

  const noted = [res("twee"), res("weg")];
  const note = "de dataset noemt laag weg, die niet in deze service staat";

  test.each<[string, Obj]>([
    ["rows", {}],
    ["schema", { schema: true }],
    ["count", { count: true }],
    ["group", { group: ["naam"] }],
    ["geo", { geo: true }],
    ["gebied", { gebied: "Test" }],
    ["gebied count", { gebied: "Test", count: true }],
  ])("%s sends the layer and keeps the note", async (name, input) => {
    const r = await call({ ...rows, ...input }, route(noted, TWO));
    expect(r.let).toEqual(expect.arrayContaining([note]));
    expect(sent().length).toBeGreaterThan(0);
    expect(new Set(sent())).toEqual(new Set(["ns:twee"]));
    expect(name === "schema" ? r.featuretype : r.laag).toBe("ns:twee");
  });

  test("schema without anything to say has no `let`", async () => {
    const r = await call({ ...rows, schema: true }, route([res("een")], TWO));
    expect(r.featuretype).toBe("ns:een");
    expect("let" in r).toBe(false);
  });
});

describe("WFS capabilities", () => {
  test("Name with attributes (deegree)", async () => {
    const inner = route([res("gpkg:b")], {});
    const r = await call(rows, (u, c) =>
      u.searchParams.get("request") === "GetCapabilities" ? caps(["gpkg:a", "gpkg:b"], ' xmlns:gpkg="http://example.org/gpkg"') : inner(u, c),
    );
    expect(r.laag).toBe("gpkg:b");
  });

  test("an empty list is asked again", async () => {
    let asked = 0;
    const inner = route([], {});
    const flaky: Route = (u, c) => (u.searchParams.get("request") === "GetCapabilities" ? caps(asked++ ? ["ns:een"] : []) : inner(u, c));
    const direct = { dataset: WFS, type: "wfs" };
    const r = await runDriven(
      Effect.gen(function* () {
        const e = (yield* Effect.orDie(Effect.flip(callE(direct)))) as ToolInputError;
        expect(e.message).toContain("no FeatureTypes");
        return yield* callE(direct);
      }),
      { route: flaky },
    );
    expect(r.laag).toBe("ns:een");
  });
});
