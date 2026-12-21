/** pdok_locate: the areas that contain a point or an address. Offline, over fixtures trimmed from live PDOK answers. */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { drive, json, runDrivenExit, runTest, runTestExit, world, type Route } from "../../support/effect.ts";
import { callE, docs, fixtureDocs, locatieserver } from "./helpers.ts";

const locate = (locatie: string) => callE("pdok_locate", { locatie });
const param = (i: number, k: string) => new URL(world().calls[i]?.url ?? "").searchParams.get(k);

describe("pdok_locate: a point", () => {
  test("WGS84: the containing areas with code and name, the perceel, the nearest address; two requests", async () => {
    const r = await runTest(locate("52.3731,4.8926"), { route: locatieserver });
    expect(r).toEqual({
      punt: { lat: 52.3731, lon: 4.8926, x: expect.any(Number), y: expect.any(Number) },
      gebied: {
        provincie: { code: "PV27", naam: "Noord-Holland" },
        gemeente: { code: "GM0363", naam: "Amsterdam" },
        woonplaats: { code: "3594", naam: "Amsterdam" },
        wijk: { code: "WK0363AD", naam: "Burgwallen-Nieuwe Zijde" },
        buurt: { code: "BU0363AD05", naam: "Nieuwe Kerk e.o." },
        waterschap: { code: "11", naam: "Waterschap Amstel, Gooi en Vecht" },
      },
      percelen: ["ASD04-F-6685"],
      dichtstbijzijndAdres: { naam: "Dam 2, 1012NP Amsterdam", afstandM: 41 },
      licentie: "kadastrale kaart: CC BY 4.0, Kadaster",
      crs: "punt: lat/lon WGS84 (EPSG:4326) en x/y RD (EPSG:28992)",
      bron: [expect.stringContaining("/reverse?"), expect.stringContaining("/reverse?")],
    });
    expect((r.punt as { x: number }).x).toBeCloseTo(121_300, -3);
    expect(world().calls).toHaveLength(2);
  });

  test("the area request asks every area type and perceel at distance 0; the address request the nearest within 250 m", async () => {
    await runTest(locate("52.3731,4.8926"), { route: locatieserver });
    const calls = [0, 1].map((i) => ({ types: new URL(world().calls[i]?.url ?? "").searchParams.getAll("type"), distance: param(i, "distance"), rows: param(i, "rows") }));
    const areas = calls.find((c) => c.types.length > 1);
    expect(areas).toEqual({ types: ["provincie", "gemeente", "woonplaats", "wijk", "buurt", "waterschap", "perceel"], distance: "0", rows: "20" });
    expect(calls.find((c) => c.types[0] === "adres")).toEqual({ types: ["adres"], distance: "250", rows: "1" });
  });

  test("RD x,y: asked as X and Y, the WGS84 point converted", async () => {
    const r = await runTest(locate("121310 487361"), { route: locatieserver });
    expect([param(0, "X"), param(0, "Y"), param(0, "lat")]).toEqual(["121310", "487361", null]);
    const punt = r.punt as { lat: number; lon: number; x: number; y: number };
    expect(punt.lat).toBeCloseTo(52.3731, 3);
    expect(punt.lon).toBeCloseTo(4.8925, 3);
    expect(punt.x).toBe(121310);
  });

  test("lon,lat is swapped and says so", async () => {
    const r = await runTest(locate("4.8926 52.3731"), { route: locatieserver });
    expect(r.notities).toContain("read as lon,lat and swapped to lat,lon");
    expect((r.punt as { lat: number }).lat).toBe(52.3731);
  });

  test("no address within 250 m: dichtstbijzijndAdres is null; no perceel: an empty list", async () => {
    const route: Route = (u) => (u.searchParams.getAll("type").join() === "adres" ? docs() : u.searchParams.getAll("type").length > 1 ? docs(...fixtureDocs("reverse-areas-dam.json").filter((d) => d.type !== "perceel")) : undefined);
    const r = await runTest(locate("52.3731,4.8926"), { route });
    expect(r.dichtstbijzijndAdres).toBeNull();
    expect(r.percelen).toEqual([]);
  });

  test("an area missing in the answer is null in gebied (no wijk, no buurt)", async () => {
    const route: Route = (u) => (u.searchParams.getAll("type").join() === "adres" ? docs() : docs(...fixtureDocs("reverse-areas-dam.json").filter((d) => !["wijk", "buurt"].includes(String(d.type)))));
    const r = await runTest(locate("52.3731,4.8926"), { route });
    expect(r.gebied).toMatchObject({ wijk: null, buurt: null, gemeente: { code: "GM0363" } });
  });

  test("a point in the sea (no gemeente): input error", async () => {
    const exit = await runTestExit(locate("53.2,4.0"), { route: () => docs() });
    expect(JSON.stringify(exit)).toContain("outside Dutch land");
  });

  test.each(["3511 99", "10 10"])("%s is no address: a postcode needs its two letters", async (input) => {
    const exit = await runTestExit(locate(input), { route: () => docs() });
    expect(JSON.stringify(exit)).toContain("a postcode needs its two letters");
    expect(JSON.stringify(exit)).toContain("3511AB 99");
    expect(world().calls).toHaveLength(0);
  });

  test.each(["60,5"])("%s is no point in the Netherlands and no address: input error naming both", async (input) => {
    const exit = await runTestExit(locate(input), { route: () => docs() });
    const f = JSON.stringify(exit);
    expect(f).toContain("neither a point in the Netherlands nor an address");
    expect(f).toContain("RD x,y");
  });

  test("two numbers outside the country that are a postcode with letters ('3511AB 99') are an address", async () => {
    const r = await runTest(locate("3511AB 99"), { route: locatieserver });
    expect(r.adres).toBe("Dam 1, 1012JS Amsterdam");
  });
});

describe("pdok_locate: an address", () => {
  test("one request: codes and names from the doc, the linked parcels, the doc's point in both systems", async () => {
    const r = await runTest(locate("Dam 1, Amsterdam"), { route: locatieserver });
    expect(world().calls).toHaveLength(1);
    expect(r).toMatchObject({
      adres: "Dam 1, 1012JS Amsterdam",
      punt: { lat: 52.373293, lon: 4.893718, x: 121394, y: 487383 },
      gebied: {
        gemeente: { code: "GM0363", naam: "Amsterdam" },
        wijk: { code: "WK0363AE", naam: "Burgwallen-Oude Zijde" },
        buurt: { code: "BU0363AE02", naam: "Oude Kerk e.o." },
        woonplaats: { code: "3594", naam: "Amsterdam" },
        provincie: { code: "PV27", naam: "Noord-Holland" },
        waterschap: { code: "11", naam: "Waterschap Amstel, Gooi en Vecht" },
      },
      percelen: ["ASD04-F-6417", "ASD04-F-7285"],
      crs: "punt: lat/lon WGS84 (EPSG:4326) en x/y RD (EPSG:28992)",
    });
    expect(r.bron).toEqual([world().calls[0]?.url]);
    expect(r.dichtstbijzijndAdres).toBeUndefined();
    expect(r.benadering).toBeUndefined();
    expect(r.notities).toBeUndefined();
    expect(r.licentie).toBe("kadastrale kaart: CC BY 4.0, Kadaster");
  });

  test("more than 10 linked parcels: the first 10 and the count of the rest", async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `ASD04-F-${i + 1}`);
    const doc = { ...fixtureDocs("free-dam1.json")[0], gekoppeld_perceel: ids };
    const r = await runTest(locate("Dam 1, Amsterdam"), { route: () => docs(doc) });
    expect((r.percelen as string[]).length).toBe(10);
    expect(r.meerPercelen).toBe(2);
  });

  test("no perceel linked: no licence line, no ids", async () => {
    const doc = { ...fixtureDocs("free-dam1.json")[0] };
    delete doc.gekoppeld_perceel;
    const r = await runTest(locate("Dam 1, Amsterdam"), { route: () => docs(doc) });
    expect(r.percelen).toEqual([]);
    expect(r.licentie).toBeUndefined();
  });

  test("a doc without an id in the point's perceel list is left out, not 'undefined'", async () => {
    const route: Route = (u) => (u.searchParams.getAll("type").join() === "adres" ? docs() : docs(...fixtureDocs("reverse-areas-dam.json"), { type: "perceel" }));
    const r = await runTest(locate("52.3731,4.8926"), { route });
    expect(r.percelen).toEqual(["ASD04-F-6685"]);
  });

  test("a fuzzy match is flagged", async () => {
    const route: Route = (u) => (u.searchParams.get("fq")?.includes("straatnaam") ? docs() : docs({ ...fixtureDocs("free-dam1.json")[0], huisnummer: 1 }));
    const r = await runTest(locate("Dam 1, Amsterdam"), { route });
    expect(r.benadering).toBe(true);
    // plain number, loose exact, free text
    expect(world().calls).toHaveLength(3);
  });

  test.each(["Utrecht", "Dam, Amsterdam", "BU0363AD05"])("%s is a place, street or code: input error pointing to cbs_region and dutch_data_map, no request", async (input) => {
    const exit = await runTestExit(locate(input), { route: locatieserver });
    const f = JSON.stringify(exit);
    expect(f).toContain("cbs_region");
    expect(f).toContain("dutch_data_map");
    expect(world().calls).toHaveLength(0);
  });

  test("an address that does not exist: input error", async () => {
    const exit = await runTestExit(locate("Xyzzy 1, Nergens"), { route: () => docs() });
    expect(JSON.stringify(exit)).toContain("address not found");
  });
});

describe("pdok_locate: failures and the cache", () => {
  test("an upstream 500 is an UpstreamError", async () => {
    const exit = await runDrivenExit(locate("52.3731,4.8926"), { route: () => json({}, 500) });
    expect(JSON.stringify(exit)).toContain("UpstreamError");
  });

  test("a second identical call comes from the cache", async () => {
    await runTest(Effect.all([locate("Dam 1, Amsterdam"), locate("Dam 1, Amsterdam")], { concurrency: 1 }), { route: locatieserver });
    expect(world().calls).toHaveLength(1);
  });

  test("after the TTL a failing PDOK answers from the stored row", async () => {
    let down = false;
    const route: Route = (u, c) => (down ? json({}, 500) : locatieserver(u, c));
    const [fresh, stale] = await runTest(
      drive(
        Effect.gen(function* () {
          const a = yield* locate("Dam 1, Amsterdam");
          down = true;
          yield* TestClock.adjust("8 days");
          return [a, yield* locate("Dam 1, Amsterdam")] as const;
        }),
      ),
      { route, clock: "test" },
    );
    expect(stale).toEqual(fresh);
    expect(world().calls.length).toBeGreaterThan(1);
  });
});
