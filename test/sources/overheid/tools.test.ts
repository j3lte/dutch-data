// Tool handlers end to end with a mocked fetch: input schemas, output shapes, SSRF refusals, key attachment,
// error results. Endpoints that are fetched public-only use public IP literals, so no DNS lookup is needed.
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ToolInputError, UpstreamError } from "../../../src/errors.ts";
import { runTool } from "../../../src/mcp/tools.ts";
import { source } from "../../../src/sources/overheid/index.ts";
import type { ToolDef } from "../../../src/sources/types.ts";
import { cleanupTempDirs, json, mockFetch, restoreFetch, text, useTempConfig, type FetchCall } from "../../helpers.ts";

const FIX = join(import.meta.dirname, "..", "..", "fixtures", "overheid");
function fixture(name: string): string {
  return readFileSync(join(FIX, name), "utf8");
}
function fixtureJson(name: string): unknown {
  return JSON.parse(fixture(name));
}

const tools = new Map<string, ToolDef>(source.tools.map((t) => [t.name, t]));
function tool(name: string): ToolDef {
  const t = tools.get(name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
}
async function call(name: string, input: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const t = tool(name);
  return (await t.handler(t.inputSchema.parse(input))) as Record<string, unknown>;
}
async function fails(name: string, input: Record<string, unknown>): Promise<Error> {
  try {
    await call(name, input);
  } catch (e) {
    return e as Error;
  }
  throw new Error(`${name} did not fail`);
}

const PUBLIC = "https://93.184.216.34";
const CKAN = "https://data.overheid.nl/data/api/3/action";

beforeEach(() => {
  useTempConfig();
});
afterEach(() => restoreFetch());
afterAll(() => cleanupTempDirs());

describe("source definition", () => {
  test("tool names, read-only, no env, described fields", () => {
    expect([...tools.keys()]).toEqual([
      "overheid_route",
      "overheid_search_datasets",
      "overheid_dataset",
      "overheid_sources",
      "overheid_query",
      "overheid_catalog_overview",
      "overheid_get",
      "overheid_ckan",
    ]);
    expect(source.optionalEnv).toBeUndefined();
    expect(source.requiresEnv).toBeUndefined();
    for (const t of source.tools) {
      expect(t.readOnly).toBe(true);
      expect(t.name).toMatch(/^overheid_[a-z_]+$/);
      expect(t.description.length).toBeGreaterThan(100);
      const shape = t.inputSchema.shape as Record<string, { description?: string }>;
      for (const [k, v] of Object.entries(shape)) expect(v.description, `${t.name}.${k}`).toBeTruthy();
    }
  });
  test("schemas accept the documented examples and reject bad input", () => {
    const ok: [string, Record<string, unknown>][] = [
      ["overheid_route", { question: "hoeveel laadpalen zijn er in Utrecht" }],
      ["overheid_search_datasets", { query: "fietsenstallingen", formats: ["CSV", "WFS"], apiOnly: true, since: "2026-01-01" }],
      ["overheid_search_datasets", { theme: "criminaliteit", recent: true, top: 5 }],
      ["overheid_dataset", { id: "81774-bestuurlijke-gebieden" }],
      ["overheid_sources", {}],
      ["overheid_query", { dataset: "m9d7-ebf2", filter: ["datum_eerste_toelating>=20250101"], group: ["merk"], limit: 10 }],
      ["overheid_query", { dataset: "x", bbox: [4.8, 52.3, 5.0, 52.4], geo: true, layer: "gemeentegebied", type: "ogc-api" }],
      ["overheid_get", { url: "https://api.luchtmeetnet.nl/open_api/stations?page=1" }],
      ["overheid_ckan", { action: "package_search", params: "q=luchtkwaliteit&rows=5&fl=name,title" }],
    ];
    for (const [name, input] of ok) expect(tool(name).inputSchema.safeParse(input).success, name).toBe(true);
    const bad: [string, Record<string, unknown>][] = [
      ["overheid_route", {}],
      ["overheid_search_datasets", { since: "1 januari" }],
      ["overheid_query", { dataset: "x", limit: 5000 }],
      ["overheid_query", { dataset: "x", bbox: [1, 2, 3] }],
      ["overheid_query", { dataset: "x", type: "sparql" }],
    ];
    for (const [name, input] of bad) expect(tool(name).inputSchema.safeParse(input).success, name).toBe(false);
  });
});

describe("catalog tools", () => {
  test("overheid_search_datasets: one call, uniform hits, facets, filters echoed", async () => {
    const calls = mockFetch((u) => (u.pathname.endsWith("/package_search") ? json(fixtureJson("package-search.json")) : undefined));
    const r = await call("overheid_search_datasets", { query: "keuringen", formats: ["csv"], top: 5 });
    expect(calls).toHaveLength(1);
    const q = new URL(calls[0]!.url).searchParams;
    expect(q.get("q")).toBe("keuringen");
    expect(q.get("rows")).toBe("5");
    expect(q.get("fq")).toBe('res_format:("http://publications.europa.eu/resource/authority/file-type/CSV")');
    expect(q.get("fl")).toContain("res_url");
    expect(r).toMatchObject({ zoek: "keuringen", filters: { formaat: ["csv"] }, totaal: 3, zoekwijze: "alle woorden", getoond: 3 });
    expect(r.organisaties).toEqual({ "centraal-bureau-voor-de-statistiek": 2, "opendata-rdw-nl": 1 });
    const ds = r.datasets as Record<string, unknown>[];
    expect(new Set(ds.map((d) => Object.keys(d).join(","))).size).toBe(1);
    expect(ds[0]).toMatchObject({ naam: "83723ned-kerncijfers", bronId: "cbs", toegang: { type: "cbs-odata", tabel: "83723NED" } });
    expect(ds[1]).toMatchObject({ bronId: "rdw", hvd: true, toegang: { type: "socrata", endpoint: "https://opendata.rdw.nl/resource/vkij-7mwc.json" } });
    expect(ds[2]).toMatchObject({ niet_open: "niet publiek, status niet beschikbaar", bronId: null });
    // second identical call is served from the cache
    await call("overheid_search_datasets", { query: "keuringen", formats: ["csv"], top: 5 });
    expect(calls).toHaveLength(1);
  });
  test("overheid_search_datasets without words or filters is an input error", async () => {
    mockFetch(() => undefined);
    expect(await fails("overheid_search_datasets", {})).toBeInstanceOf(ToolInputError);
  });
  test("overheid_route: registry + catalog + advice; retries without the year on a miss", async () => {
    const empty = { success: true, result: { count: 0, results: [], search_facets: {} } };
    const calls = mockFetch((u) => {
      if (!u.pathname.endsWith("/package_search")) return undefined;
      return u.searchParams.get("q")?.includes("2024") ? json(empty) : json(fixtureJson("package-search.json"));
    });
    const r = await call("overheid_route", { question: "kerncijfers wijken 2024" });
    expect(calls.map((c) => new URL(c.url).searchParams.get("q"))).toEqual(["kerncijfers wijken 2024", "kerncijfers wijken"]);
    expect(r.zoektermen).toEqual(["kerncijfers", "wijken", "2024"]);
    const bronnen = r.bronnen as Record<string, unknown>[];
    expect(bronnen[0]).toMatchObject({ id: "cbs", skill: "cbs-data", tools: "cbs_*" });
    expect((r.catalogus as Record<string, unknown>).zoekwijze).toBe("alle woorden");
    expect((r.advies as string[])[0]).toStartWith("Gedekt door skill cbs-data (tools cbs_*)");
    expect(r).not.toHaveProperty("niet_open");
  });
  test("overheid_dataset: full record, uniform resources, cleaned text", async () => {
    mockFetch((u) => (u.pathname.endsWith("/package_show") && u.searchParams.get("id") === "test-laadpalen" ? json(fixtureJson("package-show-arcgis.json")) : undefined));
    const r = await call("overheid_dataset", { id: "https://data.overheid.nl/dataset/test-laadpalen?tab=x" });
    expect(r).toMatchObject({
      naam: "test-laadpalen",
      url: "https://data.overheid.nl/dataset/test-laadpalen",
      beschrijving: "Voorkeurslocaties voor laadpalen.",
      organisatie: "data-hilversum-nl",
      bron: "Hilversum (gemeente)",
      licentie: "CC0-1.0",
      contact: "Gemeente Hilversum",
      toegang: { type: "arcgis", endpoint: `${PUBLIC}/arcgis/rest/services/Laadpalen/FeatureServer` },
    });
    expect(r.resources).toEqual([
      { naam: "Laadpalen FeatureServer", formaat: "JSON", url: `${PUBLIC}/arcgis/rest/services/Laadpalen/FeatureServer`, beschrijving: "ArcGIS service", bytes: null },
      { naam: "Kaart", formaat: "HTML", url: `${PUBLIC}/kaart.html`, beschrijving: null, bytes: 1234 },
    ]);
  });
  test("overheid_dataset: unknown name → input error with a hint", async () => {
    mockFetch(() => json({ success: false, error: { message: "Not found", __type: "Not Found Error" } }, 404));
    const e = await fails("overheid_dataset", { id: "bestaat-niet" });
    expect(e).toBeInstanceOf(ToolInputError);
    expect((e as ToolInputError).hint).toContain("overheid_search_datasets");
  });
  test("overheid_catalog_overview: facets as name → count", async () => {
    mockFetch(() =>
      json({
        success: true,
        result: {
          count: 20827,
          results: [],
          search_facets: {
            organization: { items: [{ name: "a", count: 1 }, { name: "b", count: 5 }] },
            res_format: { items: [{ name: "http://publications.europa.eu/resource/authority/file-type/WFS_SRVC", count: 7 }] },
            license_id: { items: [{ name: "http://creativecommons.org/licenses/by/4.0/deed.nl", count: 9 }] },
          },
        },
      }),
    );
    const r = await call("overheid_catalog_overview");
    expect(r).toMatchObject({ totaal: 20827, organisaties: { b: 5, a: 1 }, formaten: { WFS: 7 }, licenties: { "CC-BY-4.0": 9 } });
    expect(Object.keys(r.organisaties as object)).toEqual(["b", "a"]);
  });
  test("overheid_ckan: read-only actions only, rows capped without fl", async () => {
    const calls = mockFetch(() => json({ success: true, result: { count: 1, results: [] } }));
    expect(await fails("overheid_ckan", { action: "package_create", params: "name=x" })).toBeInstanceOf(ToolInputError);
    expect(await fails("overheid_ckan", { action: "package_delete" })).toBeInstanceOf(ToolInputError);
    expect(calls).toHaveLength(0);
    const r = await call("overheid_ckan", { action: "package_search", params: "q=lucht&rows=500" });
    expect(new URL(calls[0]!.url).searchParams.get("rows")).toBe("20");
    expect(r).toMatchObject({ result: { count: 1 } });
    await call("overheid_ckan", { action: "package_search", params: "q=lucht&rows=500&fl=name" });
    expect(new URL(calls[1]!.url).searchParams.get("rows")).toBe("500");
  });
  test("overheid_ckan: CKAN validation errors become input errors", async () => {
    mockFetch(() => json({ success: false, error: { __type: "Search Query Error", message: "Search Query is invalid: bad fq" } }, 409));
    const e = await fails("overheid_ckan", { action: "package_search", params: "fq=((" });
    expect(e).toBeInstanceOf(ToolInputError);
    expect(e.message).toContain("Search Query is invalid");
  });
});

describe("registry tools", () => {
  test("overheid_sources: list, exact id, words, miss", async () => {
    const list = (await call("overheid_sources")) as unknown as Record<string, unknown>[];
    expect(list.length).toBeGreaterThanOrEqual(20);
    expect(new Set(list.map((b) => Object.keys(b).join(","))).size).toBe(1);
    const rdw = await call("overheid_sources", { query: "RDW" });
    expect(rdw).toMatchObject({ id: "rdw" });
    expect(Object.keys(rdw).filter((k) => k.startsWith("sleutel"))).toEqual([]); // key text lives in api.sleutel only
    const weer = (await call("overheid_sources", { query: "weer" })) as unknown as Record<string, unknown>[];
    expect(weer[0]).toMatchObject({ id: "knmi" });
    expect(await fails("overheid_sources", { query: "xyzzy" })).toBeInstanceOf(ToolInputError);
  });
});

describe("overheid_get: SSRF guard, no credentials", () => {
  test.each(["http://127.0.0.1:8080/admin", "http://169.254.169.254/latest/meta-data/", "http://[::1]/x", "http://localhost/x", "http://10.0.0.5/x"])(
    "refuses %s without fetching",
    async (url) => {
      const calls = mockFetch(() => json({}));
      const e = await fails("overheid_get", { url });
      expect(e).toBeInstanceOf(UpstreamError);
      expect(e.message).toMatch(/not public|non-public/);
      expect(calls).toHaveLength(0);
    },
  );
  test.each(["file:///etc/passwd", "ftp://example.org/x", "gopher://x"])("refuses %s as input error", async (url) => {
    const calls = mockFetch(() => json({}));
    expect(await fails("overheid_get", { url })).toBeInstanceOf(ToolInputError);
    expect(calls).toHaveLength(0);
  });
  test("a redirect to a private address is refused", async () => {
    const calls = mockFetch((u) => (u.hostname === "93.184.216.34" ? new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } }) : json({ leak: true })));
    const e = await fails("overheid_get", { url: `${PUBLIC}/redirect` });
    expect(e).toBeInstanceOf(UpstreamError);
    expect(calls.map((c) => c.url)).toEqual([`${PUBLIC}/redirect`]);
  });
  test("GET only, no credentials; JSON rows made uniform", async () => {
    const calls = mockFetch(() => json([{ a: "1" }, { b: "2" }]));
    const r = await call("overheid_get", { url: `${PUBLIC}/api?x=1` });
    expect(r).toEqual([
      { a: "1", b: null },
      { a: null, b: "2" },
    ] as never);
    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.body).toBeUndefined();
    expect(Object.keys(calls[0]!.headers).sort()).toEqual(["accept", "user-agent"]);
  });
  test("text answers are returned cut; oversized JSON is refused", async () => {
    mockFetch((u) =>
      u.pathname === "/xml" ? text(`<r>${"x".repeat(150_000)}</r>`, 200, "application/xml") : json({ big: "y".repeat(600 * 1024) }),
    );
    const t = await call("overheid_get", { url: `${PUBLIC}/xml` });
    expect(t).toMatchObject({ status: 200, contentType: "application/xml", afgekapt: true });
    expect((t.tekst as string).length).toBe(100_000);
    expect(await fails("overheid_get", { url: `${PUBLIC}/big.json` })).toBeInstanceOf(ToolInputError);
  });
  test("401 from a non-keyed host has no key hint; upstream errors become isError results", async () => {
    mockFetch(() => text("nope", 401));
    const res = await runTool(tool("overheid_get"), { url: `${PUBLIC}/x` });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain("HTTP 401");
    expect(res.content[0]!.text).not.toContain("personal key");
  });
});

describe("overheid_query", () => {
  function rdwRoute(rows: unknown) {
    return (u: URL) => (u.hostname === "opendata.rdw.nl" ? json(rows) : undefined);
  }
  test("Socrata via RDW 4x4 id: SoQL server-side, no app token, uniform rows", async () => {
    const calls = mockFetch(rdwRoute([{ kenteken: "AB123C", merk: "TESLA" }, { kenteken: "XY999Z" }]));
    const r = await call("overheid_query", { dataset: "m9d7-ebf2", filter: ["merk=TESLA"], select: ["kenteken", "merk"], limit: 2 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers["x-app-token"]).toBeUndefined();
    const q = new URL(calls[0]!.url).searchParams;
    expect(q.get("$where")).toBe("(merk = 'TESLA')");
    expect(q.get("$select")).toBe("kenteken,merk");
    expect(q.get("$limit")).toBe("2");
    expect(r).toMatchObject({ type: "socrata", endpoint: "https://opendata.rdw.nl/resource/m9d7-ebf2.json", getoond: 2 });
    expect(r.rijen).toEqual([
      { kenteken: "AB123C", merk: "TESLA" },
      { kenteken: "XY999Z", merk: null },
    ]);
    expect(r).not.toHaveProperty("dataset");
  });
  test("Socrata group and count: aggregates become numbers", async () => {
    const calls = mockFetch(rdwRoute([{ merk: "KIA", aantal: "75127" }, { merk: "208", aantal: "3" }]));
    const g = await call("overheid_query", { dataset: "m9d7-ebf2", group: ["merk"], limit: 2 });
    expect(g.rijen).toEqual([
      { merk: "KIA", aantal: 75127 },
      { merk: "208", aantal: 3 }, // text column stays text
    ]);
    expect(calls[0]!.headers["x-app-token"]).toBeUndefined();
    restoreFetch();
    mockFetch(rdwRoute([{ aantal: "16914126" }]));
    const c = await call("overheid_query", { dataset: "m9d7-ebf2", count: true });
    expect(c).toMatchObject({ totaal: 16914126, getoond: 0, rijen: [] });
  });
  test("ArcGIS via catalog: service → layer → paged query, public-only endpoint", async () => {
    const calls = mockFetch((u) => {
      if (u.pathname.endsWith("/package_show")) return json(fixtureJson("package-show-arcgis.json"));
      if (u.pathname.endsWith("/FeatureServer")) return json({ layers: [{ id: 0, name: "laadpalen_preferred_locations" }] });
      if (u.pathname.endsWith("/FeatureServer/0")) return json(fixtureJson("arcgis-layer.json"));
      if (u.pathname.endsWith("/FeatureServer/0/query")) {
        const off = Number(u.searchParams.get("resultOffset"));
        const feats = [{ attributes: { street: `s${off}`, charging_points: 2 } }, { attributes: { street: `s${off + 1}`, charging_points: 1 } }];
        return json({ features: feats, exceededTransferLimit: off === 0 });
      }
      return undefined;
    });
    const r = await call("overheid_query", { dataset: "test-laadpalen", filter: ["charging_points>=1", "street~laan"], select: ["street", "charging_points"], limit: 3 });
    const queries = calls.filter((c) => c.url.includes("/query?"));
    expect(queries).toHaveLength(2); // page size = maxRecordCount 2
    const q = new URL(queries[0]!.url).searchParams;
    expect(q.get("where")).toBe("charging_points >= 1 AND UPPER(street) LIKE '%LAAN%'");
    expect(q.get("outFields")).toBe("street,charging_points,OBJECTID"); // the OID detects a server that ignores resultOffset
    expect(new URL(queries[1]!.url).searchParams.get("resultRecordCount")).toBe("1");
    expect(r).toMatchObject({ dataset: "test-laadpalen", titel: "Laadpalen (test)", type: "arcgis", laag: "laadpalen_preferred_locations", getoond: 3 });
    for (const c of calls) expect(c.headers["x-app-token"]).toBeUndefined();
  });
  test("ArcGIS schema and group (outStatistics)", async () => {
    mockFetch((u) => {
      if (u.pathname.endsWith("/FeatureServer/0")) return json(fixtureJson("arcgis-layer.json"));
      if (u.pathname.endsWith("/query")) {
        const stats = JSON.parse(u.searchParams.get("outStatistics") ?? "[]") as { onStatisticField: string }[];
        expect(stats[0]!.onStatisticField).toBe("OBJECTID");
        expect(u.searchParams.get("groupByFieldsForStatistics")).toBe("city");
        return json({ features: [{ attributes: { city: "Hilversum", aantal: 12 } }] });
      }
      return undefined;
    });
    const ep = `${PUBLIC}/arcgis/rest/services/L/FeatureServer/0`;
    const s = await call("overheid_query", { dataset: ep, type: "arcgis", schema: true });
    expect(s).toMatchObject({ naam: "laadpalen_preferred_locations", maxRecordCount: 2 });
    expect((s.velden as unknown[])[1]).toEqual({ veld: "street", type: "string", titel: "Straat" });
    const g = await call("overheid_query", { dataset: ep, group: ["city"] });
    expect(g.rijen).toEqual([{ city: "Hilversum", aantal: 12 }]);
  });
  test("ArcGIS errors in a 200 answer: 400 is an input error", async () => {
    mockFetch((u) => (u.pathname.endsWith("/query") ? json({ error: { code: 400, message: "Invalid field", details: ["foo"] } }) : json(fixtureJson("arcgis-layer.json"))));
    const e = await fails("overheid_query", { dataset: `${PUBLIC}/arcgis/rest/services/L/FeatureServer/0`, filter: ["foo=1"] });
    expect(e).toBeInstanceOf(ToolInputError);
    expect(e.message).toContain("Invalid field foo");
  });
  test("OGC API: CQL2 server-side on queryables, local filter + count over pages, next links public-only", async () => {
    const base = `${PUBLIC}/kadaster/bg/ogc/v1`;
    const calls = mockFetch((u) => {
      const p = u.pathname;
      if (p.endsWith("/conformance"))
        return json({ conformsTo: ["http://www.opengis.net/spec/ogcapi-features-3/1.0/conf/filter", "http://www.opengis.net/spec/cql2/1.0/conf/cql2-text", "http://www.opengis.net/spec/cql2/1.0/conf/case-insensitive-comparison"] });
      if (p.endsWith("/queryables")) return json({ properties: { naam: { type: "string" }, ligt_in_provincie_naam: { type: "string" } } });
      if (p.endsWith("/items") && !u.searchParams.has("cursor"))
        return json({
          features: [
            { id: 1, properties: { naam: "Utrecht", code: "0344", ligt_in_provincie_naam: "Utrecht" } },
            { id: 2, properties: { naam: "Zeist", code: "0355", ligt_in_provincie_naam: "Utrecht" } },
          ],
          links: [{ rel: "next", href: `${base}/collections/gemeentegebied/items?f=json&cursor=2` }],
        });
      if (p.endsWith("/items")) return json({ features: [{ id: 3, properties: { naam: "Houten", code: "0321", ligt_in_provincie_naam: "Utrecht" } }], links: [] });
      return undefined;
    });
    const r = await call("overheid_query", { dataset: `${base}/collections/gemeentegebied`, type: "ogc-api", filter: ["ligt_in_provincie_naam=Utrecht", "code>=0340"], count: true });
    const first = calls.find((c) => c.url.includes("/items?"))!;
    const q = new URL(first.url).searchParams;
    expect(q.get("filter")).toBe("ligt_in_provincie_naam = 'Utrecht'");
    expect(q.get("filter-lang")).toBe("cql2-text");
    expect(q.get("limit")).toBe("1000");
    expect(calls.filter((c) => c.url.includes("/items?"))).toHaveLength(2);
    expect(r).toMatchObject({ type: "ogc-api", laag: "gemeentegebied", totaal: 2, rijen: [] });
  });
  test("OGC API: a `next` link pointing at a private host is refused", async () => {
    const base = `${PUBLIC}/x/ogc/v1`;
    const calls = mockFetch((u) => {
      if (u.pathname.endsWith("/conformance")) return json({ conformsTo: [] });
      if (u.pathname.endsWith("/items")) return json({ features: [{ id: 1, properties: { a: 1 } }], links: [{ rel: "next", href: "http://169.254.169.254/latest" }] });
      return undefined;
    });
    const e = await fails("overheid_query", { dataset: `${base}/collections/c`, type: "ogc-api", order: "a" });
    expect(e).toBeInstanceOf(UpstreamError);
    expect(calls.some((c) => c.url.includes("169.254"))).toBe(false);
  });
  test("OGC API: several collections without `layer` → input error listing them", async () => {
    mockFetch((u) => (u.pathname.endsWith("/collections") ? json({ collections: [{ id: "gemeentegebied" }, { id: "provinciegebied" }] }) : undefined));
    const e = await fails("overheid_query", { dataset: `${PUBLIC}/x/ogc/v1`, type: "ogc-api" });
    expect(e).toBeInstanceOf(ToolInputError);
    expect((e as ToolInputError).hint).toContain("gemeentegebied, provinciegebied");
  });
  test("WFS: feature type from capabilities, FES filter, count via resultType=hits", async () => {
    const calls = mockFetch((u) => {
      const req = u.searchParams.get("request");
      if (req === "GetCapabilities") return text(fixture("wfs-capabilities.xml"), 200, "application/xml");
      if (req === "GetFeature" && u.searchParams.get("resultType") === "hits")
        return text('<wfs:FeatureCollection numberMatched="26" numberReturned="0"/>', 200, "application/xml");
      if (req === "GetFeature") return json({ features: [{ id: "g.1", properties: { naam: "Utrecht", code: "0344" } }], numberMatched: 1 });
      return undefined;
    });
    const ep = `${PUBLIC}/kadaster/bg/wfs/v1_0?request=GetCapabilities&service=WFS`;
    const c = await call("overheid_query", { dataset: ep, type: "wfs", layer: "Gemeentegebied", filter: ["ligtInProvincieNaam=Utrecht"], count: true });
    expect(c).toMatchObject({ laag: "bestuurlijkegebieden:Gemeentegebied", totaal: 26 });
    const hits = new URL(calls[1]!.url).searchParams;
    expect(hits.get("filter")).toContain("<fes:PropertyIsEqualTo><fes:ValueReference>ligtInProvincieNaam</fes:ValueReference>");
    const rows = await call("overheid_query", { dataset: ep, type: "wfs", layer: "gemeentegebied", select: ["naam"], limit: 5, offset: 10 });
    const page = new URL(calls[calls.length - 1]!.url).searchParams;
    expect(page.get("startIndex")).toBe("10");
    expect(page.get("count")).toBe("5");
    expect(rows).toMatchObject({ totaal: 1, rijen: [{ naam: "Utrecht" }] });
    expect(calls.filter((c) => c.url.includes("GetCapabilities"))).toHaveLength(1); // capabilities cached
  });
  test("CSV via catalog resource: streamed, BOM/CRLF/quotes, client-side filter + order", async () => {
    mockFetch((u) => {
      if (u.pathname.endsWith("/package_show")) return json(fixtureJson("package-show-csv.json"));
      if (u.pathname.endsWith("instroom-2024.csv")) return text(fixture("instroom.csv"), 200, "text/csv");
      return undefined;
    });
    const r = await call("overheid_query", {
      dataset: "test-instroom",
      resource: "2024",
      filter: ["Totaal van=Jaar", "Land van herkomst"], // a value the CLI split on its comma
      order: "Aantal ontvangen in opvang desc",
      limit: 2,
    });
    expect(r).toMatchObject({ type: "download", totaal: 4, getoond: 2 });
    expect((r.rijen as Record<string, unknown>[]).map((x) => x["Land van herkomst"])).toEqual(["Syrie", "Syrie"]);
    const g = await call("overheid_query", { dataset: "test-instroom", resource: "2", group: ["Jaar"], agg: "sum:Aantal ontvangen in opvang" });
    expect(g.rijen).toEqual([
      { Jaar: "2024", "sum_Aantal ontvangen in opvang": 30730 },
      { Jaar: "2023", "sum_Aantal ontvangen in opvang": 20000 },
    ]);
    const quoted = await call("overheid_query", { dataset: "test-instroom", resource: "2", filter: ["Land van herkomst~noord"] });
    expect((quoted.rijen as Record<string, unknown>[])[0]!["Land van herkomst"]).toBe("Eritrea\nnoord");
  });
  test("CSV: stops reading early when the answer is complete (no total then)", async () => {
    const lines = ["a,b"];
    for (let i = 0; i < 50_000; i++) lines.push(`${i},x`);
    mockFetch(() => text(lines.join("\n"), 200, "text/csv"));
    const r = await call("overheid_query", { dataset: `${PUBLIC}/big.csv`, limit: 3 });
    expect(r.getoond).toBe(3);
    expect(r).not.toHaveProperty("totaal");
    const s = await call("overheid_query", { dataset: `${PUBLIC}/big.csv`, schema: true });
    expect(s.velden).toEqual([
      { veld: "a", voorbeeld: "0" },
      { veld: "b", voorbeeld: "x" },
    ]);
  });
  test("CSV: an HTML landing page is an input error", async () => {
    mockFetch(() => text("<html></html>", 200, "text/html"));
    expect(await fails("overheid_query", { dataset: `${PUBLIC}/file.csv` })).toBeInstanceOf(ToolInputError);
  });
  test("refusals: sibling-covered dataset, non-queryable access, unknown resource, private or non-http URL", async () => {
    const calls = mockFetch((u) => {
      if (u.searchParams.get("id") === "5251-geregistreerde-misdrijven") return json(fixtureJson("package-show-politie.json"));
      if (u.searchParams.get("id") === "test-instroom") return json(fixtureJson("package-show-csv.json"));
      return undefined;
    });
    const sib = await fails("overheid_query", { dataset: "5251-geregistreerde-misdrijven" });
    expect(sib).toBeInstanceOf(ToolInputError);
    expect(sib.message).toContain("politie-data");
    expect((sib as ToolInputError).hint).toContain("politie_* tools (table 47022NED)");
    const pdf = await fails("overheid_query", { dataset: "test-instroom", resource: "toelichting" });
    expect(pdf).toBeInstanceOf(ToolInputError);
    expect((pdf as ToolInputError).hint).toContain("1=Instroom 2023 (CSV)");
    const none = await fails("overheid_query", { dataset: "test-instroom", resource: "2030" });
    expect((none as ToolInputError).hint).toContain("Resources:");
    const n = calls.length;
    expect(await fails("overheid_query", { dataset: "http://127.0.0.1/x.csv" })).toBeInstanceOf(UpstreamError);
    expect(await fails("overheid_query", { dataset: "http://169.254.169.254/latest", type: "arcgis" })).toBeInstanceOf(UpstreamError);
    expect(await fails("overheid_query", { dataset: "file:///etc/passwd" })).toBeInstanceOf(ToolInputError);
    expect(calls.length).toBe(n);
  });
  test("bad filter/agg are input errors before any request", async () => {
    const calls: FetchCall[] = mockFetch(() => json([]));
    expect(await fails("overheid_query", { dataset: "m9d7-ebf2", filter: ["merk"] })).toBeInstanceOf(ToolInputError);
    expect(await fails("overheid_query", { dataset: "m9d7-ebf2", agg: "sum" })).toBeInstanceOf(ToolInputError);
    expect(calls).toHaveLength(0);
  });
  test("an upstream 5xx becomes an isError result after retries", async () => {
    const calls = mockFetch(() => text("down", 503));
    const res = await runTool(tool("overheid_query"), { dataset: "m9d7-ebf2", limit: 1 });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain("HTTP 503");
    expect(calls.length).toBe(2); // Socrata: 1 retry (long scans must not be repeated 4×)
  });
});

describe("overheid_query: bbox, paging, totals, filters per protocol", () => {
  const ARC = `${PUBLIC}/arcgis/rest/services/L/FeatureServer/0`;
  const OGC = `${PUBLIC}/x/ogc/v1`;
  function q(c: FetchCall): URLSearchParams {
    return new URL(c.url).searchParams;
  }
  /** OGC server without Part 3 (no CQL2): equality goes out as query parameters. */
  function ogcRoute(items: (u: URL) => unknown, conformance: unknown = { conformsTo: [] }) {
    return mockFetch((u) => {
      if (u.pathname.endsWith("/conformance")) return json(conformance);
      if (u.pathname.endsWith("/items")) return json(items(u));
      return undefined;
    });
  }
  function feats(ids: number[], props: (n: number) => Record<string, unknown> = (n) => ({ n })) {
    return ids.map((n) => ({ type: "Feature", id: n, properties: props(n), geometry: null }));
  }

  test("ArcGIS: bbox also limits count and group (not only row pages)", async () => {
    const calls = mockFetch((u) => {
      if (u.pathname.endsWith("/FeatureServer/0")) return json(fixtureJson("arcgis-layer.json"));
      if (u.pathname.endsWith("/query"))
        return u.searchParams.has("outStatistics") ? json({ features: [{ attributes: { city: "X", aantal: 1 } }] }) : json({ count: 42 });
      return undefined;
    });
    const c = await call("overheid_query", { dataset: ARC, type: "arcgis", count: true, bbox: [5, 52, 5.1, 52.1] });
    expect(c.totaal).toBe(42);
    await call("overheid_query", { dataset: ARC, type: "arcgis", group: ["city"], bbox: [5, 52, 5.1, 52.1] });
    const qs = calls.filter((x) => x.url.includes("/query?")).map(q);
    expect(qs).toHaveLength(2);
    for (const p of qs) {
      expect(p.get("geometry")).toBe("5,52,5.1,52.1");
      expect(p.get("geometryType")).toBe("esriGeometryEnvelope");
      expect(p.get("inSR")).toBe("4326");
      expect(p.get("spatialRel")).toBe("esriSpatialRelIntersects");
    }
  });
  test("ArcGIS: a server that ignores resultOffset gives no duplicate rows; the OID rides along for select and is dropped", async () => {
    const calls = mockFetch((u) => {
      if (u.pathname.endsWith("/FeatureServer/0")) return json(fixtureJson("arcgis-layer.json")); // maxRecordCount 2
      if (u.pathname.endsWith("/query"))
        return json({ features: [{ attributes: { OBJECTID: 1, street: "a" } }, { attributes: { OBJECTID: 2, street: "b" } }], exceededTransferLimit: true });
      return undefined;
    });
    const r = await call("overheid_query", { dataset: ARC, type: "arcgis", select: ["street"], limit: 6 });
    const qs = calls.filter((x) => x.url.includes("/query?"));
    expect(qs).toHaveLength(2); // the second page repeats the first: stop
    expect(q(qs[0]!).get("outFields")).toBe("street,OBJECTID");
    expect(r.rijen).toEqual([{ street: "a" }, { street: "b" }]);
    expect((r.let as string[]).join(" ")).toContain("resultOffset");
  });
  test("ArcGIS: pages that overlap (unstable sort) only lose the duplicates, paging goes on", async () => {
    mockFetch((u) => {
      if (u.pathname.endsWith("/FeatureServer/0")) return json(fixtureJson("arcgis-layer.json")); // maxRecordCount 2
      if (u.pathname.endsWith("/query")) {
        const off = Number(u.searchParams.get("resultOffset"));
        const ids = off === 0 ? [1, 2] : off === 2 ? [2, 3] : [4];
        return json({ features: ids.map((id) => ({ attributes: { OBJECTID: id } })), exceededTransferLimit: off < 4 });
      }
      return undefined;
    });
    const r = await call("overheid_query", { dataset: ARC, type: "arcgis", limit: 5 });
    expect((r.rijen as { OBJECTID: number }[]).map((x) => x.OBJECTID)).toEqual([1, 2, 3, 4]);
    expect(r).not.toHaveProperty("let");
  });
  test("ArcGIS: supportsPagination false → one request, offset refused", async () => {
    const layer = { ...(fixtureJson("arcgis-layer.json") as object), advancedQueryCapabilities: { supportsPagination: false } };
    const calls = mockFetch((u) => {
      if (u.pathname.endsWith("/FeatureServer/0")) return json(layer);
      if (u.pathname.endsWith("/query"))
        return json({ features: [{ attributes: { OBJECTID: 1, street: "a" } }, { attributes: { OBJECTID: 2, street: "b" } }], exceededTransferLimit: true });
      return undefined;
    });
    const r = await call("overheid_query", { dataset: ARC, type: "arcgis", limit: 6 });
    expect(calls.filter((x) => x.url.includes("/query?"))).toHaveLength(1);
    expect(r.getoond).toBe(2);
    expect((r.let as string[]).join(" ")).toContain("paging");
    expect(await fails("overheid_query", { dataset: ARC, type: "arcgis", offset: 2 })).toBeInstanceOf(ToolInputError);
  });
  test("OGC API: offset + limit over the scan cap is refused before any request", async () => {
    const calls = ogcRoute(() => ({ features: [] }));
    const e = await fails("overheid_query", { dataset: `${OGC}/collections/c`, type: "ogc-api", offset: 50_000, limit: 1 });
    expect(e).toBeInstanceOf(ToolInputError);
    expect((e as ToolInputError).hint).toMatch(/filter|bbox/);
    expect(calls).toHaveLength(0);
  });
  test("OGC API and WFS: order is applied to GeoJSON features (geo: true)", async () => {
    ogcRoute(() => ({ type: "FeatureCollection", features: feats([3, 1, 2]), links: [] }));
    const asc = await call("overheid_query", { dataset: `${OGC}/collections/c`, type: "ogc-api", order: "n", geo: true, limit: 3 });
    expect((asc.features as { id: number }[]).map((f) => f.id)).toEqual([1, 2, 3]);
    const desc = await call("overheid_query", { dataset: `${OGC}/collections/c`, type: "ogc-api", order: "n desc", geo: true, limit: 2 });
    expect((desc.features as { id: number }[]).map((f) => f.id)).toEqual([3, 2]);
    restoreFetch();
    mockFetch((u) => {
      const req = u.searchParams.get("request");
      if (req === "GetCapabilities") return text(fixture("wfs-capabilities.xml"), 200, "application/xml");
      if (req === "GetFeature") return json({ features: feats([3, 1, 2]) });
      return undefined;
    });
    const w = await call("overheid_query", { dataset: `${PUBLIC}/wfs`, type: "wfs", layer: "gemeentegebied", order: "n", geo: true, limit: 3 });
    expect((w.features as { id: number }[]).map((f) => f.id)).toEqual([1, 2, 3]);
  });
  test("OGC API: a count that hits the 10 000 scan cap is a minimum, not a total", async () => {
    let page = 0;
    ogcRoute(() => {
      page++;
      return { features: feats(Array.from({ length: 1000 }, (_, i) => page * 1000 + i)), links: [{ rel: "next", href: `${OGC}/collections/c/items?f=json&p=${page}` }] };
    });
    const r = await call("overheid_query", { dataset: `${OGC}/collections/c`, type: "ogc-api", count: true });
    expect(r.totaal).toBeUndefined();
    expect(r.totaalMinimaal).toBe(10_000);
    expect((r.let as string[]).join(" ")).toContain("10000");
  });
  test("OGC API geo: the server's numberMatched is not reported when features were filtered locally", async () => {
    ogcRoute(() => ({ features: feats([1, 2, 3, 4]), numberMatched: 500, links: [] }));
    const r = await call("overheid_query", { dataset: `${OGC}/collections/c`, type: "ogc-api", filter: ["n>2"], geo: true });
    expect((r.features as unknown[]).length).toBe(2);
    expect(r.totaal).not.toBe(500);
    restoreFetch();
    ogcRoute(() => ({ features: feats([1, 2]), numberMatched: 500, links: [{ rel: "next", href: `${OGC}/collections/c/items?p=2` }] }));
    const plain = await call("overheid_query", { dataset: `${OGC}/collections/c`, type: "ogc-api", geo: true, limit: 2 });
    expect(plain.totaal).toBe(500); // nothing filtered locally: the server count stands
  });
  test("OGC API without Part 3: query-parameter filters are re-checked; a property named like a parameter is local", async () => {
    const calls = ogcRoute(() => ({
      features: [
        { id: 1, properties: { naam: "Utrecht", limit: "5" } },
        { id: 2, properties: { naam: "Zeist", limit: "7" } }, // the server ignored naam=Utrecht
      ],
      numberMatched: 2,
      links: [],
    }));
    const r = await call("overheid_query", { dataset: `${OGC}/collections/c`, type: "ogc-api", filter: ["naam=Utrecht", "limit=5"], limit: 10 });
    const p = q(calls.find((c) => c.url.includes("/items"))!);
    expect(p.get("naam")).toBe("Utrecht");
    expect(p.getAll("limit")).toEqual(["1000"]); // the tool's own page size, not the filter value
    expect(r.rijen).toEqual([{ id: 1, naam: "Utrecht", limit: "5" }]);
    expect(r.totaal).not.toBe(2);
  });
  test("OGC API without Part 3: when the server ignores the parameter, later pages are fetched in full pages", async () => {
    const calls = ogcRoute((u) => {
      const p = Number(u.searchParams.get("p") ?? 0);
      const n = Number(u.searchParams.get("limit"));
      const ids = Array.from({ length: n }, (_, i) => p * 10_000 + i);
      return {
        features: ids.map((id) => ({ id, properties: { naam: id % 50 === 0 ? "Utrecht" : "Zeist" } })),
        links: p < 3 ? [{ rel: "next", href: `${OGC}/collections/c/items?f=json&limit=${n}&p=${p + 1}` }] : [],
      };
    });
    const r = await call("overheid_query", { dataset: `${OGC}/collections/c`, type: "ogc-api", filter: ["naam=Utrecht"], limit: 5 });
    const limits = calls.filter((c) => c.url.includes("/items")).map((c) => q(c).get("limit"));
    expect(limits).toEqual(["5", "1000"]);
    expect(r.getoond).toBe(5);
    expect((r.rijen as { naam: string }[]).every((x) => x.naam === "Utrecht")).toBe(true);
  });
  test("OGC API geo: a filter on the feature id works like without geo", async () => {
    ogcRoute(() => ({ features: feats([1, 2, 3]), links: [] }));
    const plain = await call("overheid_query", { dataset: `${OGC}/collections/c`, type: "ogc-api", filter: ["id>1", "n<3"] });
    expect(plain.rijen).toEqual([{ id: 2, n: 2 }]);
    const geo = await call("overheid_query", { dataset: `${OGC}/collections/c`, type: "ogc-api", filter: ["id>1", "n<3"], geo: true });
    expect(geo.features).toEqual([{ type: "Feature", id: 2, properties: { n: 2 }, geometry: null }]);
    expect(geo.totaal).toBe(1);
    const sel = await call("overheid_query", { dataset: `${OGC}/collections/c`, type: "ogc-api", filter: ["id=3"], select: ["n"], order: "id desc", geo: true });
    expect(sel.features).toEqual([{ type: "Feature", id: 3, properties: { n: 3 }, geometry: null }]);
  });
  test("OGC API: a next link seen before stops paging as incomplete (minimum, with a note), not as the end", async () => {
    const calls = ogcRoute((u) => {
      const p = Number(u.searchParams.get("p") ?? 0);
      // page 0 → p=1 → p=2 → back to p=1: a looping cursor
      const next = p === 2 ? 1 : p + 1;
      return { features: feats([p * 10, p * 10 + 1]), links: [{ rel: "next", href: `${OGC}/collections/c/items?f=json&p=${next}` }] };
    });
    const r = await call("overheid_query", { dataset: `${OGC}/collections/c`, type: "ogc-api", count: true });
    expect(calls.filter((c) => c.url.includes("/items"))).toHaveLength(3);
    expect(r.totaal).toBeUndefined();
    expect(r.totaalMinimaal).toBe(6);
    expect((r.let as string[]).join(" ")).toMatch(/next.*eerder/);
    restoreFetch();
    ogcRoute(() => ({ features: feats([1, 2]), links: [] }));
    const end = await call("overheid_query", { dataset: `${OGC}/collections/c`, type: "ogc-api", count: true });
    expect(end.totaal).toBe(2);
    expect(end).not.toHaveProperty("let");
  });
  test("OGC API without Part 3: a filter the server ignored for every feature gives 0 rows with a note", async () => {
    ogcRoute(() => ({ features: [{ id: 1, properties: { naam: "Zeist" } }, { id: 2, properties: { naam: "Utrecht stad" } }], links: [] }));
    const r = await call("overheid_query", { dataset: `${OGC}/collections/c`, type: "ogc-api", filter: ["naam=Utrecht"], limit: 5 });
    expect(r.rijen).toEqual([]);
    const note = (r.let as string[]).join(" ");
    expect(note).toContain("naam");
    expect(note).toMatch(/negeerde filter naam=Utrecht.*2 doorzochte features.*bbox/);
    restoreFetch();
    ogcRoute(() => ({ features: [{ id: 1, properties: { naam: "Utrecht" } }, { id: 2, properties: { naam: "Zeist" } }], links: [] }));
    const some = await call("overheid_query", { dataset: `${OGC}/collections/c`, type: "ogc-api", filter: ["naam=Utrecht"], limit: 5 });
    expect(some.rijen).toEqual([{ id: 1, naam: "Utrecht" }]);
    expect(some).not.toHaveProperty("let");
  });
  test("OGC API with Part 3: a ~ value with LIKE wildcards is matched locally, not sent as CQL2", async () => {
    const conf = {
      conformsTo: [
        "http://www.opengis.net/spec/ogcapi-features-3/1.0/conf/filter",
        "http://www.opengis.net/spec/cql2/1.0/conf/cql2-text",
        "http://www.opengis.net/spec/cql2/1.0/conf/case-insensitive-comparison",
      ],
    };
    const calls = mockFetch((u) => {
      if (u.pathname.endsWith("/conformance")) return json(conf);
      if (u.pathname.endsWith("/queryables")) return json({ properties: { naam: { type: "string" } } });
      if (u.pathname.endsWith("/items")) return json({ features: [{ id: 1, properties: { naam: "xA_by" } }, { id: 2, properties: { naam: "xacby" } }], links: [] });
      return undefined;
    });
    const r = await call("overheid_query", { dataset: `${OGC}/collections/c`, type: "ogc-api", filter: ["naam~a_b"] });
    expect(q(calls.find((c) => c.url.includes("/items"))!).get("filter")).toBeNull();
    expect(r.rijen).toEqual([{ id: 1, naam: "xA_by" }]);
  });
  test("OGC API: a transient /conformance or /queryables error is not cached as 'absent'; a 404 is", async () => {
    let down = true;
    const conf = { conformsTo: ["http://www.opengis.net/spec/ogcapi-features-3/1.0/conf/filter", "http://www.opengis.net/spec/cql2/1.0/conf/cql2-text"] };
    const calls = mockFetch((u) => {
      if (u.pathname.endsWith("/conformance")) return down ? text("busy", 503) : json(conf);
      if (u.pathname.endsWith("/queryables")) return json({ properties: { naam: { type: "string" } } });
      if (u.pathname.endsWith("/items")) return json({ features: [{ id: 1, properties: { naam: "Utrecht" } }], links: [] });
      return undefined;
    });
    expect(await fails("overheid_query", { dataset: `${OGC}/collections/c`, type: "ogc-api", filter: ["naam=Utrecht"] })).toBeInstanceOf(UpstreamError);
    down = false;
    await call("overheid_query", { dataset: `${OGC}/collections/c`, type: "ogc-api", filter: ["naam=Utrecht"] });
    expect(q(calls.filter((c) => c.url.includes("/items")).at(-1)!).get("filter")).toBe("naam = 'Utrecht'");
    restoreFetch();
    const c404 = mockFetch((u) => {
      if (u.pathname.endsWith("/conformance")) return text("not found", 404);
      if (u.pathname.endsWith("/items")) return json({ features: [{ id: 1, properties: { naam: "Utrecht" } }], links: [] });
      return undefined;
    });
    const other = `${PUBLIC}/y/ogc/v1/collections/c`;
    await call("overheid_query", { dataset: other, type: "ogc-api", filter: ["naam=Utrecht"] });
    await call("overheid_query", { dataset: other, type: "ogc-api", filter: ["naam=Utrecht"] });
    expect(c404.filter((c) => c.url.includes("/conformance"))).toHaveLength(1);
  });
});

describe("overheid_get: binary content and overheid_ckan: bounded output, decoded params", () => {
  test.each(["application/pdf", "image/png", "application/zip", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"])(
    "overheid_get refuses %s naming type and URL",
    async (ct) => {
      mockFetch(() => new Response(new Uint8Array([37, 80, 68, 70, 0, 1, 2]), { status: 200, headers: { "content-type": ct } }));
      const e = await fails("overheid_get", { url: `${PUBLIC}/file` });
      expect(e).toBeInstanceOf(ToolInputError);
      expect(e.message).toContain(ct);
      expect(e.message).toContain(`${PUBLIC}/file`);
    },
  );
  test("overheid_get: application/octet-stream is read: JSON and text pass, a binary body is refused", async () => {
    const OCTET = { "content-type": "application/octet-stream" };
    mockFetch((u) => {
      if (u.pathname === "/data.json") return new Response('[{"a":1},{"b":2}]', { status: 200, headers: OCTET });
      if (u.pathname === "/notes.txt") return new Response("regel 1\nregel 2", { status: 200, headers: OCTET });
      return new Response(new Uint8Array([80, 75, 3, 4, 0, 0, 20, 0]), { status: 200, headers: OCTET });
    });
    expect(await call("overheid_get", { url: `${PUBLIC}/data.json` })).toEqual([
      { a: 1, b: null },
      { a: null, b: 2 },
    ] as unknown as Record<string, unknown>);
    expect(await call("overheid_get", { url: `${PUBLIC}/notes.txt` })).toMatchObject({ contentType: "application/octet-stream", tekst: "regel 1\nregel 2" });
    const e = await fails("overheid_get", { url: `${PUBLIC}/file.zip` });
    expect(e).toBeInstanceOf(ToolInputError);
    expect(e.message).toContain("application/octet-stream");
    expect(e.message).toContain(`${PUBLIC}/file.zip`);
  });
  test("overheid_get: SVG is text; an unlabeled body with NUL bytes is refused", async () => {
    mockFetch((u) =>
      u.pathname === "/svg" ? text("<svg/>", 200, "image/svg+xml") : new Response(new Uint8Array([80, 75, 3, 4, 0, 0]), { status: 200 }),
    );
    expect(await call("overheid_get", { url: `${PUBLIC}/svg` })).toMatchObject({ tekst: "<svg/>" });
    expect(await fails("overheid_get", { url: `${PUBLIC}/blob` })).toBeInstanceOf(ToolInputError);
  });
  test("overheid_ckan: package_list (~21 000 names) is cut to ~250 KB with a note", async () => {
    const names = Array.from({ length: 8000 }, (_, i) => `dataset-met-een-redelijk-lange-naam-nummer-${i}`); // ~400 KB
    mockFetch(() => json({ success: true, result: names }));
    const r = await call("overheid_ckan", { action: "package_list" });
    const list = r.result as string[];
    expect(list.length).toBeLessThan(8000);
    expect(list[0]).toBe(names[0]);
    expect(JSON.stringify(r).length).toBeLessThan(260_000);
    expect((r.let as string[]).join(" ")).toMatch(/ingekort.*8000.*limit/);
  });
  test("overheid_ckan: facet.limit=-1 facets are cut too; params are URL-decoded", async () => {
    const items = Array.from({ length: 8000 }, (_, i) => ({ name: `tag-${i}`, display_name: `tag-${i}`, count: i })); // ~450 KB
    const calls = mockFetch(() => json({ success: true, result: { count: 1, results: [], search_facets: { tags: { title: "tags", items } } } }));
    const r = await call("overheid_ckan", { action: "package_search", params: 'q=a%20b&rows=0&facet.field=["tags"]&facet.limit=-1' });
    expect(new URL(calls[0]!.url).searchParams.get("q")).toBe("a b");
    expect(JSON.stringify(r).length).toBeLessThan(260_000);
    const res = r.result as { count: number; search_facets: { tags: { items: unknown[] } } };
    expect(res.count).toBe(1);
    expect(res.search_facets.tags.items.length).toBeLessThan(8000);
    expect((r.let as string[]).join(" ")).toContain("result.search_facets.tags.items");
  });
});
