/** pdok_address: one address with its BAG object and panden. Offline, over fixtures trimmed from live PDOK answers. */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { splitDoelen } from "../../../src/sources/pdok/address.ts";
import { drive, json, runDriven, runDrivenExit, runTest, runTestExit, text, world, type Route } from "../../support/effect.ts";
import { callE, docs, fixture, fixtureDocs, PAND_PATH, pdok } from "./helpers.ts";

const address = (adres: string, geometrie?: boolean) => callE("pdok_address", geometrie === undefined ? { adres } : { adres, geometrie });
const CRS = "punt: lat/lon WGS84 (EPSG:4326) en x/y RD (EPSG:28992)";
const paths = () => world().calls.map((c) => new URL(c.url).pathname.replace("/kadaster/bag/ogc/v2/collections/", "bag:").replace("/bzk/locatieserver/search/v3_1/", "loc:"));

/** The Dam pand with other properties. */
function pandWith(props: Record<string, unknown>): unknown {
  const p = fixture("bag-pand-dam1.json") as { properties: Record<string, unknown> };
  return { ...p, properties: { ...p.properties, ...props } };
}

describe("splitDoelen", () => {
  test.each([
    [null, []],
    ["", []],
    ["woonfunctie", ["woonfunctie"]],
    ["winkelfunctie,woonfunctie", ["winkelfunctie", "woonfunctie"]],
    [" a , b ", ["a", "b"]],
  ])("%j", (input, want) => {
    expect(splitDoelen(input)).toEqual(want);
  });
});

describe("pdok_address: Dam 1, Amsterdam", () => {
  test("three requests: Locatieserver, verblijfsobject, pand; the answer decodes", async () => {
    const r = await runTest(address("Dam 1, Amsterdam"), { route: pdok });
    expect(paths()).toEqual(["loc:free", "bag:verblijfsobject/items", `bag:pand/items/${PAND_PATH.split("/").pop()}`]);
    expect(r).toEqual({
      adres: { weergavenaam: "Dam 1, 1012JS Amsterdam", postcode: "1012JS", huisnummer: 1, huisletter: null, toevoeging: null, adrestype: "hoofdadres", nummeraanduiding: "0363200003761447" },
      object: { soort: "verblijfsobject", identificatie: "0363010003761571", oppervlakteM2: 23820, gebruiksdoelen: ["winkelfunctie"], status: "Verblijfsobject in gebruik" },
      panden: [{ identificatie: "0363100012168052", bouwjaar: 1914, status: "Pand in gebruik", gebruiksdoelen: ["winkelfunctie"], aantalVerblijfsobjecten: 1 }],
      gebied: expect.objectContaining({ gemeente: { code: "GM0363", naam: "Amsterdam" }, buurt: { code: "BU0363AE02", naam: "Oude Kerk e.o." } }),
      percelen: ["ASD04-F-6417", "ASD04-F-7285"],
      punt: { lat: 52.373293, lon: 4.893718, x: 121394, y: 487383 },
      licentie: "BAG: Public Domain Mark 1.0; kadastrale kaart: CC BY 4.0, Kadaster",
      crs: CRS,
      bron: world().calls.map((c) => c.url),
    });
  });

  test("the BAG object is asked by identificatie, as JSON", async () => {
    await runTest(address("Dam 1, Amsterdam"), { route: pdok });
    const u = new URL(world().calls[1]?.url ?? "");
    expect([u.searchParams.get("identificatie"), u.searchParams.get("f")]).toEqual(["0363010003761571", "json"]);
  });

  test("geometry is absent by default and not asked", async () => {
    const r = await runTest(address("Dam 1, Amsterdam"), { route: pdok });
    expect(JSON.stringify(r)).not.toContain("geometrie");
  });

  test("geometrie: true adds the object point and the pand polygon (GeoJSON, lon/lat) and says so in crs", async () => {
    const r = await runTest(address("Dam 1, Amsterdam", true), { route: pdok });
    expect((r.object as { geometrie: { type: string } }).geometrie.type).toBe("Point");
    const g = (r.panden as { geometrie: { type: string; coordinates: number[][][] } }[])[0]?.geometrie;
    expect(g?.type).toBe("Polygon");
    expect(g?.coordinates[0]?.[0]?.[0]).toBeCloseTo(4.89, 1);
    expect(String(r.crs)).toContain("GeoJSON");
  });

  test("a second call comes from the cache; with geometry it is another row", async () => {
    await runTest(Effect.all([address("Dam 1, Amsterdam"), address("Dam 1, Amsterdam"), address("Dam 1, Amsterdam", true)], { concurrency: 1 }), { route: pdok });
    expect(paths().filter((p) => p.startsWith("bag:"))).toHaveLength(4);
    expect(paths().filter((p) => p === "loc:free")).toHaveLength(1);
  });
});

describe("pdok_address: BAG facts", () => {
  const withPand = (pand: unknown): Route => (u, c) => (u.pathname === PAND_PATH ? json(pand) : pdok(u, c));

  test("bouwjaar 1005 is BAG's placeholder: null and a note", async () => {
    const r = await runTest(address("Dam 1, Amsterdam"), { route: withPand(pandWith({ bouwjaar: 1005 })) });
    expect((r.panden as { bouwjaar: number | null }[])[0]?.bouwjaar).toBeNull();
    expect(r.notities).toEqual(["BAG bouwjaar 1005 = unknown (shown as null)"]);
  });

  test("a real bouwjaar has no note", async () => {
    const r = await runTest(address("Dam 1, Amsterdam"), { route: pdok });
    expect(r.notities).toBeUndefined();
  });

  test("several gebruiksdoelen come as an array", async () => {
    const r = await runTest(address("Dam 1, Amsterdam"), { route: withPand(pandWith({ gebruiksdoel: "kantoorfunctie,woonfunctie" })) });
    expect((r.panden as { gebruiksdoelen: string[] }[])[0]?.gebruiksdoelen).toEqual(["kantoorfunctie", "woonfunctie"]);
  });

  test("a pand that fails: fout on that pand, the rest valid, and not cached", async () => {
    const down: Route = (u, c) => (u.pathname === PAND_PATH ? json({}, 404) : pdok(u, c));
    const r = await runDriven(Effect.all([address("Dam 1, Amsterdam"), address("Dam 1, Amsterdam")], { concurrency: 1 }), { route: down });
    const first = r[0];
    expect(first.object).toMatchObject({ identificatie: "0363010003761571", oppervlakteM2: 23820 });
    expect((first.panden as { fout?: string; identificatie: string | null }[])[0]).toMatchObject({ identificatie: null, fout: "pand d901f28c-00ff-5eac-9815-f1d7147cb9cf: HTTP 404" });
    expect(first.percelen).toEqual(["ASD04-F-6417", "ASD04-F-7285"]);
    // the failed part was not stored: the second call asks the BAG again
    expect(paths().filter((p) => p.startsWith("bag:pand"))).toHaveLength(2);
  });

  test("a pand href that is not on the BAG API is not followed", async () => {
    const vbo = fixture("bag-vbo-dam1.json") as { features: { properties: Record<string, unknown> }[] };
    const evil = { ...vbo, features: [{ ...vbo.features[0], properties: { ...vbo.features[0]?.properties, "pand.href": ["https://evil.example/pand/1"] } }] };
    const route: Route = (u, c) => (u.pathname.endsWith("/verblijfsobject/items") ? json(evil) : pdok(u, c));
    const r = await runTest(address("Dam 1, Amsterdam"), { route });
    expect((r.panden as { fout: string }[])[0]?.fout).toContain("not a BAG URL");
    expect(world().calls.some((c) => c.url.includes("evil.example"))).toBe(false);
  });

  test("more than 5 panden: 5 are fetched, meerPanden counts the rest", async () => {
    const vbo = fixture("bag-vbo-dam1.json") as { features: { properties: Record<string, unknown> }[] };
    const href = `https://api.pdok.nl${PAND_PATH}`;
    const many = { ...vbo, features: [{ ...vbo.features[0], properties: { ...vbo.features[0]?.properties, "pand.href": Array.from({ length: 8 }, () => href) } }] };
    const route: Route = (u, c) => (u.pathname.endsWith("/verblijfsobject/items") ? json(many) : pdok(u, c));
    const r = await runTest(address("Dam 1, Amsterdam"), { route });
    expect((r.panden as unknown[]).length).toBe(5);
    expect(r.meerPanden).toBe(3);
    expect(paths().filter((p) => p.startsWith("bag:pand"))).toHaveLength(5);
  });

  test("a ligplaats (BAG id type 02) is asked in its own collection and has no pand", async () => {
    const lig = { ...fixtureDocs("free-dam1.json")[0], adresseerbaarobject_id: "0003020000000001" };
    const feature = { type: "Feature", id: "x", geometry: { type: "Point", coordinates: [6.8, 53.3] }, properties: { identificatie: "0003020000000001", status: "Plaats aangewezen", "pand.href": null } };
    const route: Route = (u) => (u.pathname.endsWith("/free") ? docs(lig) : u.pathname.endsWith("/ligplaats/items") ? json({ features: [feature] }) : undefined);
    const r = await runTest(address("Dam 1, Amsterdam"), { route });
    expect(paths()).toEqual(["loc:free", "bag:ligplaats/items"]);
    expect(r.object).toEqual({ soort: "ligplaats", identificatie: "0003020000000001", oppervlakteM2: null, gebruiksdoelen: [], status: "Plaats aangewezen" });
    expect(r.panden).toEqual([]);
  });

  test("the BAG has no such object: object null and a note, the address part still valid", async () => {
    const route: Route = (u, c) => (u.pathname.endsWith("/verblijfsobject/items") ? json({ features: [] }) : pdok(u, c));
    const r = await runTest(address("Dam 1, Amsterdam"), { route });
    expect(r.object).toBeNull();
    expect(String((r.notities as string[])[0])).toContain("BAG has no verblijfsobject");
    expect((r.adres as { weergavenaam: string }).weergavenaam).toBe("Dam 1, 1012JS Amsterdam");
  });

  test("a BAG answer without its features is refused and not stored, no missing object", async () => {
    let whole = false;
    const route: Route = (u, c) => (u.pathname.endsWith("/verblijfsobject/items") && !whole ? json({ type: "FeatureCollection", code: "ServerError" }) : pdok(u, c));
    const read = address("Dam 1, Amsterdam");
    const r = await runTest(Effect.gen(function* () {
      const refused = yield* Effect.flip(read);
      whole = true;
      return { refused, after: yield* read };
    }), { route });
    expect(r.refused).toMatchObject({ _tag: "UpstreamError", reason: "refused" });
    expect(r.after.object).not.toBeNull();
  });

  test.each([["null"], ["{}"], ['{"code":"ServerError"}'], ['{"properties":null}']])("a pand answered with %s is a fout on that pand, the object stays", async (body) => {
    const route: Route = (u, c) => (u.pathname.includes("/collections/pand/") ? text(body) : pdok(u, c));
    const r = await runTest(address("Dam 1, Amsterdam"), { route });
    expect(r.object).not.toBeNull();
    expect(r.panden).toMatchObject([{ identificatie: null, fout: expect.stringContaining("no properties in the answer from api.pdok.nl") }]);
  });

  test("a doc without a BAG object id is an input error", async () => {
    const doc = { ...fixtureDocs("free-dam1.json")[0] };
    delete doc.adresseerbaarobject_id;
    const exit = await runTestExit(address("Dam 1, Amsterdam"), { route: () => docs(doc) });
    expect(JSON.stringify(exit)).toContain("no BAG object");
  });
});

describe("pdok_address: input", () => {
  test("a BAG verblijfsobject id: one Locatieserver request on adresseerbaarobject_id", async () => {
    await runTest(address("0363010003761571"), { route: pdok });
    expect(new URL(world().calls[0]?.url ?? "").searchParams.get("fq")).toBe("adresseerbaarobject_id:0363010003761571");
  });

  test("a letter and toevoeging go to the Locatieserver as fq", async () => {
    await runTest(address("Dam 1B-01, Goes"), { route: pdok });
    expect(new URL(world().calls[0]?.url ?? "").searchParams.get("fq")).toContain('huisletter:"B" AND huisnummertoevoeging:("01" OR "1")');
  });

  test.each(["Amsterdam", "Dam, Amsterdam", "3511AE"])("%s is no address: input error pointing to pdok_locate, no request", async (input) => {
    const exit = await runTestExit(address(input), { route: pdok });
    expect(JSON.stringify(exit)).toContain("pdok_locate");
    expect(world().calls).toHaveLength(0);
  });

  test("several addresses match: input error listing them, no BAG request", async () => {
    const many = [{ weergavenaam: "Dam 1B-01, Goes", huisletter: "B", huisnummertoevoeging: "01" }, { weergavenaam: "Dam 1B-02, Goes", huisletter: "B", huisnummertoevoeging: "02" }];
    const exit = await runTestExit(address("Dam 1"), { route: () => docs(...many) });
    expect(JSON.stringify(exit)).toContain("Dam 1B-02, Goes");
    expect(world().calls).toHaveLength(1);
  });

  test("a pand id is no address id", async () => {
    const exit = await runTestExit(address("0363100012168052"), { route: pdok });
    expect(JSON.stringify(exit)).toContain("is not an address id");
  });

  test("a fuzzy match is flagged", async () => {
    const route: Route = (u, c) => (u.searchParams.get("fq")?.includes("straatnaam") ? docs() : pdok(u, c));
    const r = await runTest(address("Dam 1, Amsterdam"), { route });
    expect(r.benadering).toBe(true);
  });
});

describe("pdok_address: failures and the cache", () => {
  test("a BAG 500 on the verblijfsobject is an UpstreamError", async () => {
    const route: Route = (u, c) => (u.pathname.endsWith("/verblijfsobject/items") ? json({}, 500) : pdok(u, c));
    const exit = await runDrivenExit(address("Dam 1, Amsterdam"), { route });
    expect(JSON.stringify(exit)).toContain("UpstreamError");
  });

  test("a Locatieserver 500 is an UpstreamError", async () => {
    const exit = await runDrivenExit(address("Dam 1, Amsterdam"), { route: () => json({}, 500) });
    expect(JSON.stringify(exit)).toContain("UpstreamError");
  });

  test("after the TTL a failing PDOK answers from the stored rows", async () => {
    let down = false;
    const route: Route = (u, c) => (down ? json({}, 500) : pdok(u, c));
    const [fresh, stale] = await runTest(
      drive(
        Effect.gen(function* () {
          const a = yield* address("Dam 1, Amsterdam");
          down = true;
          yield* TestClock.adjust("8 days");
          return [a, yield* address("Dam 1, Amsterdam")] as const;
        }),
      ),
      { route, clock: "test" },
    );
    expect(stale).toEqual(fresh);
  });
});
