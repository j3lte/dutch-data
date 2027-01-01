// Tool handlers end to end with a fake fetch: input schemas, output shapes, SSRF refusals, key attachment,
// error results. Endpoints that are fetched public-only use public IP literals, so no DNS lookup is needed.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Clock, Effect, Schema } from "effect";
import { BUDGETS, wireToolsOf } from "../../../scripts/tool-size.ts";
import { CacheStore } from "../../../src/core/cache/store.ts";
import { ToolInputError, UpstreamError } from "../../../src/core/errors.ts";
import { UpstreamSettings } from "../../../src/core/http/settings.ts";
import { runTool } from "../../../src/core/runner.ts";
import { inputJsonSchema } from "../../../src/core/schema.ts";
import type { ToolDef, ToolServices } from "../../../src/core/tool.ts";
import { CSV_TIMEOUT_MS } from "../../../src/sources/overheid/csv.ts";
import { cacheKey } from "../../../src/lib/cache-key.ts";
import { SOURCE } from "../../../src/sources/overheid/http.ts";
import { cutCount } from "../../../src/sources/overheid/handlers.ts";
import { source } from "../../../src/sources/overheid/index.ts";
import { SOCRATA_TIMEOUT_MS } from "../../../src/sources/overheid/socrata.ts";
import { nested } from "../../support/nested.ts";
import { expectParity } from "../../support/parity.ts";
import { json, runTest, text, world, type FetchCall, type Route, type TestOptions } from "../../support/effect.ts";

const FIX = join(import.meta.dirname, "..", "..", "fixtures", "overheid");
function fixture(name: string): string {
  return readFileSync(join(FIX, name), "utf8");
}
function fixtureJson(name: string): unknown {
  return JSON.parse(fixture(name));
}

type Obj = Record<string, unknown>;

const tools = new Map<string, ToolDef>(source.tools.map((t) => [t.name, t]));
function tool(name: string): ToolDef {
  const t = tools.get(name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
}

/** Backoff of 1 ms: the retry tests don't wait for real backoff. */
const fastRetry = Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), backoffMs: 1 });

/** Decode like the CLI, then run the handler. */
function callE(name: string, input: Obj = {}): Effect.Effect<Obj, unknown, ToolServices> {
  const t = tool(name);
  // the helpers in schema.ts build schemas without decoding services
  const decoded = Schema.decodeUnknownEffect(t.parameters)(input) as Effect.Effect<ToolDef["parameters"]["Type"], Schema.SchemaError>;
  return Effect.flatMap(decoded, (i) => t.handler(i) as Effect.Effect<Obj, unknown, ToolServices>).pipe(fastRetry);
}
/** The error a call fails with. */
function failsE(name: string, input: Obj): Effect.Effect<unknown, never, ToolServices> {
  // a call that succeeds is a test failure (a defect)
  return Effect.orDie(Effect.flip(callE(name, input)));
}
/** One call in a fresh world (temp cache, fake fetch over `route`). */
function call(name: string, input: Obj = {}, route?: Route): Promise<Obj> {
  return runTest(callE(name, input), route ? { route } : {});
}
function fails(name: string, input: Obj, route?: Route): Promise<Error> {
  return runTest(failsE(name, input), route ? { route } : {}) as Promise<Error>;
}
/** Several calls in one world (shared cache and recorded fetch calls). */
function session<A>(route: Route, effect: Effect.Effect<A, unknown, ToolServices>, o: TestOptions = {}): Promise<A> {
  return runTest(effect, { ...o, route });
}
function outcome(name: string, input: Obj, route: Route) {
  return runTest(runTool(tool(name), input, { decode: true, deadline: false, format: "json" }).pipe(fastRetry), { route });
}
function calls(): FetchCall[] {
  return world().calls;
}
function decodes(name: string, input: unknown): boolean {
  return Schema.decodeUnknownExit(tool(name).parameters as unknown as Schema.Decoder<unknown>)(input)._tag === "Success";
}

const PUBLIC = "https://93.184.216.34";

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
    expect(source.keys).toBeUndefined();
    expect(source.requiresEnv).toBeUndefined();
    for (const t of source.tools) {
      expect(t.readOnly).toBe(true);
      expect(t.name).toMatch(/^overheid_[a-z_]+$/);
      expect(t.description.length).toBeGreaterThan(100);
      const props = (inputJsonSchema(t.parameters).properties ?? {}) as Record<string, { description?: string }>;
      expect(Object.keys(props).sort()).toEqual(Object.keys(t.parameters.fields).sort());
      for (const [k, v] of Object.entries(props)) expect(v.description, `${t.name}.${k}`).toBeTruthy();
    }
    expect(tool("overheid_get").raw).toBe(true);
    expect(tool("overheid_ckan").raw).toBe(true);
  });
  test("schemas accept the documented examples and reject bad input", () => {
    const ok: [string, Obj][] = [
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
    for (const [name, input] of ok) expect(decodes(name, input), name).toBe(true);
    const bad: [string, Obj][] = [
      ["overheid_route", {}],
      ["overheid_search_datasets", { since: "1 januari" }],
      ["overheid_query", { dataset: "x", limit: 5000 }],
      ["overheid_query", { dataset: "x", bbox: [1, 2, 3] }],
      ["overheid_query", { dataset: "x", bbox: [1, 2, 3, Number.NaN] }],
      ["overheid_query", { dataset: "x", type: "sparql" }],
    ];
    for (const [name, input] of bad) expect(decodes(name, input), name).toBe(false);
  });
  test("since keeps 0.2.0's validation hint", async () => {
    const o = await outcome("overheid_search_datasets", { since: "2024" }, () => undefined);
    expect(o.isError).toBe(true);
    expect(o.text).toBe("invalid input:\n  since: use YYYY-MM-DD");
  });
  test.each(source.tools.map((t) => [t.name, t] as const))("%s: input schema parity with 0.2.0", (_name, t) => {
    expectParity(t);
  });
  test("tools/list bytes on the wire stay within the source's tool-size budget", async () => {
    const { names, bytes } = await wireToolsOf("overheid");
    expect(names).toEqual(source.tools.map((t) => t.name));
    expect(bytes).toBeLessThanOrEqual(BUDGETS.overheid as number);
  });
  /**
   * Every tool and whether one of its handler's code paths reaches overheid CSV (csv.ts, 120 s route) or Socrata
   * (socrata.ts, 90 s route): only overheid_query (query/schema dispatch → csv/csvSchema, socrata/socrataSchema).
   * route/search/dataset/overview/ckan only call CKAN, sources is the local registry, get is one 30 s GET.
   */
  const REACHES_CSV_OR_SOCRATA: Record<string, boolean> = {
    overheid_route: false,
    overheid_search_datasets: false,
    overheid_dataset: false,
    overheid_sources: false,
    overheid_query: true,
    overheid_catalog_overview: false,
    overheid_get: false,
    overheid_ckan: false,
  };
  test("deadline: 180 s exactly for the tools that reach CSV or Socrata, the default 60 s for the rest", () => {
    expect(Object.keys(REACHES_CSV_OR_SOCRATA).sort()).toEqual([...tools.keys()].sort());
    for (const t of source.tools) {
      if (REACHES_CSV_OR_SOCRATA[t.name]) expect(t.deadlineSeconds, t.name).toBe(180);
      else expect(t.deadlineSeconds, t.name).toBeUndefined();
    }
    expect(CSV_TIMEOUT_MS).toBe(120_000);
    expect(SOCRATA_TIMEOUT_MS).toBe(90_000);
  });
  test("overheid_query reaches both routes: a CSV download and a Socrata id", async () => {
    const csvRoute: Route = () => text("a,b\n1,x\n", 200, "text/csv");
    expect(await call("overheid_query", { dataset: `${PUBLIC}/f.csv` }, csvRoute)).toMatchObject({ type: "download", getoond: 1 });
    const rdw: Route = (u) => (u.hostname === "opendata.rdw.nl" ? json([{ a: "1" }]) : undefined);
    expect(await call("overheid_query", { dataset: "m9d7-ebf2" }, rdw)).toMatchObject({ type: "socrata", getoond: 1 });
  });
});

describe("catalog tools", () => {
  test("overheid_search_datasets: one call, uniform hits, facets, filters echoed", async () => {
    const route: Route = (u) => (u.pathname.endsWith("/package_search") ? json(fixtureJson("package-search.json")) : undefined);
    const r = await session(
      route,
      Effect.gen(function* () {
        const r = yield* callE("overheid_search_datasets", { query: "keuringen", formats: ["csv"], top: 5 });
        expect(calls()).toHaveLength(1);
        // second identical call is served from the cache
        yield* callE("overheid_search_datasets", { query: "keuringen", formats: ["csv"], top: 5 });
        expect(calls()).toHaveLength(1);
        return r;
      }),
    );
    const q = new URL(calls()[0]!.url).searchParams;
    expect(q.get("q")).toBe("keuringen");
    expect(q.get("rows")).toBe("25"); // a fixed page, sliced to top: every top shares one cache entry
    expect(q.get("fq")).toBe('res_format:("http://publications.europa.eu/resource/authority/file-type/CSV")');
    expect(q.get("fl")).toContain("res_url");
    expect(r).toMatchObject({ zoek: "keuringen", filters: { formaat: ["csv"] }, totaal: 3, zoekwijze: "alle woorden", getoond: 3 });
    expect(r.organisaties).toEqual({ "centraal-bureau-voor-de-statistiek": 2, "opendata-rdw-nl": 1 });
    const ds = r.datasets as Obj[];
    expect(new Set(ds.map((d) => Object.keys(d).join(","))).size).toBe(1);
    expect(ds[0]).toMatchObject({ naam: "83723ned-kerncijfers", bronId: "cbs", toegang: { type: "cbs-odata", tabel: "83723NED" } });
    expect(ds[1]).toMatchObject({ bronId: "rdw", hvd: true, toegang: { type: "socrata", endpoint: "https://opendata.rdw.nl/resource/vkij-7mwc.json" } });
    expect(ds[2]).toMatchObject({ niet_open: "niet publiek, status niet beschikbaar", bronId: null });
  });
  test("overheid_search_datasets without words or filters is an input error", async () => {
    expect(await fails("overheid_search_datasets", {})).toBeInstanceOf(ToolInputError);
    expect(calls()).toHaveLength(0);
  });
  test("overheid_route: registry + catalog + advice; retries without the year on a miss", async () => {
    const empty = { success: true, result: { count: 0, results: [], search_facets: {} } };
    const route: Route = (u) => {
      if (!u.pathname.endsWith("/package_search")) return undefined;
      return u.searchParams.get("q")?.includes("2024") ? json(empty) : json(fixtureJson("package-search.json"));
    };
    const r = await call("overheid_route", { question: "kerncijfers wijken 2024" }, route);
    const searches = calls().filter((c) => c.url.includes("/package_search"));
    expect(searches.map((c) => new URL(c.url).searchParams.get("q"))).toEqual(["kerncijfers wijken 2024", "kerncijfers wijken"]);
    expect(r.zoektermen).toEqual(["kerncijfers", "wijken", "2024"]);
    const bronnen = r.bronnen as Obj[];
    expect(bronnen[0]).toMatchObject({ id: "cbs", skill: "cbs-data", tools: "cbs_*" });
    expect((r.catalogus as Obj).zoekwijze).toBe("alle woorden");
    expect((r.advies as string[])[0]).toStartWith("Gedekt door skill cbs-data (tools cbs_*)");
    expect(r).not.toHaveProperty("niet_open");
  });
  test("overheid_dataset: full record, uniform resources, cleaned text", async () => {
    const route: Route = (u) =>
      u.pathname.endsWith("/package_show") && u.searchParams.get("id") === "test-laadpalen" ? json(fixtureJson("package-show-arcgis.json")) : undefined;
    const r = await call("overheid_dataset", { id: "https://data.overheid.nl/dataset/test-laadpalen?tab=x" }, route);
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
    const e = await fails("overheid_dataset", { id: "bestaat-niet" }, () => json({ success: false, error: { message: "Not found", __type: "Not Found Error" } }, 404));
    expect(e).toBeInstanceOf(ToolInputError);
    expect((e as ToolInputError).hint).toContain("overheid_search_datasets");
  });
  test("overheid_catalog_overview: a facet may have any name", async () => {
    const items = [{ name: "__proto__", count: 5 }, { name: "constructor", count: 3 }, { name: "cbs", count: 1 }];
    const facets = { organization: { items }, license_id: { items } };
    const r = (await call("overheid_catalog_overview", {}, () => json({ success: true, result: { count: 9, results: [], search_facets: facets } }))) as Record<string, unknown>;
    for (const k of ["organisaties", "licenties"]) expect(JSON.stringify(r[k]), k).toBe('{"__proto__":5,"constructor":3,"cbs":1}');
  });
  test("overheid_catalog_overview: facets with the same label are added up", async () => {
    const items = [{ name: "http://publications.europa.eu/resource/authority/file-type/WFS_SRVC", count: 7 }, { name: "CSV", count: 4 }, { name: "WFS", count: 2 }];
    const r = (await call("overheid_catalog_overview", {}, () => json({ success: true, result: { count: 13, results: [], search_facets: { res_format: { items } } } }))) as Record<string, unknown>;
    expect(r.formaten).toEqual({ WFS: 9, CSV: 4 });
  });
  test("overheid_catalog_overview: facets as name → count", async () => {
    const r = await call("overheid_catalog_overview", {}, () =>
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
    expect(r).toMatchObject({ totaal: 20827, organisaties: { b: 5, a: 1 }, formaten: { WFS: 7 }, licenties: { "CC-BY-4.0": 9 } });
    expect(Object.keys(r.organisaties as object)).toEqual(["b", "a"]);
  });
  test("overheid_ckan: read-only actions only, rows capped without fl", async () => {
    await session(
      () => json({ success: true, result: { count: 1, results: [] } }),
      Effect.gen(function* () {
        expect(yield* failsE("overheid_ckan", { action: "package_create", params: "name=x" })).toBeInstanceOf(ToolInputError);
        expect(yield* failsE("overheid_ckan", { action: "package_delete" })).toBeInstanceOf(ToolInputError);
        expect(calls()).toHaveLength(0);
        const r = yield* callE("overheid_ckan", { action: "package_search", params: "q=lucht&rows=500" });
        expect(new URL(calls()[0]!.url).searchParams.get("rows")).toBe("20");
        expect(r).toMatchObject({ result: { count: 1 } });
        yield* callE("overheid_ckan", { action: "package_search", params: "q=lucht&rows=500&fl=name" });
        expect(new URL(calls()[1]!.url).searchParams.get("rows")).toBe("500");
      }),
    );
  });
  test("overheid_ckan: CKAN validation errors become input errors", async () => {
    const e = await fails("overheid_ckan", { action: "package_search", params: "fq=((" }, () =>
      json({ success: false, error: { __type: "Search Query Error", message: "Search Query is invalid: bad fq" } }, 409),
    );
    expect(e).toBeInstanceOf(ToolInputError);
    expect(e.message).toContain("Search Query is invalid");
  });
  test("a stored catalog search past its TTL answers an upstream 503, with a stale line", async () => {
    let down = false;
    const route: Route = (u) => (down ? text("down", 503) : u.pathname.endsWith("/package_search") ? json(fixtureJson("package-search.json")) : undefined);
    const { first, second } = await session(
      route,
      Effect.gen(function* () {
        const input = { query: "keuringen", formats: ["csv"], top: 5 };
        const opts = { decode: true, deadline: false, format: "json" } as const;
        const first = yield* runTool(tool("overheid_search_datasets"), input, opts);
        // age the stored row: past the 1 h search TTL, within its 24 h fallback limit
        const store = yield* CacheStore;
        const key = cacheKey("ckan-package_search", calls()[0]!.url);
        const row = yield* store.get(SOURCE, key);
        expect(row).toBeDefined();
        const now = yield* Clock.currentTimeMillis;
        yield* store.put(SOURCE, { ...row!, body: row!.read()!, fetchedAt: now - 2 * 3_600_000, freshUntil: now - 3_600_000, staleUntil: now + 3_600_000 });
        down = true;
        const second = yield* runTool(tool("overheid_search_datasets"), input, opts);
        return { first, second };
      }).pipe(fastRetry),
    );
    expect(first.stale).toEqual([]);
    expect(second.isError).toBe(false);
    expect(second.text).toBe(first.text);
    expect(second.stale).toHaveLength(1);
    expect(second.stale[0]).toMatch(/^stale: overheid data from .*HTTP 503/);
    expect(calls().filter((c) => c.url.includes("/package_search"))).toHaveLength(4); // 1 + the failed try and its 2 retries
  });
  test("a stored row is read under the same cache key as before (ckan-<action>:<sha256 prefix>)", async () => {
    const url = "https://data.overheid.nl/data/api/3/action/package_show?id=x";
    const r = await session(
      () => undefined,
      Effect.gen(function* () {
        const store = yield* CacheStore;
        const now = yield* Clock.currentTimeMillis;
        const d = { name: "x", title: "X", resources: [] };
        yield* store.put(SOURCE, { key: cacheKey("ckan-package_show", url), body: JSON.stringify(d), fetchedAt: now, freshUntil: now + 3_600_000, staleUntil: now + 7_200_000 });
        return yield* callE("overheid_dataset", { id: "x" });
      }),
    );
    expect(r).toMatchObject({ naam: "x", titel: "X" });
    expect(calls()).toHaveLength(0);
  });
});

describe("registry tools", () => {
  test("overheid_sources: list, exact id, words, miss", async () => {
    const list = (await call("overheid_sources")) as unknown as Obj[];
    expect(list.length).toBeGreaterThanOrEqual(20);
    expect(new Set(list.map((b) => Object.keys(b).join(","))).size).toBe(1);
    const rdw = await call("overheid_sources", { query: "RDW" });
    expect(rdw).toMatchObject({ id: "rdw" });
    expect(Object.keys(rdw).filter((k) => k.startsWith("sleutel"))).toEqual([]); // key text lives in api.sleutel only
    const weer = (await call("overheid_sources", { query: "weer" })) as unknown as Obj[];
    expect(weer[0]).toMatchObject({ id: "knmi-klimatologie" });
    expect(await fails("overheid_sources", { query: "xyzzy" })).toBeInstanceOf(ToolInputError);
  });
});

describe("overheid_get: SSRF guard, no credentials", () => {
  test.each(["http://127.0.0.1:8080/admin", "http://169.254.169.254/latest/meta-data/", "http://[::1]/x", "http://localhost/x", "http://10.0.0.5/x"])(
    "refuses %s without fetching",
    async (url) => {
      const e = await fails("overheid_get", { url }, () => json({}));
      expect(e).toBeInstanceOf(UpstreamError);
      expect(e.message).toMatch(/not public|non-public/);
      expect(calls()).toHaveLength(0);
    },
  );
  test.each(["file:///etc/passwd", "ftp://example.org/x", "gopher://x"])("refuses %s as input error", async (url) => {
    expect(await fails("overheid_get", { url }, () => json({}))).toBeInstanceOf(ToolInputError);
    expect(calls()).toHaveLength(0);
  });
  test("a redirect to a private address is refused", async () => {
    const e = await fails("overheid_get", { url: `${PUBLIC}/redirect` }, (u) =>
      u.hostname === "93.184.216.34" ? new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } }) : json({ leak: true }),
    );
    expect(e).toBeInstanceOf(UpstreamError);
    expect(calls().map((c) => c.url)).toEqual([`${PUBLIC}/redirect`]);
  });
  test("an error status: an OGC report shows its text, another XML body its start", async () => {
    const answers = (body: string) => () => new Response(body, { status: 400, statusText: "Bad Request" });
    const report = '<ows:ExceptionReport xmlns:ows="http://www.opengis.net/ows/1.1"><ows:Exception><ows:ExceptionText>No such layer</ows:ExceptionText></ows:Exception></ows:ExceptionReport>';
    expect((await fails("overheid_get", { url: `${PUBLIC}/wfs` }, answers(report))).message).toBe("400 Bad Request: No such layer");
    expect((await fails("overheid_get", { url: `${PUBLIC}/feed` }, answers("<error>No\n such feed</error>"))).message).toBe("400 Bad Request: <error>No such feed</error>");
  });
  test("GET only, no credentials; JSON rows made uniform", async () => {
    const r = await call("overheid_get", { url: `${PUBLIC}/api?x=1` }, () => json([{ a: "1" }, { b: "2" }]));
    expect(r).toEqual([
      { a: "1", b: null },
      { a: null, b: "2" },
    ] as never);
    expect(calls()[0]!.method).toBe("GET");
    expect(calls()[0]!.body).toBeUndefined();
    expect(Object.keys(calls()[0]!.headers).sort()).toEqual(["accept", "user-agent"]);
  });
  test("JSON rows with very many different fields come back as they are", async () => {
    const rows = Array.from({ length: 1000 }, (_, i) => ({ [`k${i}`]: i }));
    expect(await call("overheid_get", { url: `${PUBLIC}/api` }, () => json(rows))).toEqual(rows as never);
  });
  test("a body makes it a POST: JSON body as application/json, no credentials", async () => {
    const body = '{"LocatieLijst":[{"Code":"hoekvanholland"}]}';
    const r = await call("overheid_get", { url: `${PUBLIC}/query`, body }, () => json({ ok: true }));
    expect(r).toEqual({ ok: true });
    expect(calls()[0]!.method).toBe("POST");
    expect(calls()[0]!.body).toBe(body);
    expect(calls()[0]!.headers["content-type"]).toBe("application/json");
    expect(Object.keys(calls()[0]!.headers).sort()).toEqual(["accept", "content-type", "user-agent"]);
  });
  test.each([["GET", undefined], ["POST", "{}"]])("%s: a server that has no JSON there gives its text, one that has both gives JSON", async (_method, body) => {
    /** Content negotiation: the preferred type first, 406 when nothing fits (as www.dinodata.nl and www.dinoloket.nl do). */
    const negotiating: Route = (u, c) => {
      const ranges = (c?.headers.accept ?? "").split(",").map((r) => r.trim());
      if (u.pathname === "/both" && ranges[0] === "application/json") return json({ ok: true });
      return ranges.some((r) => r.startsWith("*/*")) ? text("a;b\n1;2\n", 200, "text/csv") : text("Not Acceptable", 406);
    };
    const input = (path: string) => ({ url: `${PUBLIC}${path}`, ...(body === undefined ? {} : { body }) });
    expect(await call("overheid_get", input("/csv"), negotiating)).toMatchObject({ status: 200, contentType: "text/csv", tekst: "a;b\n1;2\n" });
    expect(await call("overheid_get", input("/both"), negotiating)).toEqual({ ok: true });
  });
  test("a body that is not JSON is sent as a form", async () => {
    await call("overheid_get", { url: `${PUBLIC}/query`, body: "q=water&rows=5" }, () => json({}));
    expect(calls()[0]!.method).toBe("POST");
    expect(calls()[0]!.headers["content-type"]).toBe("application/x-www-form-urlencoded");
  });
  test("a POST is not retried (a generic endpoint may not be idempotent); a GET is", async () => {
    const post = await fails("overheid_get", { url: `${PUBLIC}/query`, body: "{}" }, () => text("busy", 503));
    expect(post).toBeInstanceOf(UpstreamError);
    expect(calls()).toHaveLength(1);
    await fails("overheid_get", { url: `${PUBLIC}/query` }, () => text("busy", 503));
    expect(calls().length).toBeGreaterThan(1);
  });
  test("a POST to a private address is refused like a GET", async () => {
    const e = await fails("overheid_get", { url: "http://169.254.169.254/latest", body: "{}" }, () => json({}));
    expect(e).toBeInstanceOf(UpstreamError);
    expect(calls()).toHaveLength(0);
  });
  test("argument limits: url 8 000, body 16 000", () => {
    expect(tool("overheid_get").argLimits).toEqual({ url: 8000, body: 16000 });
  });
  test("text answers are returned cut; oversized JSON is refused", async () => {
    const route: Route = (u) =>
      u.pathname === "/xml" ? text(`<r>${"x".repeat(150_000)}</r>`, 200, "application/xml") : json({ big: "y".repeat(600 * 1024) });
    const t = await call("overheid_get", { url: `${PUBLIC}/xml` }, route);
    expect(t).toMatchObject({ status: 200, contentType: "application/xml", afgekapt: true });
    expect((t.tekst as string).length).toBe(100_000);
    expect(await fails("overheid_get", { url: `${PUBLIC}/big.json` }, route)).toBeInstanceOf(ToolInputError);
  });
  test("the 512 KB cap: the refusal names the CLI's --full with a file; --full (fullOutput) returns it whole", async () => {
    const big = { big: "y".repeat(600 * 1024) };
    const e = await fails("overheid_get", { url: `${PUBLIC}/big.json`, body: "{}" }, () => json(big));
    expect(e).toBeInstanceOf(ToolInputError);
    const hint = (e as ToolInputError).hint ?? "";
    expect(hint).toContain("--full");
    expect(hint).toContain("> /tmp/");
    expect(hint).toContain("--body");
    const r = await runTest(callE("overheid_get", { url: `${PUBLIC}/big.json` }), { route: () => json(big), fullOutput: true });
    expect((r.big as string).length).toBe(600 * 1024);
    const t = await runTest(callE("overheid_get", { url: `${PUBLIC}/xml` }), { route: () => text(`<r>${"x".repeat(150_000)}</r>`, 200, "application/xml"), fullOutput: true });
    expect(t.afgekapt).toBeUndefined();
    expect((t.tekst as string).length).toBe(150_007);
  });
  test("a body over 512 KB is cut at 512 KB without reading the rest", async () => {
    let pulled = 0;
    const route: Route = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(c) {
            pulled++;
            c.enqueue(new TextEncoder().encode("x".repeat(64 * 1024)));
          },
        }),
        { headers: { "content-type": "text/plain" } },
      );
    const t = await call("overheid_get", { url: `${PUBLIC}/endless` }, route);
    expect(t).toMatchObject({ afgekapt: true });
    expect(pulled).toBeLessThan(20);
  });
  test("401 from a non-keyed host has no key hint; upstream errors become isError results", async () => {
    const res = await outcome("overheid_get", { url: `${PUBLIC}/x` }, () => text("nope", 401));
    expect(res.isError).toBe(true);
    expect(res.text).toContain("HTTP 401");
    expect(res.text).not.toContain("personal key");
  });
});

describe("overheid_query", () => {
  function rdwRoute(rows: unknown): Route {
    return (u) => (u.hostname === "opendata.rdw.nl" ? json(rows) : undefined);
  }
  test("Socrata via RDW 4x4 id: SoQL server-side, no app token, uniform rows", async () => {
    const r = await call(
      "overheid_query",
      { dataset: "m9d7-ebf2", filter: ["merk=TESLA"], select: ["kenteken", "merk"], limit: 2 },
      rdwRoute([{ kenteken: "AB123C", merk: "TESLA" }, { kenteken: "XY999Z" }]),
    );
    expect(calls()).toHaveLength(1);
    expect(calls()[0]!.headers["x-app-token"]).toBeUndefined();
    const q = new URL(calls()[0]!.url).searchParams;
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
    const g = await call("overheid_query", { dataset: "m9d7-ebf2", group: ["merk"], limit: 2 }, rdwRoute([{ merk: "KIA", aantal: "75127" }, { merk: "208", aantal: "3" }]));
    expect(g.rijen).toEqual([
      { merk: "KIA", aantal: 75127 },
      { merk: "208", aantal: 3 }, // text column stays text
    ]);
    expect(calls()[0]!.headers["x-app-token"]).toBeUndefined();
    const c = await call("overheid_query", { dataset: "m9d7-ebf2", count: true }, rdwRoute([{ aantal: "16914126" }]));
    expect(c).toMatchObject({ totaal: 16914126, getoond: 0, rijen: [] });
  });
  test("Socrata: an answer that is not a row list is an upstream error", async () => {
    expect(await fails("overheid_query", { dataset: "m9d7-ebf2" }, rdwRoute({ error: true }))).toBeInstanceOf(UpstreamError);
  });
  test("ArcGIS via catalog: service → layer → paged query, public-only endpoint", async () => {
    const r = await call(
      "overheid_query",
      { dataset: "test-laadpalen", filter: ["charging_points>=1", "street~laan"], select: ["street", "charging_points"], limit: 3 },
      (u) => {
        if (u.pathname.endsWith("/package_show")) return json(fixtureJson("package-show-arcgis.json"));
        if (u.pathname.endsWith("/FeatureServer")) return json({ layers: [{ id: 0, name: "laadpalen_preferred_locations" }] });
        if (u.pathname.endsWith("/FeatureServer/0")) return json(fixtureJson("arcgis-layer.json"));
        if (u.pathname.endsWith("/FeatureServer/0/query")) {
          const off = Number(u.searchParams.get("resultOffset"));
          const feats = [{ attributes: { street: `s${off}`, charging_points: 2 } }, { attributes: { street: `s${off + 1}`, charging_points: 1 } }];
          return json({ features: feats, exceededTransferLimit: off === 0 });
        }
        return undefined;
      },
    );
    const queries = calls().filter((c) => c.url.includes("/query?"));
    expect(queries).toHaveLength(2); // page size = maxRecordCount 2
    const q = new URL(queries[0]!.url).searchParams;
    expect(q.get("where")).toBe("charging_points >= 1 AND UPPER(street) LIKE '%LAAN%'");
    expect(q.get("outFields")).toBe("street,charging_points,OBJECTID"); // the OID detects a server that ignores resultOffset
    expect(new URL(queries[1]!.url).searchParams.get("resultRecordCount")).toBe("1");
    expect(r).toMatchObject({ dataset: "test-laadpalen", titel: "Laadpalen (test)", type: "arcgis", laag: "laadpalen_preferred_locations", getoond: 3 });
    for (const c of calls()) expect(c.headers["x-app-token"]).toBeUndefined();
  });
  test("ArcGIS schema and group (outStatistics)", async () => {
    const route: Route = (u) => {
      if (u.pathname.endsWith("/FeatureServer/0")) return json(fixtureJson("arcgis-layer.json"));
      if (u.pathname.endsWith("/query")) {
        const stats = JSON.parse(u.searchParams.get("outStatistics") ?? "[]") as { onStatisticField: string }[];
        expect(stats[0]!.onStatisticField).toBe("OBJECTID");
        expect(u.searchParams.get("groupByFieldsForStatistics")).toBe("city");
        return json({ features: [{ attributes: { city: "Hilversum", aantal: 12 } }] });
      }
      return undefined;
    };
    const ep = `${PUBLIC}/arcgis/rest/services/L/FeatureServer/0`;
    const s = await call("overheid_query", { dataset: ep, type: "arcgis", schema: true }, route);
    expect(s).toMatchObject({ naam: "laadpalen_preferred_locations", maxRecordCount: 2 });
    expect((s.velden as unknown[])[1]).toEqual({ veld: "street", type: "string", titel: "Straat" });
    const g = await call("overheid_query", { dataset: ep, group: ["city"] }, route);
    expect(g.rijen).toEqual([{ city: "Hilversum", aantal: 12 }]);
  });
  test("ArcGIS errors in a 200 answer: 400 is an input error", async () => {
    const e = await fails("overheid_query", { dataset: `${PUBLIC}/arcgis/rest/services/L/FeatureServer/0`, filter: ["foo=1"] }, (u) =>
      u.pathname.endsWith("/query") ? json({ error: { code: 400, message: "Invalid field", details: ["foo"] } }) : json(fixtureJson("arcgis-layer.json")),
    );
    expect(e).toBeInstanceOf(ToolInputError);
    expect(e.message).toContain("Invalid field foo");
  });
  test("ArcGIS errors in a 200 answer: other codes are upstream errors", async () => {
    const e = await fails("overheid_query", { dataset: `${PUBLIC}/arcgis/rest/services/L/FeatureServer/0` }, (u) =>
      u.pathname.endsWith("/query") ? json({ error: { code: 500, message: "Boom" } }) : json(fixtureJson("arcgis-layer.json")),
    );
    expect(e).toBeInstanceOf(UpstreamError);
    expect(e.message).toContain("ArcGIS: Boom");
  });
  test("OGC API: CQL2 server-side on queryables, local filter + count over pages, next links public-only", async () => {
    const base = `${PUBLIC}/kadaster/bg/ogc/v1`;
    const r = await call(
      "overheid_query",
      { dataset: `${base}/collections/gemeentegebied`, type: "ogc-api", filter: ["ligt_in_provincie_naam=Utrecht", "code>=0340"], count: true },
      (u) => {
        const p = u.pathname;
        if (p.endsWith("/conformance"))
          return json({
            conformsTo: [
              "http://www.opengis.net/spec/ogcapi-features-3/1.0/conf/filter",
              "http://www.opengis.net/spec/cql2/1.0/conf/cql2-text",
              "http://www.opengis.net/spec/cql2/1.0/conf/case-insensitive-comparison",
            ],
          });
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
      },
    );
    const first = calls().find((c) => c.url.includes("/items?"))!;
    const q = new URL(first.url).searchParams;
    expect(q.get("filter")).toBe("ligt_in_provincie_naam = 'Utrecht'");
    expect(q.get("filter-lang")).toBe("cql2-text");
    expect(q.get("limit")).toBe("1000");
    expect(calls().filter((c) => c.url.includes("/items?"))).toHaveLength(2);
    expect(r).toMatchObject({ type: "ogc-api", laag: "gemeentegebied", totaal: 2, rijen: [] });
  });
  test("OGC API: a `next` link pointing at a private host is refused", async () => {
    const base = `${PUBLIC}/x/ogc/v1`;
    const e = await fails("overheid_query", { dataset: `${base}/collections/c`, type: "ogc-api", order: "a" }, (u) => {
      if (u.pathname.endsWith("/conformance")) return json({ conformsTo: [] });
      if (u.pathname.endsWith("/items")) return json({ features: [{ id: 1, properties: { a: 1 } }], links: [{ rel: "next", href: "http://169.254.169.254/latest" }] });
      return undefined;
    });
    expect(e).toBeInstanceOf(UpstreamError);
    expect(calls().some((c) => c.url.includes("169.254"))).toBe(false);
  });
  test("OGC API: several collections without `layer` → input error listing them", async () => {
    const e = await fails("overheid_query", { dataset: `${PUBLIC}/x/ogc/v1`, type: "ogc-api" }, (u) =>
      u.pathname.endsWith("/collections") ? json({ collections: [{ id: "gemeentegebied" }, { id: "provinciegebied" }] }) : undefined,
    );
    expect(e).toBeInstanceOf(ToolInputError);
    expect((e as ToolInputError).hint).toContain("gemeentegebied, provinciegebied");
  });
  test("OGC API: a local filter on a field on no feature is an input error with the fields", async () => {
    const route: Route = (u) => {
      if (u.pathname.endsWith("/conformance")) return json({ conformsTo: [] });
      if (u.pathname.endsWith("/items")) return json({ features: [{ id: 1, properties: { a: 1 } }], links: [] });
      return undefined;
    };
    const e = await fails("overheid_query", { dataset: `${PUBLIC}/x/ogc/v1/collections/c`, type: "ogc-api", filter: ["nope>1"] }, route);
    expect(e.message).toContain("unknown field 'nope'");
    expect((e as ToolInputError).hint).toContain("id, a");
  });
  test("WFS: feature type from capabilities, FES filter, count via resultType=hits", async () => {
    const route: Route = (u) => {
      const req = u.searchParams.get("request");
      if (req === "GetCapabilities") return text(fixture("wfs-capabilities.xml"), 200, "application/xml");
      if (req === "GetFeature" && u.searchParams.get("resultType") === "hits")
        return text('<wfs:FeatureCollection numberMatched="26" numberReturned="0"/>', 200, "application/xml");
      if (req === "GetFeature") return json({ features: [{ id: "g.1", properties: { naam: "Utrecht", code: "0344" } }], numberMatched: 1 });
      return undefined;
    };
    const ep = `${PUBLIC}/kadaster/bg/wfs/v1_0?request=GetCapabilities&service=WFS`;
    const { c, rows } = await session(
      route,
      Effect.gen(function* () {
        const c = yield* callE("overheid_query", { dataset: ep, type: "wfs", layer: "Gemeentegebied", filter: ["ligtInProvincieNaam=Utrecht"], count: true });
        const hits = new URL(calls()[1]!.url).searchParams;
        expect(hits.get("filter")).toContain("<fes:PropertyIsEqualTo><fes:ValueReference>ligtInProvincieNaam</fes:ValueReference>");
        const rows = yield* callE("overheid_query", { dataset: ep, type: "wfs", layer: "gemeentegebied", select: ["naam"], limit: 5, offset: 10 });
        return { c, rows };
      }),
    );
    expect(c).toMatchObject({ laag: "bestuurlijkegebieden:Gemeentegebied", totaal: 26 });
    const page = new URL(calls()[calls().length - 1]!.url).searchParams;
    expect(page.get("startIndex")).toBe("10");
    expect(page.get("count")).toBe("5");
    expect(rows).toMatchObject({ totaal: 1, rijen: [{ naam: "Utrecht" }] });
    expect(calls().filter((x) => x.url.includes("GetCapabilities"))).toHaveLength(1); // capabilities cached
  });
  test("CSV via catalog resource: streamed, BOM/CRLF/quotes, client-side filter + order", async () => {
    const route: Route = (u) => {
      if (u.pathname.endsWith("/package_show")) return json(fixtureJson("package-show-csv.json"));
      if (u.pathname.endsWith("instroom-2024.csv")) return text(fixture("instroom.csv"), 200, "text/csv");
      return undefined;
    };
    const r = await call(
      "overheid_query",
      {
        dataset: "test-instroom",
        resource: "2024",
        filter: ["Totaal van=Jaar", "Land van herkomst"], // a value the CLI split on its comma
        order: "Aantal ontvangen in opvang desc",
        limit: 2,
      },
      route,
    );
    expect(r).toMatchObject({ type: "download", totaal: 4, getoond: 2 });
    expect((r.rijen as Obj[]).map((x) => x["Land van herkomst"])).toEqual(["Syrie", "Syrie"]);
    const g = await call("overheid_query", { dataset: "test-instroom", resource: "2", group: ["Jaar"], agg: "sum:Aantal ontvangen in opvang" }, route);
    expect(g.rijen).toEqual([
      { Jaar: "2024", "sum_Aantal ontvangen in opvang": 30730 },
      { Jaar: "2023", "sum_Aantal ontvangen in opvang": 20000 },
    ]);
    const quoted = await call("overheid_query", { dataset: "test-instroom", resource: "2", filter: ["Land van herkomst~noord"] }, route);
    expect((quoted.rijen as Obj[])[0]!["Land van herkomst"]).toBe("Eritrea\nnoord");
  });
  test("CSV: stops reading early when the answer is complete (no total then)", async () => {
    const lines = ["a,b"];
    for (let i = 0; i < 50_000; i++) lines.push(`${i},x`);
    const route: Route = () => text(lines.join("\n"), 200, "text/csv");
    const r = await call("overheid_query", { dataset: `${PUBLIC}/big.csv`, limit: 3 }, route);
    expect(r.getoond).toBe(3);
    expect(r).not.toHaveProperty("totaal");
    const s = await call("overheid_query", { dataset: `${PUBLIC}/big.csv`, schema: true }, route);
    expect(s.velden).toEqual([
      { veld: "a", voorbeeld: "0" },
      { veld: "b", voorbeeld: "x" },
    ]);
  });
  test("CSV: a stray quote in an unquoted field does not swallow rows", async () => {
    const body = '__ID__;naam;maat\n1;buis;5" pijp\n2;a;b\n3;c;d\n4;klep;3" klep\n5;x;y'.replace("__ID__", "id");
    const r = await call("overheid_query", { dataset: `${PUBLIC}/q.csv` }, () => text(body, 200, "text/csv"));
    expect(r).toMatchObject({ totaal: 5, getoond: 5 });
    expect((r.rijen as Obj[])[0]).toMatchObject({ maat: '5" pijp' });
  });
  test("CSV: an unterminated quoted field returns the rows so far plus a note", async () => {
    const body = `a;b\n1;x\n2;y\n3;"never closed\n${"zzzzzzzzzzzzzzzz\n".repeat(300_000)}`;
    const r = await call("overheid_query", { dataset: `${PUBLIC}/u.csv` }, () => text(body, 200, "text/csv"));
    expect(r.getoond).toBe(2);
    expect(JSON.stringify(r.let)).toContain("afsluitend aanhalingsteken");
    expect(r).not.toHaveProperty("totaal");
  });
  test("CSV: an unknown field in a filter is an input error, not an internal error", async () => {
    const e = await fails("overheid_query", { dataset: `${PUBLIC}/f.csv`, filter: ["nope=1"] }, () => text("a,b\n1,x\n", 200, "text/csv"));
    expect(e).toBeInstanceOf(ToolInputError);
    expect(e.message).toContain("nope");
  });
  test("CSV: an HTML landing page is an input error", async () => {
    expect(await fails("overheid_query", { dataset: `${PUBLIC}/file.csv` }, () => text("<html></html>", 200, "text/html"))).toBeInstanceOf(ToolInputError);
  });
  test("refusals: sibling-covered dataset, non-queryable access, unknown resource, private or non-http URL", async () => {
    const route: Route = (u) => {
      if (u.searchParams.get("id") === "5251-geregistreerde-misdrijven") return json(fixtureJson("package-show-politie.json"));
      if (u.searchParams.get("id") === "test-instroom") return json(fixtureJson("package-show-csv.json"));
      return undefined;
    };
    await session(
      route,
      Effect.gen(function* () {
        const sib = (yield* failsE("overheid_query", { dataset: "5251-geregistreerde-misdrijven" })) as ToolInputError;
        expect(sib).toBeInstanceOf(ToolInputError);
        expect(sib.message).toContain("politie-data");
        expect(sib.hint).toContain("politie_* tools (table 47022NED)");
        const pdf = (yield* failsE("overheid_query", { dataset: "test-instroom", resource: "toelichting" })) as ToolInputError;
        expect(pdf).toBeInstanceOf(ToolInputError);
        expect(pdf.hint).toContain("1=Instroom 2023 (CSV)");
        const none = (yield* failsE("overheid_query", { dataset: "test-instroom", resource: "2030" })) as ToolInputError;
        expect(none.hint).toContain("Resources:");
        const n = calls().length;
        expect(yield* failsE("overheid_query", { dataset: "http://127.0.0.1/x.csv" })).toBeInstanceOf(UpstreamError);
        expect(yield* failsE("overheid_query", { dataset: "http://169.254.169.254/latest", type: "arcgis" })).toBeInstanceOf(UpstreamError);
        expect(yield* failsE("overheid_query", { dataset: "file:///etc/passwd" })).toBeInstanceOf(ToolInputError);
        expect(calls().length).toBe(n);
      }),
    );
  });
  test("bad filter/agg are input errors before any request", async () => {
    await session(
      () => json([]),
      Effect.gen(function* () {
        expect(yield* failsE("overheid_query", { dataset: "m9d7-ebf2", filter: ["merk"] })).toBeInstanceOf(ToolInputError);
        expect(yield* failsE("overheid_query", { dataset: "m9d7-ebf2", agg: "sum" })).toBeInstanceOf(ToolInputError);
      }),
    );
    expect(calls()).toHaveLength(0);
  });
  test("an upstream 5xx becomes an isError result after retries", async () => {
    const res = await outcome("overheid_query", { dataset: "m9d7-ebf2", limit: 1 }, () => text("down", 503));
    expect(res.isError).toBe(true);
    expect(res.text).toContain("HTTP 503");
    expect(calls().length).toBe(2); // Socrata: 1 retry (long scans must not be repeated 4×)
  });
});

describe("overheid_query: bbox, paging, totals, filters per protocol", () => {
  const ARC = `${PUBLIC}/arcgis/rest/services/L/FeatureServer/0`;
  const OGC = `${PUBLIC}/x/ogc/v1`;
  function q(c: FetchCall): URLSearchParams {
    return new URL(c.url).searchParams;
  }
  /** OGC server without Part 3 (no CQL2): equality on a declared name (queryables) goes out as a query parameter. */
  function ogcRoute(items: (u: URL) => unknown, conformance: unknown = { conformsTo: [] }): Route {
    return (u) => {
      if (u.pathname.endsWith("/conformance")) return json(conformance);
      if (u.pathname.endsWith("/queryables")) return json({ properties: { naam: { type: "string" }, limit: { type: "string" } } });
      if (u.pathname.endsWith("/items")) return json(items(u));
      return undefined;
    };
  }
  function feats(ids: number[], props: (n: number) => Obj = (n) => ({ n })) {
    return ids.map((n) => ({ type: "Feature", id: n, properties: props(n), geometry: null }));
  }

  test("ArcGIS: bbox also limits count and group (not only row pages)", async () => {
    const route: Route = (u) => {
      if (u.pathname.endsWith("/FeatureServer/0")) return json(fixtureJson("arcgis-layer.json"));
      if (u.pathname.endsWith("/query"))
        return u.searchParams.has("outStatistics") ? json({ features: [{ attributes: { city: "X", aantal: 1 } }] }) : json({ count: 42 });
      return undefined;
    };
    const c = await session(
      route,
      Effect.gen(function* () {
        const c = yield* callE("overheid_query", { dataset: ARC, type: "arcgis", count: true, bbox: [5, 52, 5.1, 52.1] });
        yield* callE("overheid_query", { dataset: ARC, type: "arcgis", group: ["city"], bbox: [5, 52, 5.1, 52.1] });
        return c;
      }),
    );
    expect(c.totaal).toBe(42);
    const qs = calls().filter((x) => x.url.includes("/query?")).map(q);
    expect(qs).toHaveLength(2);
    for (const p of qs) {
      expect(p.get("geometry")).toBe("5,52,5.1,52.1");
      expect(p.get("geometryType")).toBe("esriGeometryEnvelope");
      expect(p.get("inSR")).toBe("4326");
      expect(p.get("spatialRel")).toBe("esriSpatialRelIntersects");
    }
  });
  test("ArcGIS: a server that ignores resultOffset gives no duplicate rows; the OID rides along for select and is dropped", async () => {
    const r = await call("overheid_query", { dataset: ARC, type: "arcgis", select: ["street"], limit: 6 }, (u) => {
      if (u.pathname.endsWith("/FeatureServer/0")) return json(fixtureJson("arcgis-layer.json")); // maxRecordCount 2
      if (u.pathname.endsWith("/query"))
        return json({ features: [{ attributes: { OBJECTID: 1, street: "a" } }, { attributes: { OBJECTID: 2, street: "b" } }], exceededTransferLimit: true });
      return undefined;
    });
    const qs = calls().filter((x) => x.url.includes("/query?"));
    expect(qs).toHaveLength(2); // the second page repeats the first: stop
    expect(q(qs[0]!).get("outFields")).toBe("street,OBJECTID");
    expect(r.rijen).toEqual([{ street: "a" }, { street: "b" }]);
    expect((r.let as string[]).join(" ")).toContain("resultOffset");
  });
  test("ArcGIS: pages that overlap (unstable sort) only lose the duplicates, paging goes on", async () => {
    const r = await call("overheid_query", { dataset: ARC, type: "arcgis", limit: 5 }, (u) => {
      if (u.pathname.endsWith("/FeatureServer/0")) return json(fixtureJson("arcgis-layer.json")); // maxRecordCount 2
      if (u.pathname.endsWith("/query")) {
        const off = Number(u.searchParams.get("resultOffset"));
        const ids = off === 0 ? [1, 2] : off === 2 ? [2, 3] : [4];
        return json({ features: ids.map((id) => ({ attributes: { OBJECTID: id } })), exceededTransferLimit: off < 4 });
      }
      return undefined;
    });
    expect((r.rijen as { OBJECTID: number }[]).map((x) => x.OBJECTID)).toEqual([1, 2, 3, 4]);
    expect(r).not.toHaveProperty("let");
  });
  test("ArcGIS: supportsPagination false → one request, offset refused", async () => {
    const layer = { ...(fixtureJson("arcgis-layer.json") as object), advancedQueryCapabilities: { supportsPagination: false } };
    const route: Route = (u) => {
      if (u.pathname.endsWith("/FeatureServer/0")) return json(layer);
      if (u.pathname.endsWith("/query"))
        return json({ features: [{ attributes: { OBJECTID: 1, street: "a" } }, { attributes: { OBJECTID: 2, street: "b" } }], exceededTransferLimit: true });
      return undefined;
    };
    const r = await call("overheid_query", { dataset: ARC, type: "arcgis", limit: 6 }, route);
    expect(calls().filter((x) => x.url.includes("/query?"))).toHaveLength(1);
    expect(r.getoond).toBe(2);
    expect((r.let as string[]).join(" ")).toContain("paging");
    expect(await fails("overheid_query", { dataset: ARC, type: "arcgis", offset: 2 }, route)).toBeInstanceOf(ToolInputError);
  });
  test("OGC API: offset + limit over the scan cap is refused before any request", async () => {
    const e = await fails("overheid_query", { dataset: `${OGC}/collections/c`, type: "ogc-api", offset: 50_000, limit: 1 }, ogcRoute(() => ({ features: [] })));
    expect(e).toBeInstanceOf(ToolInputError);
    expect((e as ToolInputError).hint).toMatch(/filter|bbox/);
    expect(calls()).toHaveLength(0);
  });
  test("OGC API and WFS: order is applied to GeoJSON features (geo: true)", async () => {
    const route = ogcRoute(() => ({ type: "FeatureCollection", features: feats([3, 1, 2]), links: [] }));
    const asc = await call("overheid_query", { dataset: `${OGC}/collections/c`, type: "ogc-api", order: "n", geo: true, limit: 3 }, route);
    expect((asc.features as { id: number }[]).map((f) => f.id)).toEqual([1, 2, 3]);
    const desc = await call("overheid_query", { dataset: `${OGC}/collections/c`, type: "ogc-api", order: "n desc", geo: true, limit: 2 }, route);
    expect((desc.features as { id: number }[]).map((f) => f.id)).toEqual([3, 2]);
    const w = await call("overheid_query", { dataset: `${PUBLIC}/wfs`, type: "wfs", layer: "gemeentegebied", order: "n", geo: true, limit: 3 }, (u) => {
      const req = u.searchParams.get("request");
      if (req === "GetCapabilities") return text(fixture("wfs-capabilities.xml"), 200, "application/xml");
      if (req === "GetFeature") return json({ features: feats([3, 1, 2]) });
      return undefined;
    });
    expect((w.features as { id: number }[]).map((f) => f.id)).toEqual([1, 2, 3]);
  });
  test("a cut by the output budget shows N van <totaal>; the GeoJSON form has getoond", async () => {
    const fat = (n: number) => ({ n, blob: "x".repeat(2000) });
    const ids = Array.from({ length: 400 }, (_, i) => i); // ~800 KB: over the 250 KB budget
    const server = ogcRoute(() => ({ features: feats(ids, fat), numberMatched: 5000, links: [] }));
    const rows = await call("overheid_query", { dataset: `${OGC}/collections/c`, type: "ogc-api", limit: 400 }, server);
    expect(rows.totaal).toBe(5000);
    expect((rows.let as string[]).join(" ")).toMatch(new RegExp(`uitvoer ingekort tot ${rows.getoond} van 5000 rijen`));
    const geo = await call("overheid_query", { dataset: `${OGC}/collections/c`, type: "ogc-api", geo: true, limit: 400 }, server);
    expect(geo.getoond).toBe((geo.features as unknown[]).length);
    expect(geo.getoond).toBeLessThan(400);
    expect((geo.let as string[]).join(" ")).toMatch(new RegExp(`uitvoer ingekort tot ${geo.getoond} van 5000 features`));
    expect(Object.keys(geo).indexOf("getoond")).toBeLessThan(Object.keys(geo).indexOf("features"));
  });
  test("a cut without a known total keeps the plain wording", async () => {
    const fat = (n: number) => ({ n, blob: "x".repeat(2000) });
    const r = await call("overheid_query", { dataset: `${OGC}/collections/c`, type: "ogc-api", limit: 400 }, ogcRoute(() => ({ features: feats(Array.from({ length: 400 }, (_, i) => i), fat), links: [] })));
    expect(r.totaal).toBeUndefined();
    expect((r.let as string[]).join(" ")).toMatch(new RegExp(`uitvoer ingekort tot ${r.getoond} rijen \\(~250 KB\\)`));
  });
  test.each([
    [12, { totaal: 5000 }, "12 van 5000"],
    [12, { totaalMinimaal: 10_000 }, "12 van minstens 10000"],
    [12, { totaal: 0 }, "12 van 0"],
    [12, {}, "12"],
  ])("cutCount(%d, %j) = %s", (n, r, want) => {
    expect(cutCount(n, r)).toBe(want);
  });
  test("OGC API: a count that hits the 10 000 scan cap is a minimum, not a total", async () => {
    let page = 0;
    const r = await call(
      "overheid_query",
      { dataset: `${OGC}/collections/c`, type: "ogc-api", count: true },
      ogcRoute(() => {
        page++;
        return { features: feats(Array.from({ length: 1000 }, (_, i) => page * 1000 + i)), links: [{ rel: "next", href: `${OGC}/collections/c/items?f=json&p=${page}` }] };
      }),
    );
    expect(r.totaal).toBeUndefined();
    expect(r.totaalMinimaal).toBe(10_000);
    expect((r.let as string[]).join(" ")).toContain("10000");
  });
  test("OGC API geo: the server's numberMatched is not reported when features were filtered locally", async () => {
    const r = await call("overheid_query", { dataset: `${OGC}/collections/c`, type: "ogc-api", filter: ["n>2"], geo: true }, ogcRoute(() => ({ features: feats([1, 2, 3, 4]), numberMatched: 500, links: [] })));
    expect((r.features as unknown[]).length).toBe(2);
    expect(r.totaal).not.toBe(500);
    const plain = await call(
      "overheid_query",
      { dataset: `${OGC}/collections/c`, type: "ogc-api", geo: true, limit: 2 },
      ogcRoute(() => ({ features: feats([1, 2]), numberMatched: 500, links: [{ rel: "next", href: `${OGC}/collections/c/items?p=2` }] })),
    );
    expect(plain.totaal).toBe(500); // nothing filtered locally: the server count stands
  });
  test("OGC API without Part 3: query-parameter filters are re-checked; a property named like a parameter is local", async () => {
    const r = await call(
      "overheid_query",
      { dataset: `${OGC}/collections/c`, type: "ogc-api", filter: ["naam=Utrecht", "limit=5"], limit: 10 },
      ogcRoute(() => ({
        features: [
          { id: 1, properties: { naam: "Utrecht", limit: "5" } },
          { id: 2, properties: { naam: "Zeist", limit: "7" } }, // the server ignored naam=Utrecht
        ],
        numberMatched: 2,
        links: [],
      })),
    );
    const p = q(calls().find((c) => c.url.includes("/items"))!);
    expect(p.get("naam")).toBe("Utrecht");
    expect(p.getAll("limit")).toEqual(["1000"]); // the tool's own page size, not the filter value
    expect(r.rijen).toEqual([{ id: 1, naam: "Utrecht", limit: "5" }]);
    expect(r.totaal).not.toBe(2);
  });
  test("OGC API without Part 3: when the server ignores the parameter, later pages are fetched in full pages", async () => {
    const r = await call(
      "overheid_query",
      { dataset: `${OGC}/collections/c`, type: "ogc-api", filter: ["naam=Utrecht"], limit: 5 },
      ogcRoute((u) => {
        const p = Number(u.searchParams.get("p") ?? 0);
        const n = Number(u.searchParams.get("limit"));
        const ids = Array.from({ length: n }, (_, i) => p * 10_000 + i);
        return {
          features: ids.map((id) => ({ id, properties: { naam: id % 50 === 0 ? "Utrecht" : "Zeist" } })),
          links: p < 3 ? [{ rel: "next", href: `${OGC}/collections/c/items?f=json&limit=${n}&p=${p + 1}` }] : [],
        };
      }),
    );
    const limits = calls()
      .filter((c) => c.url.includes("/items"))
      .map((c) => q(c).get("limit"));
    expect(limits).toEqual(["5", "1000"]);
    expect(r.getoond).toBe(5);
    expect((r.rijen as { naam: string }[]).every((x) => x.naam === "Utrecht")).toBe(true);
  });
  test("OGC API geo: a filter on the feature id works like without geo", async () => {
    const route = ogcRoute(() => ({ features: feats([1, 2, 3]), links: [] }));
    const plain = await call("overheid_query", { dataset: `${OGC}/collections/c`, type: "ogc-api", filter: ["id>1", "n<3"] }, route);
    expect(plain.rijen).toEqual([{ id: 2, n: 2 }]);
    const geo = await call("overheid_query", { dataset: `${OGC}/collections/c`, type: "ogc-api", filter: ["id>1", "n<3"], geo: true }, route);
    expect(geo.features).toEqual([{ type: "Feature", id: 2, properties: { n: 2 }, geometry: null }]);
    expect(geo.totaal).toBe(1);
    const sel = await call("overheid_query", { dataset: `${OGC}/collections/c`, type: "ogc-api", filter: ["id=3"], select: ["n"], order: "id desc", geo: true }, route);
    expect(sel.features).toEqual([{ type: "Feature", id: 3, properties: { n: 3 }, geometry: null }]);
  });
  test("OGC API: a next link seen before stops paging as incomplete (minimum, with a note), not as the end", async () => {
    const r = await call(
      "overheid_query",
      { dataset: `${OGC}/collections/c`, type: "ogc-api", count: true },
      ogcRoute((u) => {
        const p = Number(u.searchParams.get("p") ?? 0);
        // page 0 → p=1 → p=2 → back to p=1: a looping cursor
        const next = p === 2 ? 1 : p + 1;
        return { features: feats([p * 10, p * 10 + 1]), links: [{ rel: "next", href: `${OGC}/collections/c/items?f=json&p=${next}` }] };
      }),
    );
    expect(calls().filter((c) => c.url.includes("/items"))).toHaveLength(3);
    expect(r.totaal).toBeUndefined();
    expect(r.totaalMinimaal).toBe(6);
    expect((r.let as string[]).join(" ")).toMatch(/next.*eerder/);
    const end = await call("overheid_query", { dataset: `${OGC}/collections/c`, type: "ogc-api", count: true }, ogcRoute(() => ({ features: feats([1, 2]), links: [] })));
    expect(end.totaal).toBe(2);
    expect(end).not.toHaveProperty("let");
  });
  test("OGC API without Part 3: a filter the server ignored for every feature gives 0 rows with a note", async () => {
    const r = await call(
      "overheid_query",
      { dataset: `${OGC}/collections/c`, type: "ogc-api", filter: ["naam=Utrecht"], limit: 5 },
      ogcRoute(() => ({ features: [{ id: 1, properties: { naam: "Zeist" } }, { id: 2, properties: { naam: "Utrecht stad" } }], links: [] })),
    );
    expect(r.rijen).toEqual([]);
    const note = (r.let as string[]).join(" ");
    expect(note).toContain("naam");
    expect(note).toMatch(/negeerde filter naam=Utrecht.*2 doorzochte features.*bbox/);
    const some = await call(
      "overheid_query",
      { dataset: `${OGC}/collections/c`, type: "ogc-api", filter: ["naam=Utrecht"], limit: 5 },
      ogcRoute(() => ({ features: [{ id: 1, properties: { naam: "Utrecht" } }, { id: 2, properties: { naam: "Zeist" } }], links: [] })),
    );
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
    const r = await call("overheid_query", { dataset: `${OGC}/collections/c`, type: "ogc-api", filter: ["naam~a_b"] }, (u) => {
      if (u.pathname.endsWith("/conformance")) return json(conf);
      if (u.pathname.endsWith("/queryables")) return json({ properties: { naam: { type: "string" } } });
      if (u.pathname.endsWith("/items")) return json({ features: [{ id: 1, properties: { naam: "xA_by" } }, { id: 2, properties: { naam: "xacby" } }], links: [] });
      return undefined;
    });
    expect(q(calls().find((c) => c.url.includes("/items"))!).get("filter")).toBeNull();
    expect(r.rijen).toEqual([{ id: 1, naam: "xA_by" }]);
  });
  test("OGC API: a transient /conformance or /queryables error is not cached as 'absent'; a 404 is", async () => {
    let down = true;
    const conf = { conformsTo: ["http://www.opengis.net/spec/ogcapi-features-3/1.0/conf/filter", "http://www.opengis.net/spec/cql2/1.0/conf/cql2-text"] };
    await session(
      (u) => {
        if (u.pathname.endsWith("/conformance")) return down ? text("busy", 503) : json(conf);
        if (u.pathname.endsWith("/queryables")) return json({ properties: { naam: { type: "string" } } });
        if (u.pathname.endsWith("/items")) return json({ features: [{ id: 1, properties: { naam: "Utrecht" } }], links: [] });
        return undefined;
      },
      Effect.gen(function* () {
        expect(yield* failsE("overheid_query", { dataset: `${OGC}/collections/c`, type: "ogc-api", filter: ["naam=Utrecht"] })).toBeInstanceOf(UpstreamError);
        down = false;
        yield* callE("overheid_query", { dataset: `${OGC}/collections/c`, type: "ogc-api", filter: ["naam=Utrecht"] });
        expect(q(calls().filter((c) => c.url.includes("/items")).at(-1)!).get("filter")).toBe("naam = 'Utrecht'");
      }),
    );
    const other = `${PUBLIC}/y/ogc/v1/collections/c`;
    await session(
      (u) => {
        if (u.pathname.endsWith("/conformance")) return text("not found", 404);
        if (u.pathname.endsWith("/items")) return json({ features: [{ id: 1, properties: { naam: "Utrecht" } }], links: [] });
        return undefined;
      },
      Effect.gen(function* () {
        yield* callE("overheid_query", { dataset: other, type: "ogc-api", filter: ["naam=Utrecht"] });
        yield* callE("overheid_query", { dataset: other, type: "ogc-api", filter: ["naam=Utrecht"] });
      }),
    );
    expect(calls().filter((c) => c.url.includes("/conformance"))).toHaveLength(1);
  });
});

describe("overheid_get: binary content and overheid_ckan: bounded output, decoded params", () => {
  test.each(["application/pdf", "image/png", "application/zip", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"])(
    "overheid_get refuses %s naming type and URL",
    async (ct) => {
      const e = await fails("overheid_get", { url: `${PUBLIC}/file` }, () => new Response(new Uint8Array([37, 80, 68, 70, 0, 1, 2]), { status: 200, headers: { "content-type": ct } }));
      expect(e).toBeInstanceOf(ToolInputError);
      expect(e.message).toContain(ct);
      expect(e.message).toContain(`${PUBLIC}/file`);
    },
  );
  test("overheid_get: application/octet-stream is read: JSON and text pass, a binary body is refused", async () => {
    const OCTET = { "content-type": "application/octet-stream" };
    const route: Route = (u) => {
      if (u.pathname === "/data.json") return new Response('[{"a":1},{"b":2}]', { status: 200, headers: OCTET });
      if (u.pathname === "/notes.txt") return new Response("regel 1\nregel 2", { status: 200, headers: OCTET });
      return new Response(new Uint8Array([80, 75, 3, 4, 0, 0, 20, 0]), { status: 200, headers: OCTET });
    };
    expect(await call("overheid_get", { url: `${PUBLIC}/data.json` }, route)).toEqual([
      { a: 1, b: null },
      { a: null, b: 2 },
    ] as unknown as Obj);
    expect(await call("overheid_get", { url: `${PUBLIC}/notes.txt` }, route)).toMatchObject({ contentType: "application/octet-stream", tekst: "regel 1\nregel 2" });
    const e = await fails("overheid_get", { url: `${PUBLIC}/file.zip` }, route);
    expect(e).toBeInstanceOf(ToolInputError);
    expect(e.message).toContain("application/octet-stream");
    expect(e.message).toContain(`${PUBLIC}/file.zip`);
  });
  test("overheid_get: SVG is text; an unlabeled body with NUL bytes is refused", async () => {
    const route: Route = (u) => (u.pathname === "/svg" ? text("<svg/>", 200, "image/svg+xml") : new Response(new Uint8Array([80, 75, 3, 4, 0, 0]), { status: 200 }));
    expect(await call("overheid_get", { url: `${PUBLIC}/svg` }, route)).toMatchObject({ tekst: "<svg/>" });
    expect(await fails("overheid_get", { url: `${PUBLIC}/blob` }, route)).toBeInstanceOf(ToolInputError);
  });
  test("overheid_get: a JSON content type with an invalid body is an upstream error", async () => {
    const e = await fails("overheid_get", { url: `${PUBLIC}/bad` }, () => text("{oops", 200, "application/json"));
    expect(e).toBeInstanceOf(UpstreamError);
    expect(e.message).toContain("invalid JSON from 93.184.216.34");
  });
  test("overheid_ckan: package_list (~21 000 names) is cut to ~250 KB with a note", async () => {
    const names = Array.from({ length: 8000 }, (_, i) => `dataset-met-een-redelijk-lange-naam-nummer-${i}`); // ~400 KB
    const r = await call("overheid_ckan", { action: "package_list" }, () => json({ success: true, result: names }));
    const list = r.result as string[];
    expect(list.length).toBeLessThan(8000);
    expect(list[0]).toBe(names[0]);
    expect(JSON.stringify(r).length).toBeLessThan(260_000);
    expect((r.let as string[]).join(" ")).toMatch(/ingekort.*8000.*limit/);
  });
  test("overheid_ckan: facet.limit=-1 facets are cut too; params are URL-decoded", async () => {
    const items = Array.from({ length: 8000 }, (_, i) => ({ name: `tag-${i}`, display_name: `tag-${i}`, count: i })); // ~450 KB
    const r = await call("overheid_ckan", { action: "package_search", params: 'q=a%20b&rows=0&facet.field=["tags"]&facet.limit=-1' }, () =>
      json({ success: true, result: { count: 1, results: [], search_facets: { tags: { title: "tags", items } } } }),
    );
    expect(new URL(calls()[0]!.url).searchParams.get("q")).toBe("a b");
    expect(JSON.stringify(r).length).toBeLessThan(260_000);
    const res = r.result as { count: number; search_facets: { tags: { items: unknown[] } } };
    expect(res.count).toBe(1);
    expect(res.search_facets.tags.items.length).toBeLessThan(8000);
    expect((r.let as string[]).join(" ")).toContain("result.search_facets.tags.items");
  });
});

const WFS_CAPS =
  '<wfs:WFS_Capabilities><ows:OperationsMetadata><ows:Operation name="GetFeature"><ows:Parameter name="outputFormat"><ows:AllowedValues><ows:Value>application/json</ows:Value></ows:AllowedValues></ows:Parameter></ows:Operation></ows:OperationsMetadata><wfs:FeatureTypeList><wfs:FeatureType><wfs:Name>t</wfs:Name></wfs:FeatureType></wfs:FeatureTypeList></wfs:WFS_Capabilities>';

describe("a very deeply nested conformance document", () => {
  test("alone does not fail a query whose rows are fine", async () => {
    const out = await outcome("overheid_query", { dataset: `${PUBLIC}/x/ogc/v1/collections/c`, type: "ogc-api" }, (u) =>
      u.pathname.endsWith("/items") ? json({ features: [{ id: 1, properties: { a: 1 } }], links: [] }) : json({ conformsTo: nested("arrays", 100) }),
    );
    expect(out.text).toContain('"getoond":1');
    expect(out.isError).toBe(false);
  });
});

describe("a very deeply nested page past the stated total", () => {
  test("wfs: the query fails, no count without that page", async () => {
    const out = await outcome("overheid_query", { dataset: `${PUBLIC}/wfs`, type: "wfs", layer: "t", group: "a" }, (u) => {
      if (u.searchParams.get("request") === "GetCapabilities") return text(WFS_CAPS, 200, "application/xml");
      if (Number(u.searchParams.get("startIndex") ?? 0) > 0) return json({ features: [{ id: "z", properties: { a: nested("arrays", 100) } }], numberMatched: 1_000 });
      return json({ features: Array.from({ length: 1_000 }, (_, i) => ({ id: `f${i}`, properties: { a: "x" } })), numberMatched: 1_000 });
    });
    expect(out.text).toContain("the reply is very deeply nested (over 64 levels) and cannot be read");
    expect(out.isError).toBe(true);
  });
});

describe("a deep value already in the cache", () => {
  test("overheid_ckan answers with a tool error", async () => {
    const t = tool("overheid_ckan");
    const run = runTool(t, { action: "package_show", params: "id=x" }, { decode: true, deadline: false, format: "json" });
    const out = await session(
      () => json({ success: true, result: { name: "x" } }),
      Effect.gen(function* () {
        yield* run;
        const url = calls()[0]!.url;
        const store = yield* CacheStore;
        const key = cacheKey("ckan-package_show", url);
        const row = yield* store.get(SOURCE, key);
        yield* store.put(SOURCE, { ...row!, body: JSON.stringify(nested("rows", 100)) });
        return yield* run;
      }),
    );
    expect(out.text).toContain("the result is very deeply nested (over 64 levels)");
    expect(out.isError).toBe(true);
  });
});

describe("very deeply nested replies", () => {
  const value = nested("arrays", 100);
  const arc = `${PUBLIC}/arcgis/rest/services/L/FeatureServer/0`;
  test.each<[string, Obj, Route]>([
    ["socrata: a cell", { dataset: "m9d7-ebf2" }, (u) => (u.pathname.startsWith("/resource/") ? json([{ a: value }]) : json({ columns: [] }))],
    ["ogc: a property", { dataset: `${PUBLIC}/x/ogc/v1/collections/c`, type: "ogc-api" }, (u) => (u.pathname.endsWith("/items") ? json({ features: [{ id: 1, properties: { a: value } }], links: [] }) : json({ conformsTo: [] }))],
    ["arcgis: an attribute", { dataset: arc, type: "arcgis" }, (u) => (u.pathname.endsWith("/query") ? json({ features: [{ attributes: { a: value } }] }) : json(fixtureJson("arcgis-layer.json")))],
    ["wfs: a property", { dataset: `${PUBLIC}/wfs`, type: "wfs", layer: "t" }, (u) => (u.searchParams.get("request") === "GetCapabilities" ? text(WFS_CAPS, 200, "application/xml") : u.searchParams.get("resultType") === "hits" ? text('<wfs:FeatureCollection numberMatched="1"/>', 200, "application/xml") : json({ features: [{ properties: { a: value } }], numberMatched: 1 }))],
  ])("%s", async (_, input, route) => {
    const out = await outcome("overheid_query", input, route);
    expect(out.text).toContain("overheid upstream error: the reply is very deeply nested (over 64 levels) and cannot be read");
    expect(out.isError).toBe(true);
  });
});
