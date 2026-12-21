/** pdok_features: objects of one collection around a point or in a bbox. Offline, over fixtures trimmed from live PDOK answers. */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { rdToWgs84 } from "../../../src/lib/rd.ts";
import { cqlFilter } from "../../../src/sources/pdok/features.ts";
import { drive, json, runDrivenExit, runTest, runTestExit, world, type Route } from "../../support/effect.ts";
import { callE, fixture, locatieserver } from "./helpers.ts";

const features = (input: Record<string, unknown>) => callE("pdok_features", input);
const urlOf = (i: number) => new URL(world().calls[i]?.url ?? "");
const PAND_STATUS = "status NOT IN ('Pand gesloopt','Niet gerealiseerd pand','Pand ten onrechte opgevoerd')";
const BBOX = [4.89, 52.37, 4.895, 52.374];
const CRS = "punt: lat/lon WGS84 (EPSG:4326) en x/y RD (EPSG:28992)";
type Page = { features: unknown[]; links: { rel: string }[] };

const FILES: Record<string, string> = {
  "/kadaster/bag/ogc/v2/collections/pand/items": "features-bag-pand.json",
  "/kadaster/bag/ogc/v2/collections/verblijfsobject/items": "features-bag-vbo.json",
  "/kadaster/bag/ogc/v2/collections/standplaats/items": "features-bag-standplaats.json",
  "/kadaster/bag/ogc/v2/collections/ligplaats/items": "features-bag-ligplaats.json",
  "/kadaster/brk-kadastrale-kaart/ogc/v1/collections/perceel/items": "features-brk-perceel.json",
};

/** The OGC APIs and the Locatieserver reverse as the fixtures recorded them. */
const upstream: Route = (u, c) => {
  const file = FILES[u.pathname];
  if (file) return json(fixture(file));
  if (u.pathname.endsWith("/reverse")) return json(fixture("reverse-perceel-straal.json"));
  return locatieserver(u, c);
};

/** The pand fixture with a next link, as PDOK answers a page that is not the last. */
function withNext(name: string): Route {
  return (u) => {
    const page = fixture(name) as Page;
    return json({ ...page, links: [...page.links, { rel: "next" }] });
  };
}

describe("cqlFilter", () => {
  test.each<[Record<string, unknown>, string | undefined]>([
    [{ collectie: "pand" }, undefined],
    [{ collectie: "pand", bouwjaar: "1990" }, "bouwjaar = 1990"],
    [{ collectie: "pand", bouwjaar: "1900-1950" }, "bouwjaar >= 1900 AND bouwjaar <= 1950"],
    [{ collectie: "pand", bouwjaar: ">=2000" }, "bouwjaar >= 2000"],
    [{ collectie: "pand", bouwjaar: "<1900" }, "bouwjaar < 1900 AND bouwjaar <> 1005"],
    [{ collectie: "pand", gebruiksdoel: "Woonfunctie" }, "gebruiksdoel LIKE '%woonfunctie%'"],
    [{ collectie: "pand", gebruiksdoel: "overige gebruiksfunctie", bouwjaar: "1990" }, "bouwjaar = 1990 AND gebruiksdoel LIKE '%overige gebruiksfunctie%'"],
    [{ collectie: "verblijfsobject", gebruiksdoel: "winkelfunctie", minOppervlakte: 100 }, "gebruiksdoel LIKE '%winkelfunctie%' AND oppervlakte >= 100"],
  ])("%j", (input, want) => {
    expect(cqlFilter(input as never)).toBe(want);
  });

  test.each<[Record<string, unknown>, string]>([
    [{ collectie: "verblijfsobject", bouwjaar: "1990" }, "applies to: pand"],
    [{ collectie: "perceel", gebruiksdoel: "woonfunctie" }, "applies to: pand, verblijfsobject"],
    [{ collectie: "pand", minOppervlakte: 10 }, "applies to: verblijfsobject"],
    [{ collectie: "ligplaats", bouwjaar: "1990" }, "does not apply to ligplaats"],
    [{ collectie: "pand", gebruiksdoel: "x') OR ('1'='1" }, "woonfunctie"],
    [{ collectie: "pand", bouwjaar: "vroeger" }, "1900-1950"],
    [{ collectie: "pand", bouwjaar: "1950-1900" }, "runs backwards"],
  ])("%j is refused", (input, text) => {
    let seen = "";
    try {
      cqlFilter(input as never);
    } catch (e) {
      seen = JSON.stringify(e);
    }
    expect(seen).toContain(text);
  });
});

describe("pdok_features: bij, BAG", () => {
  test("one request after a coordinate; rows sorted by distance, cut by radius, with afstandM", async () => {
    const r = await runTest(features({ collectie: "pand", bij: "52.37345,4.8921", straalM: 250 }), { route: upstream });
    expect(world().calls).toHaveLength(1);
    const u = urlOf(0);
    expect(u.searchParams.get("limit")).toBe("1000");
    expect(u.searchParams.get("f")).toBe("json");
    const items = r.items as { identificatie: string; afstandM: number }[];
    expect(items.map((i) => i.identificatie).sort()).toEqual(["0363100012165118", "0363100012165128", "0363100012165129"]);
    expect(items.map((i) => i.afstandM)).toEqual([...items.map((i) => i.afstandM)].sort((a, b) => a - b));
    expect(r.aantal).toBe(3);
    expect(r.onvolledig).toBeUndefined();
    expect(r.crs).toBe(CRS);
    expect(r.bij).toBe("52.37345,4.8921");
    expect(r.licentie).toBe("BAG: Public Domain Mark 1.0");
    expect((r.bron as string[]).map((b) => new URL(b).href)).toEqual([new URL(world().calls[0]?.url ?? "").href]);
  });

  test("the radius cuts: a small circle keeps only the near rows", async () => {
    const all = await runTest(features({ collectie: "pand", bij: "52.37345,4.8921", straalM: 250 }), { route: upstream });
    const dist = (all.items as { afstandM: number }[]).map((i) => i.afstandM);
    const mid = (dist[0] as number) + 0.1;
    const r = await runTest(features({ collectie: "pand", bij: "52.37345,4.8921", straalM: Math.max(1, Math.floor(mid)) }), { route: upstream });
    expect((r.items as unknown[]).length).toBeLessThan(3);
    for (const i of r.items as { afstandM: number }[]) expect(i.afstandM).toBeLessThanOrEqual(Math.max(1, Math.floor(mid)));
  });

  test("limit truncates after sorting, meer counts the rest", async () => {
    const r = await runTest(features({ collectie: "pand", bij: "52.37345,4.8921", straalM: 250, limit: 1 }), { route: upstream });
    expect((r.items as unknown[]).length).toBe(1);
    expect(r.meer).toBe(2);
  });

  test("a next link: onvolledig with the shrink hint", async () => {
    const r = await runTest(features({ collectie: "pand", bij: "52.37345,4.8921", straalM: 250 }), { route: withNext("features-bag-pand.json") });
    expect(r.onvolledig).toBe(true);
    expect(JSON.stringify(r.notities)).toContain("shrink straalM");
  });

  test("the request box covers the circle and carries the CQL2 filter", async () => {
    await runTest(features({ collectie: "pand", bij: "52.37345,4.8921", straalM: 100, bouwjaar: "1900-1950" }), { route: upstream });
    const u = urlOf(0);
    const [minLon, minLat, maxLon, maxLat] = (u.searchParams.get("bbox") ?? "").split(",").map(Number) as [number, number, number, number];
    expect(minLat).toBeLessThan(52.37345 - 100 / 111_700);
    expect(maxLat).toBeGreaterThan(52.37345 + 100 / 111_700);
    expect(minLon).toBeLessThan(4.8921);
    expect(maxLon).toBeGreaterThan(4.8921);
    expect(u.searchParams.get("filter")).toBe(`bouwjaar >= 1900 AND bouwjaar <= 1950 AND ${PAND_STATUS}`);
    expect(u.searchParams.get("filter-lang")).toBe("cql2-text");
  });

  test("RD input is used as a point without a lookup", async () => {
    await runTest(features({ collectie: "pand", bij: "121400 487400" }), { route: upstream });
    expect(world().calls).toHaveLength(1);
    expect(urlOf(0).pathname).toContain("/pand/items");
  });

  test("an address is geocoded first: 2 requests", async () => {
    const r = await runTest(features({ collectie: "pand", bij: "Dam 1, Amsterdam" }), { route: upstream });
    expect(world().calls).toHaveLength(2);
    expect(urlOf(0).pathname).toContain("/locatieserver/");
    expect(r.bij).toContain("Dam 1");
  });

  test.each([
    ["a place", "Amsterdam", { type: "woonplaats", weergavenaam: "Woonplaats Amsterdam", centroide_ll: "POINT(4.8926 52.3731)" }],
    ["a street", "Damrak", { type: "weg", weergavenaam: "Damrak, Amsterdam", centroide_ll: "POINT(4.8926 52.3731)" }],
  ])("%s is no centre: input error with the hint, no OGC request", async (_n, bij, doc) => {
    const route: Route = (u, c) => (u.pathname.endsWith("/free") ? json({ response: { numFound: 1, docs: [doc] } }) : upstream(u, c));
    const exit = await runTestExit(features({ collectie: "pand", bij }), { route });
    const f = JSON.stringify(exit);
    expect(f).toContain("not an address");
    expect(f).toContain("landmarks");
    expect(world().calls.every((c) => c.url.includes("/locatieserver/"))).toBe(true);
  });

  test("an approximate address match is no centre either: another object would answer", async () => {
    const doc = { type: "adres", weergavenaam: "Martinistraat 2, Groningen", centroide_ll: "POINT(6.56 53.22)" };
    const route: Route = (u, c) => (u.pathname.endsWith("/free") ? json({ response: { numFound: 1, docs: u.searchParams.get("fq")?.includes("straatnaam") ? [] : [doc] } }) : upstream(u, c));
    const exit = await runTestExit(features({ collectie: "pand", bij: "Martinitoren 2, Groningen" }), { route });
    expect(JSON.stringify(exit)).toContain("closest match");
    expect(world().calls.every((c) => c.url.includes("/locatieserver/"))).toBe(true);
  });

  test("the box has at most 6 decimals", async () => {
    await runTest(features({ collectie: "pand", bij: "52.3734512345,4.8921098765", straalM: 77 }), { route: upstream });
    const box = (urlOf(0).searchParams.get("bbox") ?? "").split(",");
    for (const n of box) expect(n.split(".")[1]?.length ?? 0).toBeLessThanOrEqual(6);
  });
});

describe("pdok_features: bij measures to the outline, not to a point", () => {
  /** One 120 m square pand (RD metres around the centre) and one small pand 40 m east of the centre. */
  function square(cx: number, cy: number, half: number): { type: string; coordinates: number[][][] } {
    const ring = [[cx - half, cy - half], [cx + half, cy - half], [cx + half, cy + half], [cx - half, cy + half], [cx - half, cy - half]];
    return { type: "Polygon", coordinates: [ring] };
  }
  const CENTRE = { x: 121400, y: 487400 };
  const props = (id: string) => ({ identificatie: id, bouwjaar: 1914, status: "Pand in gebruik", gebruiksdoel: "woonfunctie", aantal_verblijfsobjecten: 1 });
  const rdRoute: Route = () =>
    json({
      features: [
        { type: "Feature", geometry: square(CENTRE.x + 40, CENTRE.y, 2), properties: props("small") },
        // the centre lies inside the big pand, 55 m from its middle: its representative point is beyond a 50 m radius
        { type: "Feature", geometry: square(CENTRE.x + 55, CENTRE.y, 60), properties: props("big") },
        { type: "Feature", geometry: square(CENTRE.x - 200, CENTRE.y, 10), properties: props("far") },
      ],
      links: [],
    });

  test("a pand that contains the point is 0 m away and comes first, whatever its middle", async () => {
    const r = await runTest(features({ collectie: "pand", bij: `${CENTRE.x} ${CENTRE.y}`, straalM: 50, crs: "rd" }), { route: rdRoute });
    const items = r.items as { identificatie: string; afstandM: number }[];
    expect(items.map((i) => [i.identificatie, i.afstandM])).toEqual([["big", 0], ["small", 38]]);
  });

  test("in WGS84 the same: the outline is projected to RD for the distance", async () => {
    const wgs = (g: { type: string; coordinates: number[][][] }) => ({ ...g, coordinates: g.coordinates.map((ring) => ring.map(([x, y]) => { const w = rdToWgs84(x as number, y as number); return [w.lon, w.lat]; })) });
    const route: Route = () =>
      json({
        features: [{ type: "Feature", geometry: wgs(square(CENTRE.x + 55, CENTRE.y, 60)), properties: props("big") }, { type: "Feature", geometry: wgs(square(CENTRE.x + 40, CENTRE.y, 2)), properties: props("small") }],
        links: [],
      });
    const w = rdToWgs84(CENTRE.x, CENTRE.y);
    const r = await runTest(features({ collectie: "pand", bij: `${w.lat},${w.lon}`, straalM: 50 }), { route });
    const items = r.items as { identificatie: string; afstandM: number }[];
    expect(items.map((i) => i.identificatie)).toEqual(["big", "small"]);
    expect(items[0]?.afstandM).toBe(0);
    expect(items[1]?.afstandM).toBeCloseTo(38, 0);
  });
});

describe("pdok_features: status", () => {
  test.each([
    ["pand", PAND_STATUS],
    ["verblijfsobject", "status NOT IN ('Verblijfsobject ingetrokken','Niet gerealiseerd verblijfsobject','Verblijfsobject ten onrechte opgevoerd')"],
    ["ligplaats", "status NOT IN ('Plaats ingetrokken')"],
    ["standplaats", "status NOT IN ('Plaats ingetrokken')"],
  ])("%s: demolished, never built and withdrawn objects are filtered out, and the note says so", async (collectie, filter) => {
    const r = await runTest(features({ collectie, bbox: BBOX }), { route: upstream });
    expect(urlOf(0).searchParams.get("filter")).toBe(filter);
    expect(JSON.stringify(r.notities)).toContain("not listed: demolished, withdrawn and never-built objects");
  });

  test("perceel has no status: no filter, no note", async () => {
    const r = await runTest(features({ collectie: "perceel", bbox: BBOX }), { route: upstream });
    expect(urlOf(0).searchParams.has("filter")).toBe(false);
    expect(JSON.stringify(r.notities ?? [])).not.toContain("not listed");
  });
});

describe("pdok_features: row shapes", () => {
  const rows = async (collectie: string, extra: Record<string, unknown> = {}) =>
    (await runTest(features({ collectie, bbox: BBOX, ...extra }), { route: upstream })).items as Record<string, unknown>[];

  test("pand", async () => {
    const [first] = await rows("pand");
    expect(first).toEqual({
      identificatie: "0363100012165118",
      bouwjaar: 1927,
      status: expect.any(String),
      gebruiksdoelen: ["bijeenkomstfunctie", "logiesfunctie", "winkelfunctie"],
      aantalVerblijfsobjecten: expect.any(Number),
      punt: { lat: expect.any(Number), lon: expect.any(Number), x: expect.any(Number), y: expect.any(Number) },
    });
  });

  test("verblijfsobject: oppervlakte, doelen as array, address string", async () => {
    const [first] = await rows("verblijfsobject");
    expect(first).toMatchObject({ identificatie: "0363010000695041", oppervlakteM2: 516, gebruiksdoelen: ["winkelfunctie"], status: expect.any(String) });
    expect(Object.keys(first ?? {})).toEqual(["identificatie", "oppervlakteM2", "gebruiksdoelen", "status", "adres", "punt"]);
  });

  test.each(["ligplaats", "standplaats"])("%s", async (c) => {
    const [first] = await rows(c);
    expect(Object.keys(first ?? {})).toEqual(["identificatie", "status", "adres", "punt"]);
    expect((first?.punt as { lat: number }).lat).toBeGreaterThan(52);
  });

  test("perceel from the BRK: id from code-sectie-nummer, same keys as pdok_parcel", async () => {
    const [first] = await rows("perceel");
    expect(first).toEqual({
      identificatie: expect.stringMatching(/^ASD04-F-\d+$/),
      kadastraleGemeente: { code: "ASD04", naam: "Amsterdam" },
      sectie: "F",
      perceelnummer: expect.any(Number),
      grootteM2: expect.any(Number),
      soortGrootte: "Vastgesteld",
      punt: expect.objectContaining({ lat: expect.any(Number), x: expect.any(Number) }),
    });
    expect(urlOf(0).pathname).toContain("brk-kadastrale-kaart");
    const parcel = await runTest(callE("pdok_parcel", { locatie: "Dam 1, Amsterdam" }), { route: locatieserver });
    expect(Object.keys(first ?? {}).sort()).toEqual(Object.keys((parcel.percelen as object[])[0] ?? {}).sort());
  });

  test("missing values are null, never absent", async () => {
    const page = fixture("features-bag-pand.json") as { features: { properties: Record<string, unknown> }[] };
    const f = page.features[0] as { properties: Record<string, unknown> };
    const route: Route = () => json({ ...page, features: [{ ...f, properties: { identificatie: "1" } }] });
    const r = await runTest(features({ collectie: "pand", bbox: BBOX }), { route });
    expect((r.items as unknown[])[0]).toMatchObject({ bouwjaar: null, status: null, gebruiksdoelen: [], aantalVerblijfsobjecten: null });
  });

  test("bouwjaar 1005 is null with a note", async () => {
    const page = fixture("features-bag-pand.json") as { features: { properties: Record<string, unknown> }[] };
    const f = page.features[0] as { properties: Record<string, unknown> };
    const route: Route = () => json({ ...page, features: [{ ...f, properties: { ...f.properties, bouwjaar: 1005 } }] });
    const r = await runTest(features({ collectie: "pand", bbox: BBOX }), { route });
    expect((r.items as { bouwjaar: unknown }[])[0]?.bouwjaar).toBeNull();
    expect(JSON.stringify(r.notities)).toContain("1005");
  });
});

describe("pdok_features: bij, perceel", () => {
  test("Locatieserver reverse sorted by distance; limit+1 rows asked; afstandM per row", async () => {
    const r = await runTest(features({ collectie: "perceel", bij: "52.3731,4.8926", straalM: 100, limit: 3 }), { route: upstream });
    expect(world().calls).toHaveLength(1);
    const u = urlOf(0);
    expect([u.searchParams.getAll("type"), u.searchParams.get("distance"), u.searchParams.get("rows")]).toEqual([["perceel"], "100", "4"]);
    const items = r.items as { identificatie: string; afstandM: number }[];
    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({ identificatie: "ASD04-F-6685", afstandM: 0 });
    expect(items.map((i) => i.afstandM)).toEqual([...items.map((i) => i.afstandM)].sort((a, b) => a - b));
    // the Locatieserver counts only the rows it returns: more than limit is "incomplete", not "meer N"
    expect(r.meer).toBeUndefined();
    expect(r.onvolledig).toBe(true);
    expect(JSON.stringify(r.notities)).toContain("more percelen lie within the radius");
    expect(r.licentie).toBe("CC BY 4.0, Kadaster");
  });

  test("the geometry field follows crs", async () => {
    await runTest(features({ collectie: "perceel", bij: "52.3731,4.8926", geometrie: true, crs: "rd" }), { route: upstream });
    expect(urlOf(0).searchParams.get("fl")).toContain("geometrie_rd");
    expect(urlOf(0).searchParams.get("fl")).not.toContain("geometrie_ll");
  });
});

describe("pdok_features: bbox", () => {
  test("limit items in server order, no sorting, no afstandM", async () => {
    const r = await runTest(features({ collectie: "pand", bbox: BBOX, limit: 2 }), { route: upstream });
    const u = urlOf(0);
    expect([u.searchParams.get("limit"), u.searchParams.get("bbox")]).toEqual(["2", "4.89,52.37,4.895,52.374"]);
    const items = r.items as Record<string, unknown>[];
    expect(items.map((i) => i.identificatie)).toEqual(["0363100012165118", "0363100012165128"]);
    expect(items.every((i) => !("afstandM" in i))).toBe(true);
    expect(r.bij).toBeUndefined();
  });

  test("a next link: onvolledig and the not-sorted note", async () => {
    const r = await runTest(features({ collectie: "pand", bbox: BBOX }), { route: withNext("features-bag-pand.json") });
    expect(r.onvolledig).toBe(true);
    expect(JSON.stringify(r.notities)).toContain("not sorted and not complete");
  });

  test("no next link: no onvolledig", async () => {
    const r = await runTest(features({ collectie: "pand", bbox: BBOX }), { route: upstream });
    expect(r.onvolledig).toBeUndefined();
  });
});

describe("pdok_features: input errors", () => {
  test.each<[string, Record<string, unknown>, string]>([
    ["neither bij nor bbox", { collectie: "pand" }, "exactly one of bij and bbox"],
    ["both", { collectie: "pand", bij: "52.37,4.89", bbox: BBOX }, "exactly one of bij and bbox"],
    ["bbox too big", { collectie: "pand", bbox: [4.8, 52.3, 4.9, 52.4] }, "bbox too big"],
    ["bbox reversed", { collectie: "pand", bbox: [4.9, 52.4, 4.8, 52.3] }, "min below max"],
    ["filter not for the collection", { collectie: "perceel", bbox: BBOX, bouwjaar: "1990" }, "applies to: pand"],
    ["unknown gebruiksdoel", { collectie: "pand", bbox: BBOX, gebruiksdoel: "villa" }, "winkelfunctie"],
  ])("%s", async (_n, input, text) => {
    const exit = await runTestExit(features(input), { route: upstream });
    expect(JSON.stringify(exit)).toContain(text);
    expect(world().calls).toHaveLength(0);
  });

  test("schema: straalM over 250, limit over 100, bbox of 3 numbers, unknown collectie", async () => {
    for (const bad of [{ straalM: 251 }, { limit: 101 }, { bbox: [1, 2, 3] }, { collectie: "woonplaats" }]) {
      const exit = await runTestExit(features({ collectie: "pand", bij: "52.37,4.89", ...bad }), { route: upstream });
      expect(exit._tag).toBe("Failure");
    }
  });
});

describe("pdok_features: geometry and crs", () => {
  test("absent by default", async () => {
    const r = await runTest(features({ collectie: "pand", bbox: BBOX }), { route: upstream });
    expect((r.items as Record<string, unknown>[]).every((i) => !("geometrie" in i))).toBe(true);
    expect(r.crs).toBe(CRS);
  });

  test("geometrie: true adds GeoJSON and says so in crs", async () => {
    const r = await runTest(features({ collectie: "pand", bbox: BBOX, geometrie: true }), { route: upstream });
    const g = (r.items as { geometrie?: { type: string } }[])[0]?.geometrie;
    expect(g?.type).toBe("Polygon");
    expect(String(r.crs)).toContain("GeoJSON");
  });

  test("crs rd: PDOK is asked for EPSG:28992, x/y are the API's, lat/lon converted", async () => {
    const page = fixture("features-bag-standplaats.json") as { features: { geometry: { type: string; coordinates: unknown } }[] };
    const rdRoute: Route = (u) => json({ ...page, features: [{ ...(page.features[0] as object), geometry: { type: "Point", coordinates: [121500.5, 487250.5] } }], links: [] });
    const r = await runTest(features({ collectie: "standplaats", bbox: BBOX, crs: "rd" }), { route: rdRoute });
    expect(urlOf(0).searchParams.get("crs")).toBe("http://www.opengis.net/def/crs/EPSG/0/28992");
    const p = (r.items as { punt: { x: number; y: number; lat: number; lon: number } }[])[0]?.punt;
    expect(p).toMatchObject({ x: 121500.5, y: 487250.5 });
    expect(p?.lat).toBeCloseTo(52.37, 1);
    expect(String(r.crs)).toContain("RD");
  });

  test("wgs84 does not send a crs parameter", async () => {
    await runTest(features({ collectie: "pand", bbox: BBOX }), { route: upstream });
    expect(urlOf(0).searchParams.has("crs")).toBe(false);
  });

  test("geometry has its own cache row", async () => {
    await runTest(Effect.all([features({ collectie: "pand", bbox: BBOX, geometrie: true }), features({ collectie: "pand", bbox: BBOX })], { concurrency: 1 }), { route: upstream });
    expect(world().calls).toHaveLength(2);
  });

  test("the same call twice is one request", async () => {
    await runTest(Effect.all([features({ collectie: "pand", bbox: BBOX }), features({ collectie: "pand", bbox: BBOX })], { concurrency: 1 }), { route: upstream });
    expect(world().calls).toHaveLength(1);
  });
});

describe("pdok_features: failures and the cache", () => {
  test("an upstream 500 is an UpstreamError", async () => {
    const exit = await runDrivenExit(features({ collectie: "pand", bbox: BBOX }), { route: () => json({}, 500) });
    expect(JSON.stringify(exit)).toContain("UpstreamError");
  });

  test("after the TTL a failing PDOK answers from the stored row", async () => {
    let down = false;
    const route: Route = (u, c) => (down ? json({}, 500) : upstream(u, c));
    const [fresh, stale] = await runTest(
      drive(
        Effect.gen(function* () {
          const a = yield* features({ collectie: "pand", bbox: BBOX });
          down = true;
          yield* TestClock.adjust("2 days");
          return [a, yield* features({ collectie: "pand", bbox: BBOX })] as const;
        }),
      ),
      { route, clock: "test" },
    );
    expect(stale).toEqual(fresh);
  });
});

describe("pdok_features: bij, another limit", () => {
  const at = { bij: "52.37345,4.8921", straalM: 250 };
  const itemCalls = () => world().calls.filter((c) => c.url.includes("/items")).length;

  test("BAG: cut from the same cached circle; geometrie has its own entry", async () => {
    const out = await runTest(
      Effect.gen(function* () {
        const all = yield* features({ collectie: "pand", ...at, limit: 100 });
        const one = yield* features({ collectie: "pand", ...at, limit: 1 });
        const calls = itemCalls();
        const geo = yield* features({ collectie: "pand", ...at, limit: 1, geometrie: true });
        return { all, one, calls, geo };
      }),
      { route: upstream },
    );
    const items = out.all.items as unknown[];
    expect(items.length).toBeGreaterThan(1);
    expect(out.calls).toBe(1);
    expect(out.one.items).toEqual(items.slice(0, 1));
    expect([out.one.aantal, out.one.meer, out.all.meer]).toEqual([1, items.length - 1, undefined]);
    expect(itemCalls()).toBe(2);
  });

  test("a bbox still asks the server for its limit", async () => {
    await runTest(Effect.forEach([1, 2], (limit) => features({ collectie: "pand", bbox: BBOX, limit })), { route: upstream });
    expect(itemCalls()).toBe(2);
  });
});
