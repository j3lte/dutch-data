/** pdok_parcel: kadastrale percelen at an address, a point or an aanduiding. Offline, over fixtures trimmed from live PDOK answers. */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { parseAanduiding, type Aanduiding } from "../../../src/sources/pdok/parcel.ts";
import { drive, json, runDrivenExit, runTest, runTestExit, world, type Route } from "../../support/effect.ts";
import { callE, docs, fixtureDocs, locatieserver } from "./helpers.ts";

const parcel = (locatie: string, geometrie?: boolean) => callE("pdok_parcel", geometrie === undefined ? { locatie } : { locatie, geometrie });
const fqOf = (i: number) => new URL(world().calls[i]?.url ?? "").searchParams.get("fq") ?? "";
const CRS = "punt: lat/lon WGS84 (EPSG:4326) en x/y RD (EPSG:28992)";

describe("parseAanduiding", () => {
  test.each<[string, Aanduiding | undefined]>([
    ["ASD04 F 6417", { kind: "code", identificatie: "ASD04-F-6417" }],
    ["ASD04-F-6417", { kind: "code", identificatie: "ASD04-F-6417" }],
    ["asd04 f 06417", { kind: "code", identificatie: "ASD04-F-6417" }],
    ["UTR01 AB 12", { kind: "code", identificatie: "UTR01-AB-12" }],
    ["Amsterdam F 6417", { kind: "naam", gemeente: "Amsterdam", sectie: "F", nummer: 6417 }],
    ["amsterdam-f-6417", { kind: "naam", gemeente: "amsterdam", sectie: "F", nummer: 6417 }],
    ["Den Haag K 12", { kind: "naam", gemeente: "Den Haag", sectie: "K", nummer: 12 }],
    ["Dam 1, Amsterdam", undefined],
    ["Oudegracht 99 A 1", undefined],
    ["1012JS 1", undefined],
    ["Amsterdam", undefined],
    ["ASD04 F", undefined],
    ["ASD04 F 6417, Amsterdam", { kind: "code", identificatie: "ASD04-F-6417" }],
    ["Amsterdam F 6417, Amsterdam", { kind: "naam", gemeente: "Amsterdam", sectie: "F", nummer: 6417 }],
    ["ASD04 F 12345678", { kind: "code", identificatie: "ASD04-F-12345678" }],
    ["Dam 1, Amsterdam", undefined],
  ])("%s", (input, want) => {
    expect(parseAanduiding(input)).toEqual(want);
  });
});

describe("pdok_parcel: an address", () => {
  test("the adres doc's linked parcels, then one request for their details; rows in the doc's order", async () => {
    const r = await runTest(parcel("Dam 1, Amsterdam"), { route: locatieserver });
    expect(world().calls).toHaveLength(2);
    expect(fqOf(1)).toBe('type:perceel AND identificatie:("ASD04-F-6417" OR "ASD04-F-7285")');
    expect(r).toEqual({
      percelen: [
        { identificatie: "ASD04-F-6417", kadastraleGemeente: { code: "ASD04", naam: "Amsterdam" }, sectie: "F", perceelnummer: 6417, grootteM2: 2770, soortGrootte: null, punt: { lat: 52.373613, lon: 4.894274, x: 121432.1, y: 487418.4 } },
        { identificatie: "ASD04-F-7285", kadastraleGemeente: { code: "ASD04", naam: "Amsterdam" }, sectie: "F", perceelnummer: 7285, grootteM2: 1164, soortGrootte: null, punt: { lat: 52.373559, lon: 4.894552, x: 121451, y: 487412.3 } },
      ],
      adres: "Dam 1, 1012JS Amsterdam",
      licentie: "CC BY 4.0, Kadaster",
      crs: CRS,
      bron: [world().calls[0]?.url, world().calls[1]?.url],
    });
  });

  test("an address without linked parcels: an empty list and a note, one request", async () => {
    const doc = { ...fixtureDocs("free-dam1.json")[0] };
    delete doc.gekoppeld_perceel;
    const r = await runTest(parcel("Dam 1, Amsterdam"), { route: () => docs(doc) });
    expect(r.percelen).toEqual([]);
    expect(r.notities).toEqual(["no perceel is linked to this address"]);
    expect(world().calls).toHaveLength(1);
  });

  test("more than 10 linked parcels: the first 10 are asked, meer counts the rest", async () => {
    const ids = Array.from({ length: 13 }, (_, i) => `ASD04-F-${i + 1}`);
    const doc = { ...fixtureDocs("free-dam1.json")[0], gekoppeld_perceel: ids };
    const parcels = ids.slice(0, 10).map((id) => ({ identificatie: id, kadastrale_gemeentecode: "ASD04", kadastrale_gemeentenaam: "Amsterdam", kadastrale_sectie: "F", perceelnummer: 1, kadastrale_grootte: 10 }));
    const route: Route = (u) => (u.searchParams.get("fq")?.startsWith("type:perceel") ? docs(...parcels) : docs(doc));
    const r = await runTest(parcel("Dam 1, Amsterdam"), { route });
    expect((r.percelen as unknown[]).length).toBe(10);
    expect(r.meer).toBe(3);
    expect(fqOf(1)).not.toContain("ASD04-F-11");
  });

  test("linked ids the Locatieserver does not return are no 'meer': a note says so", async () => {
    const doc = { ...fixtureDocs("free-dam1.json")[0], gekoppeld_perceel: ["ASD04-F-6417", "ASD04-F-7285", "ASD04-F-1"] };
    const r = await runTest(parcel("Dam 1, Amsterdam"), { route: (u, c) => (u.searchParams.get("fq")?.startsWith("type:perceel") ? locatieserver(u, c) : docs(doc)) });
    expect(r.meer).toBeUndefined();
    expect(r.notities).toEqual(["1 linked perceel id is not in the Locatieserver (not listed)"]);
  });

  test("a place or street without number: input error with the hint, no request", async () => {
    const exit = await runTestExit(parcel("Amsterdam"), { route: locatieserver });
    expect(JSON.stringify(exit)).toContain("pdok_locate");
    expect(world().calls).toHaveLength(0);
  });

  test("a fuzzy address match is flagged", async () => {
    const route: Route = (u) => (u.searchParams.get("fq")?.includes("straatnaam") ? docs() : locatieserver(u, undefined as never));
    const r = await runTest(parcel("Dam 1, Amsterdam"), { route });
    expect(r.benadering).toBe(true);
  });
});

describe("pdok_parcel: a point", () => {
  test("one reverse request, perceel only, distance 0; the doc is the parcel", async () => {
    const r = await runTest(parcel("52.3731,4.8926"), { route: locatieserver });
    expect(world().calls).toHaveLength(1);
    const u = new URL(world().calls[0]?.url ?? "");
    expect([u.searchParams.getAll("type"), u.searchParams.get("distance")]).toEqual([["perceel"], "0"]);
    expect(r.percelen).toEqual([expect.objectContaining({ identificatie: "ASD04-F-6685", grootteM2: 9402, sectie: "F", perceelnummer: 6685 })]);
    expect(r.crs).toBe(CRS);
  });

  test("RD asks X and Y", async () => {
    await runTest(parcel("121310 487361"), { route: locatieserver });
    expect(new URL(world().calls[0]?.url ?? "").searchParams.get("X")).toBe("121310");
  });

  test("a point on no perceel: empty list and a note", async () => {
    const r = await runTest(parcel("52.3731,4.8926"), { route: () => docs() });
    expect(r.percelen).toEqual([]);
    expect(String((r.notities as string[])[0])).toContain("no perceel at this point");
  });

  test("a point outside the Netherlands that is no address: input error naming both", async () => {
    const exit = await runTestExit(parcel("60,5"), { route: () => docs() });
    expect(JSON.stringify(exit)).toContain("neither a point in the Netherlands nor an address");
  });

  test("'3511 99' is no address: a postcode needs its two letters", async () => {
    const exit = await runTestExit(parcel("3511 99"), { route: locatieserver });
    expect(JSON.stringify(exit)).toContain("a postcode needs its two letters");
    expect(world().calls).toHaveLength(0);
  });
});

describe("pdok_parcel: an aanduiding", () => {
  test.each(["ASD04 F 6417", "ASD04-F-6417", "asd04 f 6417"])("%s: one request on the exact identificatie", async (input) => {
    const r = await runTest(parcel(input), { route: locatieserver });
    expect(world().calls).toHaveLength(1);
    expect(fqOf(0)).toBe('type:perceel AND identificatie:"ASD04-F-6417"');
    expect((r.percelen as { identificatie: string }[]).map((p) => p.identificatie)).toEqual(["ASD04-F-6417"]);
  });

  test("by name: gemeente, sectie and number as fq", async () => {
    await runTest(parcel("Amsterdam F 6417"), { route: locatieserver });
    expect(fqOf(0)).toBe('type:perceel AND kadastrale_gemeentenaam:"Amsterdam" AND kadastrale_sectie:"F" AND perceelnummer:6417');
  });

  test("a name that spans several kadastrale gemeenten: all are returned with a note, none picked", async () => {
    const mk = (code: string) => ({ identificatie: `${code}-F-1`, kadastrale_gemeentecode: code, kadastrale_gemeentenaam: "Amsterdam", kadastrale_sectie: "F", perceelnummer: 1, kadastrale_grootte: 5 });
    const r = await runTest(parcel("Amsterdam F 1"), { route: () => docs(mk("ASD01"), mk("ASD04")) });
    expect((r.percelen as unknown[]).length).toBe(2);
    expect(String((r.notities as string[])[0])).toContain("ASD01, ASD04");
  });

  test("a ', plaats' tail is ignored: an aanduiding stays an aanduiding", async () => {
    await runTest(parcel("ASD04 F 6417, Amsterdam"), { route: locatieserver });
    expect(fqOf(0)).toBe('type:perceel AND identificatie:"ASD04-F-6417"');
    expect(world().calls).toHaveLength(1);
  });

  test.each(["ASD04 F", "ASD04 FFF 12", "ASD04 F 12x", "ASD04-F"])("%s starts like a kadastrale gemeente code but is malformed: input error, never an address lookup", async (input) => {
    const exit = await runTestExit(parcel(input), { route: locatieserver });
    const f = JSON.stringify(exit);
    expect(f).toContain("is not a kadastrale aanduiding");
    expect(f).toContain("ASD04 F 6417");
    expect(world().calls).toHaveLength(0);
  });

  test("a long perceelnummer is still an aanduiding", async () => {
    await runTestExit(parcel("ASD04 F 12345678"), { route: () => docs() });
    expect(fqOf(0)).toBe('type:perceel AND identificatie:"ASD04-F-12345678"');
  });

  test("a trailing backslash cannot reach the Locatieserver query", async () => {
    await runTestExit(parcel("Amsterdam\\ F 1"), { route: () => docs() });
    expect(fqOf(0)).toBe('type:perceel AND kadastrale_gemeentenaam:"Amsterdam" AND kadastrale_sectie:"F" AND perceelnummer:1');
  });

  test("an unknown aanduiding: input error with the formats", async () => {
    const exit = await runTestExit(parcel("ASD04 F 99999"), { route: () => docs() });
    const f = JSON.stringify(exit);
    expect(f).toContain("perceel not found");
    expect(f).toContain("ASD04 F 6417");
  });
});

describe("pdok_parcel: geometry", () => {
  test("absent by default: the geometry field is not asked and not returned", async () => {
    const r = await runTest(parcel("Dam 1, Amsterdam"), { route: locatieserver });
    expect(world().calls.every((c) => !c.url.includes("geometrie_ll"))).toBe(true);
    expect((r.percelen as Record<string, unknown>[]).every((p) => !("geometrie" in p))).toBe(true);
    expect(r.crs).toBe(CRS);
  });

  test("geometrie: true asks it and returns GeoJSON polygons in WGS84, and says so in crs", async () => {
    const r = await runTest(parcel("Dam 1, Amsterdam", true), { route: locatieserver });
    expect(new URL(world().calls[1]?.url ?? "").searchParams.get("fl")).toContain("geometrie_ll");
    const g = (r.percelen as { geometrie?: { type: string; coordinates: number[][][] } }[])[0]?.geometrie;
    expect(g?.type).toBe("Polygon");
    expect(g?.coordinates[0]?.[0]).toEqual([4.89391, 52.37315]);
    expect(String(r.crs)).toContain("GeoJSON");
  });

  test("geometry has its own cache row: a call without it does not reuse one with it", async () => {
    await runTest(Effect.all([parcel("ASD04-F-6417", true), parcel("ASD04-F-6417", false)], { concurrency: 1 }), { route: locatieserver });
    expect(world().calls).toHaveLength(2);
  });
});

describe("pdok_parcel: failures and the cache", () => {
  test("an upstream 500 is an UpstreamError", async () => {
    const exit = await runDrivenExit(parcel("ASD04 F 6417"), { route: () => json({}, 500) });
    expect(JSON.stringify(exit)).toContain("UpstreamError");
  });

  test("after the TTL a failing PDOK answers from the stored row", async () => {
    let down = false;
    const route: Route = (u, c) => (down ? json({}, 500) : locatieserver(u, c));
    const [fresh, stale] = await runTest(
      drive(
        Effect.gen(function* () {
          const a = yield* parcel("ASD04 F 6417");
          down = true;
          yield* TestClock.adjust("8 days");
          return [a, yield* parcel("ASD04 F 6417")] as const;
        }),
      ),
      { route, clock: "test" },
    );
    expect(stale).toEqual(fresh);
  });
});
