// The overheid tools with the PDOK index: route, search, dataset and query, and what happens when the index is down.
import { describe, expect, test } from "bun:test";
import { Clock, Effect, Schema } from "effect";
import { CacheStore } from "../../../src/core/cache/store.ts";
import { ToolInputError } from "../../../src/core/errors.ts";
import { HostResolver } from "../../../src/core/http/public-url.ts";
import { UpstreamSettings } from "../../../src/core/http/settings.ts";
import { runTool } from "../../../src/core/runner.ts";
import type { ToolDef, ToolServices } from "../../../src/core/tool.ts";
import { cacheKey } from "../../../src/lib/cache-key.ts";
import { SOURCE } from "../../../src/sources/overheid/http.ts";
import { source } from "../../../src/sources/overheid/index.ts";
import { PDOK_INDEX_URL, pdokApis } from "../../../src/sources/overheid/pdok-index.ts";
import type { CkanPackage } from "../../../src/sources/overheid/access.ts";
import { drive, json, runTest, text, world, type Route, type TestOptions } from "../../support/effect.ts";
import { DEAD_WFS, FUNDERING, INDEX_BODY, LIVE_WFS, ngr, PARKEN, shown, WEG } from "./pdok-fixture.ts";

type Obj = Record<string, unknown>;

const FUNDERING_API = "https://api.pdok.nl/rvo/indicatieve-aandachtsgebieden-funderingsproblematiek/ogc/v1";
const NATURA_API = "https://api.pdok.nl/rvo/natura2000/ogc/v1";
/** The OGC calls are public-only: resolved here (no DNS in a test), so they arrive with the address as host. */
const PUBLIC_IP = "93.184.216.34";
const FUNDERING_PATH = new URL(FUNDERING_API).pathname;

function callE(name: string, input: Obj): Effect.Effect<Obj, unknown, ToolServices> {
  const t = source.tools.find((x) => x.name === name) as ToolDef;
  const decoded = Schema.decodeUnknownEffect(t.parameters)(input) as Effect.Effect<ToolDef["parameters"]["Type"], Schema.SchemaError>;
  return Effect.flatMap(decoded, (i) => t.handler(i) as Effect.Effect<Obj, unknown, ToolServices>).pipe(
    Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), backoffMs: 1 }),
    Effect.provideService(HostResolver, async () => [{ address: PUBLIC_IP, family: 4 }]),
  );
}
function failsE(name: string, input: Obj): Effect.Effect<ToolInputError, never, ToolServices> {
  return Effect.orDie(Effect.flip(callE(name, input))) as Effect.Effect<ToolInputError, never, ToolServices>;
}

interface Fakes {
  /** package_search results. */
  hits?: CkanPackage[];
  /** package_show records, by name. */
  records?: CkanPackage[];
  /** The index answer; default the fixture. */
  index?: () => Response | Promise<Response>;
  /** Any other URL. */
  other?: Route;
}

function routes(f: Fakes = {}): Route {
  const byName = new Map((f.records ?? []).map((d) => [d.name, shown(d)]));
  return (u, call) => {
    if (u.href === PDOK_INDEX_URL) return f.index ? f.index() : json(INDEX_BODY);
    if (u.pathname.endsWith("/package_show")) return json({ success: true, result: byName.get(u.searchParams.get("id") ?? "") });
    if (u.pathname.endsWith("/package_search")) return json({ success: true, result: { count: (f.hits ?? []).length, results: f.hits ?? [], search_facets: {} } });
    return f.other?.(u, call);
  };
}

function run<A>(f: Fakes, effect: Effect.Effect<A, unknown, ToolServices>, o: TestOptions = {}): Promise<A> {
  return runTest(effect, { ...o, route: routes(f) });
}
function call(name: string, input: Obj, f: Fakes = {}): Promise<Obj> {
  return run(f, callE(name, input));
}
function fails(name: string, input: Obj, f: Fakes = {}): Promise<ToolInputError> {
  return run(f, failsE(name, input));
}
function indexCalls(): number {
  return world().calls.filter((c) => c.url === PDOK_INDEX_URL).length;
}
const rows = (r: Obj, key: string) => (r[key] ?? []) as Obj[];
const datasets = (r: Obj) => (r.catalogus as Obj).datasets as Obj[];
const advice = (r: Obj) => r.advies as string[];

describe("overheid_route", () => {
  test("a nationwide API is offered above the catalog, with the call to make", async () => {
    const r = await call("overheid_route", { question: "ligt dit in een Natura 2000 gebied" });
    expect(Object.keys(r)).toEqual(["vraag", "zoektermen", "bronnen", "pdok", "catalogus", "advies"]);
    expect(rows(r, "pdok")).toEqual([{ titel: "Natura 2000", endpoint: NATURA_API, wat: expect.any(String) }]);
    expect(advice(r)[0]).toStartWith('Landelijke PDOK-API "Natura 2000": overheid_query {dataset: "https://api.pdok.nl/rvo/natura2000/ogc/v1", schema: true}');
    expect(advice(r).join("\n")).toContain("Niets in de catalogus");
    expect(r).not.toHaveProperty("pdok_let");
  });
  test("no pdok key without a hit", async () => {
    const r = await call("overheid_route", { question: "hoeveel inwoners heeft Utrecht" });
    expect(r).not.toHaveProperty("pdok");
  });
  test("an outdated catalog hit points at the API; a live WFS stays", async () => {
    const r = await call("overheid_route", { question: "funderingsproblematiek" }, { hits: [FUNDERING, PARKEN] });
    expect(datasets(r)[0]).toMatchObject({ toegang: { type: "ogc-api", endpoint: FUNDERING_API }, bronId: "pdok" });
    expect(datasets(r)[1]).toMatchObject({ toegang: { type: "wfs", endpoint: LIVE_WFS } });
  });
  test("with a PDOK hit the catalog's own query tip is left out", async () => {
    const without = await call("overheid_route", { question: "hoeveel inwoners heeft Utrecht" }, { hits: [PARKEN] });
    expect(advice(without).join("\n")).toContain("Bevragen (wfs)");
    const with_ = await call("overheid_route", { question: "nationale parken" }, { hits: [PARKEN] });
    expect(advice(with_).join("\n")).not.toContain("Bevragen");
  });
  test.each([
    // [question, PDOK tip first]
    ["wat is de windsnelheid in De Bilt", false],
    ["wind speed", false],
    ["windsnelheid op 100 meter", true],
  ])("advice order: %s", async (question, first) => {
    const tips = advice(await call("overheid_route", { question }));
    const pdok = tips.findIndex((a) => a.startsWith('Landelijke PDOK-API "Windsnelheden'));
    expect(pdok).toBe(first ? 0 : 1);
    if (!first) expect(tips[0]).toContain("knmi");
  });
  test("the tip says how to pick a collection", async () => {
    const r = await call("overheid_route", { question: "Natura 2000" });
    expect(advice(r)[0]).toContain(`overheid_query {dataset: "${NATURA_API}", layer: "<collectie>", limit: 25}`);
  });
  test("a strong source comes first, the PDOK tip right after it", async () => {
    const r = await call("overheid_route", { question: "waterstand bij de dijken" });
    expect(advice(r)[0]).not.toStartWith("Landelijke PDOK-API");
    expect(advice(r)[1]).toStartWith('Landelijke PDOK-API "Waterschappen Keringen IMWA"');
  });
  test("filters the index cannot honour leave the list out; apiOnly and openOnly do not", async () => {
    const filtered = await call("overheid_route", { question: "Natura 2000", org: "nationaalgeoregister-nl" });
    expect(filtered).not.toHaveProperty("pdok");
    expect(indexCalls()).toBe(0);
    const open = await call("overheid_route", { question: "Natura 2000", apiOnly: true, openOnly: true });
    expect(rows(open, "pdok")).toHaveLength(1);
  });
  test("with a filter the index is still read for a hit that needs it", async () => {
    const r = await call("overheid_route", { question: "funderingsproblematiek", org: "nationaalgeoregister-nl" }, { hits: [FUNDERING] });
    expect(datasets(r)[0]).toMatchObject({ toegang: { endpoint: FUNDERING_API } });
    expect(r).not.toHaveProperty("pdok");
  });
  test("a cached index adds no request", async () => {
    await run(
      {},
      Effect.gen(function* () {
        yield* callE("overheid_route", { question: "Natura 2000" });
        yield* callE("overheid_search_datasets", { query: "windsnelheid" });
        yield* callE("overheid_route", { question: "dijken" });
      }),
    );
    expect(indexCalls()).toBe(1);
  });
});

describe("overheid_search_datasets", () => {
  test("search words get the same list", async () => {
    const r = await call("overheid_search_datasets", { query: "nationale parken" });
    expect(rows(r, "pdok")[0]).toMatchObject({ titel: "Nationale Parken", endpoint: "https://api.pdok.nl/rvo/nationale-parken/ogc/v1" });
  });
  test.each([
    ["recent", { query: "nationale parken", recent: true }],
    ["a filter", { query: "nationale parken", formats: ["CSV"] }],
    ["no words", { theme: "natuur" }],
  ])("no list with %s", async (_why, input) => {
    expect(await call("overheid_search_datasets", input)).not.toHaveProperty("pdok");
    expect(indexCalls()).toBe(0);
  });
});

describe("overheid_dataset", () => {
  test("dead links: the PDOK API, and which service is gone", async () => {
    const r = await call("overheid_dataset", { id: FUNDERING.name }, { records: [FUNDERING] });
    expect(r.toegang).toMatchObject({ type: "ogc-api", endpoint: FUNDERING_API });
    expect(r.let).toContain("geodata.nationaalgeoregister.nl bestaat niet meer");
    expect(r.let).toContain("PDOK-API met dezelfde titel");
  });
  test("a record that needs nothing has no let and reads no index", async () => {
    const r = await call("overheid_dataset", { id: PARKEN.name }, { records: [PARKEN] });
    expect(r).not.toHaveProperty("let");
    expect(indexCalls()).toBe(0);
  });
  test("only dead links: vervallen, with a possibly related API", async () => {
    const d = ngr("funder", "Funderingsproblematiek aandachtsgebieden 2019", [["WFS_SRVC", DEAD_WFS]]);
    const r = await call("overheid_dataset", { id: d.name }, { records: [d] });
    expect(r.toegang).toMatchObject({ type: "vervallen", endpoint: null });
    expect(r.let).toContain("mogelijk verwant");
    expect(r.let).toContain(FUNDERING_API);
  });
  test("the index down is said when an alternative was looked for", async () => {
    const r = await call("overheid_dataset", { id: WEG.name }, { records: [WEG], index: () => text("down", 503) });
    expect(r.let).toContain("niet gecontroleerd");
  });
});

describe("overheid_query", () => {
  const items: Route = (u) => (u.pathname === `${FUNDERING_PATH}/collections` ? json({ collections: [{ id: "a" }, { id: "b" }] }) : undefined);

  test("an outdated record is queried through the API of the same title, and says so", async () => {
    const e = await fails("overheid_query", { dataset: FUNDERING.name, schema: true }, { records: [FUNDERING], other: items });
    // two collections: the error lists them, so the API was asked
    expect(`${e.message} ${e.hint}`).toMatch(/\ba\b.*\bb\b/s);
    expect(world().calls.some((c) => new URL(c.url).pathname === `${FUNDERING_PATH}/collections`)).toBe(true);
  });
  test("the swap note", async () => {
    const one: Route = (u) => {
      if (u.pathname.endsWith("/collections")) return json({ collections: [{ id: "a" }] });
      if (u.pathname.endsWith("/items")) return json({ type: "FeatureCollection", features: [{ type: "Feature", properties: { x: 1 }, geometry: null }] });
      return undefined;
    };
    const r = await call("overheid_query", { dataset: FUNDERING.name }, { records: [FUNDERING], other: one });
    expect(r).toMatchObject({ type: "ogc-api", endpoint: FUNDERING_API });
    expect((r.let as string[]).join(" ")).toContain("PDOK-API met dezelfde titel");
  });
  test("only dead links: an input error with the alternative as a ready call", async () => {
    const d = ngr("funder", "Funderingsproblematiek aandachtsgebieden 2019", [["WFS_SRVC", DEAD_WFS]]);
    const e = await fails("overheid_query", { dataset: d.name }, { records: [d] });
    expect(e).toBeInstanceOf(ToolInputError);
    expect(e.message).toContain("no longer exists");
    expect(e.hint).toContain(`overheid_query {dataset: "${FUNDERING_API}", schema: true}`);
  });
  test("only dead links without an alternative, also with a forced type", async () => {
    for (const input of [{ dataset: WEG.name }, { dataset: WEG.name, type: "wfs" }]) {
      const e = await fails("overheid_query", input, { records: [WEG] });
      expect(e.message).toContain("no longer exists");
      expect(e.hint).toContain("overheid_route");
    }
  });
  test("an explicit resource on a dead link names the others", async () => {
    const e = await fails("overheid_query", { dataset: FUNDERING.name, resource: "1" }, { records: [FUNDERING] });
    expect(e.message).toContain("no longer exists");
    expect(e.hint).toContain("3=resource 3");
    expect(e.message).toContain(`resource 1 of ${FUNDERING.name} is on a service that no longer exists`);
    expect(e.hint).not.toContain("2=resource 2");
    expect(e.hint).toContain(`PDOK API with the same title: overheid_query {dataset: "${FUNDERING_API}", schema: true}`);
    expect(e.hint).not.toContain("Possibly related");
  });
  test("a direct URL on a retired service is refused without a request", async () => {
    const e = await fails("overheid_query", { dataset: DEAD_WFS });
    expect(e.message).toContain("no longer exists");
    expect(world().calls).toHaveLength(0);
  });
  test("a record that needs no index reads none", async () => {
    await fails("overheid_query", { dataset: PARKEN.name, type: "socrata" }, { records: [PARKEN] });
    expect(indexCalls()).toBe(0);
  });
});

describe("the index is down", () => {
  const NATURA = { question: "Natura 2000" };

  test.each([
    ["503", () => text("down", 503)],
    ["404", () => text("gone", 404)],
    ["a web page", () => text("<html></html>", 200, "text/html")],
    ["not the index", () => json({ apis: [] })],
  ])("cold, %s: the answer comes and says the list was not checked", async (_why, index) => {
    const r = await call("overheid_route", NATURA, { index, hits: [PARKEN] });
    expect(r).not.toHaveProperty("pdok");
    expect(r.pdok_let).toContain("niet gecontroleerd");
    expect(datasets(r)).toHaveLength(1);
  });

  test("the marker stops a second request, and a bad body is never kept", async () => {
    let body: unknown = { apis: [] };
    await run(
      { index: () => json(body) },
      Effect.gen(function* () {
        yield* callE("overheid_route", NATURA);
        body = INDEX_BODY;
        const second = yield* callE("overheid_route", NATURA);
        expect(second.pdok_let).toContain("niet gecontroleerd");
        expect(indexCalls()).toBe(1);
      }),
    );
  });

  test("a stored copy answers, and is not asked again for 10 minutes", async () => {
    let down = false;
    await run(
      { index: () => (down ? text("down", 503) : json(INDEX_BODY)) },
      Effect.gen(function* () {
        yield* callE("overheid_route", NATURA);
        const store = yield* CacheStore;
        const key = cacheKey("pdok-index", PDOK_INDEX_URL);
        const row = yield* store.get(SOURCE, key);
        const now = yield* Clock.currentTimeMillis;
        yield* store.put(SOURCE, { ...row!, body: row!.read()!, fetchedAt: now - 2 * 86_400_000, freshUntil: now - 86_400_000, staleUntil: now + 86_400_000 });
        down = true;
        for (let i = 0; i < 2; i++) expect(rows(yield* callE("overheid_route", NATURA), "pdok")).toHaveLength(1);
        expect(indexCalls()).toBe(2);
      }),
    );
  });

  test("a stale list marks its own hits only, not the whole answer", async () => {
    let down = false;
    await run(
      { index: () => (down ? text("down", 503) : json(INDEX_BODY)) },
      Effect.gen(function* () {
        const route = source.tools.find((t) => t.name === "overheid_route") as ToolDef;
        const ask = (question: string) => runTool(route, { question }, { decode: true, deadline: false, format: "json" });
        const fresh = yield* ask("Natura 2000");
        expect(fresh.text).not.toContain("De PDOK-lijst is van");
        const store = yield* CacheStore;
        const row = yield* store.get(SOURCE, cacheKey("pdok-index", PDOK_INDEX_URL));
        const now = yield* Clock.currentTimeMillis;
        const fetchedAt = now - 20 * 86_400_000;
        yield* store.put(SOURCE, { ...row!, body: row!.read()!, fetchedAt, freshUntil: now - 86_400_000, staleUntil: now + 86_400_000 });
        down = true;
        const none = yield* ask("hoeveel inwoners heeft Utrecht");
        expect(none.stale).toEqual([]);
        expect(none.text).not.toContain("PDOK-lijst");
        const hit = yield* ask("Natura 2000");
        expect(hit.stale).toEqual([]);
        expect(hit.text).toContain(`De PDOK-lijst is van ${new Date(fetchedAt).toISOString().slice(0, 10)}; api.pdok.nl gaf nu geen antwoord.`);
      }),
    );
  });

  test("a failing index cuts off neither the catalog nor api.pdok.nl", async () => {
    const layer: Route = (u) => (u.pathname.endsWith("/collections") ? json({ collections: [{ id: "a" }] }) : u.pathname.endsWith("/items") ? json({ type: "FeatureCollection", features: [] }) : undefined);
    await run(
      { index: () => text("down", 503), hits: [PARKEN], other: layer },
      Effect.gen(function* () {
        const store = yield* CacheStore;
        // past the marker each time: more failures than the cutoff needs
        for (let i = 0; i < 6; i++) {
          yield* pdokApis();
          yield* store.invalidate(SOURCE, "pdok-index:failed");
        }
        expect(indexCalls()).toBeGreaterThanOrEqual(5);
        const route = yield* callE("overheid_route", NATURA);
        expect(datasets(route)).toHaveLength(1);
        const q = yield* callE("overheid_query", { dataset: NATURA_API, type: "ogc-api" });
        expect(q.type).toBe("ogc-api");
      }),
    );
  });

  test("a hanging index costs at most 3 s", async () => {
    const hang = () => new Promise<Response>(() => {});
    const elapsed = await runTest(
      drive(
        Effect.gen(function* () {
          const start = yield* Clock.currentTimeMillis;
          const index = yield* pdokApis();
          expect(index.fout).toBeDefined();
          return (yield* Clock.currentTimeMillis) - start;
        }),
      ),
      { route: routes({ index: hang }), clock: "test" },
    );
    expect(elapsed).toBeGreaterThanOrEqual(3000);
    expect(elapsed).toBeLessThan(3500);
    expect(indexCalls()).toBe(1);
  });
});
