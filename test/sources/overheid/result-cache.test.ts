// overheid_query caches the reduced result (never the raw file): the same query twice makes its requests once.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Ref, Schema } from "effect";
import { TestClock } from "effect/testing";
import { StaleNotes, type StaleNote } from "../../../src/core/cache/stale.ts";
import { UpstreamSettings } from "../../../src/core/http/settings.ts";
import type { ToolDef, ToolServices } from "../../../src/core/tool.ts";
import { source } from "../../../src/sources/overheid/index.ts";
import { drive, json, runTest, text, world, type Route } from "../../support/effect.ts";

const FIX = join(import.meta.dirname, "..", "..", "fixtures", "overheid");
const PUBLIC = "https://93.184.216.34";
const OGC = `${PUBLIC}/x/ogc/v1`;

type Obj = Record<string, unknown>;

const query = source.tools.find((t) => t.name === "overheid_query") as ToolDef;
const fastRetry = Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), backoffMs: 1 });

function callE(input: Obj): Effect.Effect<Obj, unknown, ToolServices> {
  const decoded = Schema.decodeUnknownEffect(query.parameters)(input) as Effect.Effect<ToolDef["parameters"]["Type"], Schema.SchemaError>;
  return Effect.flatMap(decoded, (i) => query.handler(i) as Effect.Effect<Obj, unknown, ToolServices>).pipe(fastRetry);
}
const search = source.tools.find((t) => t.name === "overheid_search_datasets") as ToolDef;
function callSearch(input: Obj): Effect.Effect<Obj, unknown, ToolServices> {
  const decoded = Schema.decodeUnknownEffect(search.parameters)(input) as Effect.Effect<ToolDef["parameters"]["Type"], Schema.SchemaError>;
  return Effect.flatMap(decoded, (i) => search.handler(i) as Effect.Effect<Obj, unknown, ToolServices>).pipe(fastRetry);
}
function session<A>(route: Route, effect: Effect.Effect<A, unknown, ToolServices>): Promise<A> {
  return runTest(effect, { route });
}
function twice(input: Obj, route: Route): Promise<[Obj, Obj]> {
  return session(
    route,
    Effect.gen(function* () {
      const a = yield* callE(input);
      const b = yield* callE(input);
      return [a, b] as [Obj, Obj];
    }),
  );
}
function fetched(part: string): number {
  return world().calls.filter((c) => c.url.includes(part)).length;
}

const CSV = `${PUBLIC}/d.csv`;
function csvResponse(): Response {
  return text("a,b\n1,x\n2,y\n3,x\n", 200, "text/csv");
}
const csvRoute: Route = () => csvResponse();

function ogcRoute(): Route {
  return (u) => {
    if (u.pathname.endsWith("/conformance")) return json({ conformsTo: [] });
    if (u.pathname.endsWith("/items")) return json({ type: "FeatureCollection", features: [3, 1, 2].map((n) => ({ type: "Feature", id: n, properties: { n }, geometry: null })), links: [] });
    return undefined;
  };
}
function wfsRoute(): Route {
  return (u) => {
    const req = u.searchParams.get("request") ?? u.searchParams.get("REQUEST");
    if (req === "GetCapabilities") return text(readFileSync(join(FIX, "wfs-capabilities.xml"), "utf8"), 200, "application/xml");
    return json({ type: "FeatureCollection", features: [3, 1, 2].map((n) => ({ type: "Feature", id: n, properties: { n }, geometry: null })) });
  };
}
const socrataRoute: Route = () => json([{ merk: "A" }, { merk: "B" }]);

describe("overheid_query result cache", () => {
  test("csv: the same query twice downloads once", async () => {
    const [a, b] = await twice({ dataset: CSV, filter: ["b=x"], count: true }, csvRoute);
    expect(b).toEqual(a);
    expect(fetched("d.csv")).toBe(1);
  });
  test("ogc scan: the same query twice pages once", async () => {
    const input = { dataset: `${OGC}/collections/c`, type: "ogc-api", order: "n", limit: 3 };
    const [a, b] = await twice(input, ogcRoute());
    expect(b).toEqual(a);
    expect(fetched("/items")).toBe(1);
  });
  test("wfs scan: the same query twice pages once", async () => {
    const input = { dataset: `${PUBLIC}/wfs`, type: "wfs", layer: "gemeentegebied", order: "n", limit: 3 };
    const [a, b] = await twice(input, wfsRoute());
    expect(b).toEqual(a);
    expect(world().calls.filter((c) => c.url.includes("GetFeature")).length).toBe(1);
  });
  test("socrata rows: the same query twice fetches once", async () => {
    const [a, b] = await twice({ dataset: "m9d7-ebf2", filter: ["merk~A"] }, socrataRoute);
    expect(b).toEqual(a);
    expect(fetched("m9d7-ebf2")).toBe(1);
  });
  test("a different spec is a different entry (another limit, another filter, another url)", async () => {
    await session(
      csvRoute,
      Effect.gen(function* () {
        yield* callE({ dataset: CSV, limit: 1 });
        yield* callE({ dataset: CSV, limit: 2 });
        yield* callE({ dataset: CSV, limit: 2, filter: ["b=y"] });
        yield* callE({ dataset: `${PUBLIC}/e.csv`, limit: 2 });
      }),
    );
    expect(fetched("d.csv")).toBe(3);
    expect(fetched("e.csv")).toBe(1);
  });
  test("a failed scan is not stored", async () => {
    let n = 0;
    const route: Route = () => (++n === 1 ? text("nope", 404, "text/plain") : csvResponse());
    const r = await session(
      route,
      Effect.gen(function* () {
        yield* Effect.exit(callE({ dataset: CSV, count: true }));
        return yield* callE({ dataset: CSV, count: true });
      }),
    );
    expect(r).toMatchObject({ totaal: 3 });
    expect(fetched("d.csv")).toBe(2);
  });
  test("TTL: rows 15 min, count 60 min; stale fallback 1 h past expiry", async () => {
    const MIN = 60_000;
    let down = false;
    const route: Route = () => (down ? text("down", 500, "text/plain") : csvResponse());
    const rowsQ = { dataset: CSV, limit: 2 };
    const countQ = { dataset: CSV, count: true };
    const marks: number[] = [];
    await runTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.now()); // where `drive` puts the clock, so it never jumps it later
        yield* callE(rowsQ);
        yield* callE(countQ);
        yield* TestClock.adjust(14 * MIN);
        yield* callE(rowsQ);
        marks.push(fetched("d.csv")); // 2: both still cached
        yield* TestClock.adjust(2 * MIN); // 16 min
        yield* callE(rowsQ);
        marks.push(fetched("d.csv")); // 3: rows refetched
        yield* TestClock.adjust(43 * MIN); // 59 min
        yield* callE(countQ);
        marks.push(fetched("d.csv")); // 3: count still cached
        yield* TestClock.adjust(2 * MIN); // 61 min
        yield* callE(countQ);
        marks.push(fetched("d.csv")); // 4: count refetched
        // stale fallback lasts 1 h past expiry: rows until +75 min, count/group until +120 min
        const rowsS = { dataset: CSV, limit: 1 };
        const countS = { dataset: CSV, count: true, offset: 1 };
        const firstRows = yield* callE(rowsS);
        const firstCount = yield* callE(countS);
        down = true;
        yield* TestClock.adjust(70 * MIN);
        expect(yield* drive(callE(rowsS))).toEqual(firstRows);
        yield* TestClock.adjust(10 * MIN); // 80 min
        expect((yield* drive(Effect.exit(callE(rowsS))))._tag).toBe("Failure");
        yield* TestClock.adjust(10 * MIN); // 90 min
        expect(yield* drive(callE(countS))).toEqual(firstCount);
        yield* TestClock.adjust(35 * MIN); // 125 min
        expect((yield* drive(Effect.exit(callE(countS))))._tag).toBe("Failure");
      }),
      { route, clock: "test" },
    );
    expect(marks).toEqual([2, 3, 3, 4]);
  });
  test("catalog search: another top is served from the same cached page (a prefix of it)", async () => {
    const route: Route = (u) => (u.pathname.endsWith("/package_search") ? json(JSON.parse(readFileSync(join(FIX, "package-search.json"), "utf8"))) : undefined);
    const [a, b] = await session(
      route,
      Effect.gen(function* () {
        const a = yield* callSearch({ query: "keuringen", top: 2 });
        const b = yield* callSearch({ query: "keuringen", top: 3 });
        return [a, b];
      }),
    );
    expect(fetched("package_search")).toBe(1);
    expect(a.getoond).toBe(2);
    expect(b.getoond).toBe(3);
  });
});

// csv, wfs and ogc group locally over the whole source: another limit or offset must not read it again
describe("overheid_query groups and paging", () => {
  const letters = ["a", "b", "b", "c", "c", "c"];
  const features = letters.map((k, i) => ({ type: "Feature", id: i, properties: { k }, geometry: null }));
  const csvGroups: Route = () => text(`k\n${letters.join("\n")}\n`, 200, "text/csv");
  const wfsGroups: Route = (u) =>
    (u.searchParams.get("request") ?? u.searchParams.get("REQUEST")) === "GetCapabilities"
      ? text(readFileSync(join(FIX, "wfs-capabilities.xml"), "utf8"), 200, "application/xml")
      : json({ type: "FeatureCollection", features });
  const ogcGroups: Route = (u) =>
    u.pathname.endsWith("/conformance") ? json({ conformsTo: [] }) : u.pathname.endsWith("/items") ? json({ type: "FeatureCollection", features, links: [] }) : undefined;

  test.each<[string, Obj, Route, string]>([
    ["csv", { dataset: CSV }, csvGroups, "d.csv"],
    ["wfs", { dataset: `${PUBLIC}/wfs`, type: "wfs", layer: "gemeentegebied" }, wfsGroups, "GetFeature"],
    ["ogc", { dataset: `${OGC}/collections/c`, type: "ogc-api" }, ogcGroups, "/items"],
  ])("%s: every limit and offset is cut from one scan, as a fresh query answers", async (_n, base, route, part) => {
    const pages: Obj[] = [{ limit: 3 }, { limit: 1 }, { limit: 2, offset: 1 }, { limit: 25, offset: 5 }];
    const inputs = pages.map((p) => ({ ...base, group: ["k"], ...p }));
    const together = await session(route, Effect.forEach(inputs, callE));
    expect(fetched(part)).toBe(1);
    expect(together.map((r) => (r.rijen as Obj[]).map((x) => x.k))).toEqual([["c", "b", "a"], ["c"], ["b", "a"], []]);
    for (const [i, input] of inputs.entries()) expect(await session(route, callE(input))).toEqual(together[i] as Obj);
  });

  test("an offset past the largest page still answers", async () => {
    const r = await session(csvGroups, callE({ dataset: CSV, group: ["k"], limit: 5, offset: 1000 }));
    expect(r.rijen).toEqual([]);
    expect(r.totaal).toBe(6);
  });
});

describe("an answer built from stale attribute rows", () => {
  test("is not stored as fresh: a later call still says it is stale", async () => {
    let down = false;
    const route: Route = (u) => {
      if (u.pathname.endsWith("/conformance")) return json({ conformsTo: [] });
      if (u.pathname.endsWith("/queryables")) return json({}, 404);
      if (down) return json({}, 503);
      return json({ features: [{ id: 1, properties: { g: "a" } }], links: [] });
    };
    const input = { dataset: `${OGC}/collections/c`, type: "ogc-api", group: ["g"] };
    const noted = Effect.gen(function* () {
      const ref = yield* Ref.make<StaleNote[]>([]);
      const r = yield* drive(callE(input).pipe(Effect.provideService(StaleNotes, ref)));
      return { r, notes: (yield* Ref.get(ref)).length };
    });
    const out = await runTest(
      Effect.gen(function* () {
        const first = yield* noted;
        down = true;
        yield* TestClock.adjust("20 hours");
        const second = yield* noted;
        yield* TestClock.adjust("50 minutes");
        const third = yield* noted;
        return { first, second, third };
      }),
      { route, clock: "test" },
    );
    expect(out.first.notes).toBe(0);
    expect(out.second.notes).toBeGreaterThan(0);
    expect(out.third.notes).toBeGreaterThan(0);
    expect(out.third.r.rijen).toEqual(out.first.r.rijen);
  });
});
