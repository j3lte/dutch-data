/** Shared PDOK Locatieserver client (src/sources/shared/pdok.ts): area lookup, caller attribution, cache. Offline. */
import { describe, expect, test } from "bun:test";
import { CacheStore } from "../../../src/core/cache/store.ts";
import { Effect } from "effect";
import { locate, locateArea } from "../../../src/sources/shared/pdok.ts";
import { json, runTest, runTestExit, world } from "../../support/effect.ts";

const CALLER = { source: "overheid", breakerKey: "overheid-pdok" };
const SQUARE = "MULTIPOLYGON(((5.0 52.0,5.2 52.0,5.2 52.2,5.0 52.2,5.0 52.0)))";

function docs(...d: Record<string, string>[]): Response {
  return json({ response: { numFound: d.length, docs: d } });
}

/** A failed exit as text (tag and message), or undefined when it succeeded. */
function failure(exit: { _tag: string }): string | undefined {
  return exit._tag === "Failure" ? JSON.stringify(exit) : undefined;
}

describe("locateArea", () => {
  test("the parsed area is kept in memory: a second lookup returns the same object", async () => {
    const [a, b] = await runTest(
      Effect.gen(function* () {
        return [yield* locateArea(CALLER, "Utrecht"), yield* locateArea(CALLER, " utrecht ")] as const;
      }),
      {
        route: () => docs({ type: "gemeente", weergavenaam: "Gemeente Utrecht", geometrie_ll: SQUARE }),
      },
    );
    expect(b).toBe(a);
    expect(Object.isFrozen(a)).toBe(true);
    expect(Object.isFrozen(a.bbox)).toBe(true);
    expect(Object.isFrozen(a.geometry)).toBe(true);
    expect(world().calls).toHaveLength(1);
  });
  test("a gemeente: name, type, polygon and envelope, one request with the area types", async () => {
    const [a, stored] = await runTest(
      Effect.gen(function* () {
        const a = yield* locateArea(CALLER, "Utrecht");
        const row = yield* (yield* CacheStore).get("overheid", `pdok-area:${world().calls[0]?.url}`);
        return [a, row] as const;
      }),
      { route: () => docs({ type: "gemeente", weergavenaam: "Gemeente Utrecht", geometrie_ll: SQUARE }) },
    );
    expect(a.naam).toBe("Gemeente Utrecht");
    expect(a.type).toBe("gemeente");
    expect(a.geometry.type).toBe("MultiPolygon");
    expect(a.bbox).toEqual([5.0, 52.0, 5.2, 52.2]);
    const calls = world().calls;
    expect(calls.length).toBe(1);
    const u = new URL(calls[0]?.url ?? "");
    expect(u.searchParams.get("q")).toBe("Utrecht");
    expect(u.searchParams.get("fq")).toBe("type:(provincie OR gemeente OR woonplaats OR wijk OR buurt)");
    expect(u.searchParams.get("fl")).toBe("type,weergavenaam,geometrie_ll");
    expect(stored).toBeDefined();
  });

  test("'provincie Utrecht' narrows to that type and drops the word from q", async () => {
    await runTest(locateArea(CALLER, "provincie Utrecht"), { route: () => docs({ type: "provincie", weergavenaam: "Provincie Utrecht", geometrie_ll: SQUARE }) });
    const u = new URL(world().calls[0]?.url ?? "");
    expect(u.searchParams.get("fq")).toBe("type:provincie");
    expect(u.searchParams.get("q")).toBe("Utrecht");
  });

  test("ranking: every word must be in the name, an exact name wins, gemeente before provincie (live order kept)", async () => {
    // the Locatieserver's own order for these queries: provincie first
    const route = () =>
      docs(
        { type: "provincie", weergavenaam: "Provincie Utrecht", geometrie_ll: SQUARE },
        { type: "buurt", weergavenaam: "Lombok-Oost Utrecht", geometrie_ll: SQUARE },
        { type: "gemeente", weergavenaam: "Gemeente Utrecht", geometrie_ll: SQUARE },
        { type: "woonplaats", weergavenaam: "Utrecht, Utrecht, Utrecht", geometrie_ll: SQUARE },
      );
    expect((await runTest(locateArea(CALLER, "Lombok Utrecht"), { route })).naam).toBe("Lombok-Oost Utrecht");
    expect((await runTest(locateArea(CALLER, "Utrecht"), { route })).naam).toBe("Gemeente Utrecht");
    expect(new URL(world().calls[0]!.url).searchParams.get("rows")).toBe("10");
  });

  test("ranking folds diacritics: 'Fryslan' is the provincie Fryslân, not the first gemeente called …-Fryslân (issue #72)", async () => {
    // the Locatieserver's order for "Fryslan"
    const route = () =>
      docs(
        { type: "provincie", weergavenaam: "Provincie Fryslân", geometrie_ll: SQUARE },
        { type: "gemeente", weergavenaam: "Gemeente Noardeast-Fryslân", geometrie_ll: SQUARE },
        { type: "gemeente", weergavenaam: "Gemeente Súdwest-Fryslân", geometrie_ll: SQUARE },
        { type: "woonplaats", weergavenaam: "Nij Beets, Opsterlân, Fryslân", geometrie_ll: SQUARE },
        { type: "woonplaats", weergavenaam: "Sint Nicolaasga, De Friese Meren, Fryslân", geometrie_ll: SQUARE },
      );
    expect((await runTest(locateArea(CALLER, "Fryslan"), { route })).naam).toBe("Provincie Fryslân");
    expect((await runTest(locateArea(CALLER, "FRYSLÂN"), { route })).naam).toBe("Provincie Fryslân");
    // a gemeente that is not named in full still ranks by its words, accents ignored
    expect((await runTest(locateArea(CALLER, "Sudwest Fryslan"), { route })).naam).toBe("Gemeente Súdwest-Fryslân");
  });

  test.each([
    ["Ljouwert", "leeuwarden"],
    ["Friesland", "fryslan"],
    ["provincie Friesland", "fryslan"],
  ])("a place alias is asked for under its target: %j → q=%j (the memo key stays the original name)", async (name, target) => {
    const route = () => docs({ type: "gemeente", weergavenaam: "Gemeente Leeuwarden", geometrie_ll: SQUARE });
    const [a, b] = await runTest(
      Effect.gen(function* () {
        return [yield* locateArea(CALLER, name), yield* locateArea(CALLER, ` ${name.toUpperCase()} `)] as const;
      }),
      { route },
    );
    expect(new URL(world().calls[0]?.url ?? "").searchParams.get("q")).toBe(target);
    // same original name, any case: one lookup; the alias target itself would be a different memo entry
    expect(b).toBe(a);
    expect(world().calls).toHaveLength(1);
  });

  test("the top-ranked doc has no polygon: the next candidate is used", async () => {
    const route = () =>
      docs(
        { type: "gemeente", weergavenaam: "Gemeente Utrecht", geometrie_ll: "POINT(5.1 52.1)" },
        { type: "woonplaats", weergavenaam: "Utrecht, Utrecht, Utrecht", geometrie_ll: SQUARE },
      );
    const a = await runTest(locateArea(CALLER, "Utrecht"), { route });
    expect(a.naam).toBe("Utrecht, Utrecht, Utrecht");
    expect(world().calls).toHaveLength(1);
  });

  test("only a point matches: input error saying it is not an area", async () => {
    const exit = await runTestExit(locateArea(CALLER, "3512KT"), {
      route: (u) => (u.searchParams.get("fq")?.startsWith("type:(") ? docs() : docs({ type: "postcode", weergavenaam: "3512KT Utrecht", geometrie_ll: "POINT(5.1 52.1)" })),
    });
    const f = failure(exit);
    expect(f).toContain("not an area");
    expect(f).toContain("ToolInputError");
  });

  test("nothing found: input error", async () => {
    const exit = await runTestExit(locateArea(CALLER, "Xyzzy"), { route: () => docs() });
    expect(failure(exit)).toContain("area not found: Xyzzy");
  });

  test("a second lookup comes from the cache", async () => {
    const route = () => docs({ type: "buurt", weergavenaam: "Lombok Utrecht", geometrie_ll: SQUARE });
    await runTest(twoLookups(), { route });
    expect(world().calls.length).toBe(1);
  });

  test("empty name: input error", async () => {
    const exit = await runTestExit(locateArea(CALLER, "  "), { route: () => docs() });
    expect(failure(exit)).toContain("ToolInputError");
    expect(world().calls.length).toBe(0);
  });
});

describe("locate (moved from politie)", () => {
  test("an address gives a point and CBS codes, attributed to the caller", async () => {
    const [l, stored] = await runTest(
      Effect.gen(function* () {
        const l = yield* locate({ source: "politie", breakerKey: "politie-pdok" }, "Dam 1, Amsterdam");
        const row = yield* (yield* CacheStore).get("politie", `pdok:${world().calls[0]?.url}`);
        return [l, row] as const;
      }),
      {
      route: () => docs({ type: "adres", weergavenaam: "Dam 1, 1012JS Amsterdam", centroide_ll: "POINT(4.8926 52.3731)", gemeentecode: "0363", wijkcode: "WK036300", buurtcode: "BU03630000" }),
    },
    );
    expect(l).toEqual({ naam: "Dam 1, 1012JS Amsterdam", type: "adres", lat: 52.3731, lon: 4.8926, gemeente: "GM0363", wijk: "WK036300", buurt: "BU03630000" });
    expect(stored).toBeDefined();
  });
});

function twoLookups() {
  return Effect.all([locateArea(CALLER, "Lombok Utrecht"), locateArea(CALLER, "Lombok Utrecht")], { concurrency: 1 });
}

describe("locate: places and streets (#23)", () => {
  const GEMEENTE = { type: "gemeente", weergavenaam: "Gemeente Rotterdam", centroide_ll: "POINT(4.2769 51.931)", gemeentecode: "0599" };
  const WOONPLAATS = { type: "woonplaats", weergavenaam: "Rotterdam, Rotterdam, Zuid-Holland", centroide_ll: "POINT(4.4865 51.9225)", gemeentecode: "0599" };
  const STREET = { type: "weg", weergavenaam: "Coolsingel, Rotterdam", centroide_ll: "POINT(4.479 51.92)", gemeentecode: "0599" };
  /** The Locatieserver's own order: the gemeente first for any text with "Rotterdam" in it; a street only to the weg query. */
  const route = (u: URL) => (/type:\(gemeente/.test(u.searchParams.get("fq") ?? "") ? docs(GEMEENTE, WOONPLAATS) : docs(STREET));

  test.each(["Coolsingel, Rotterdam", "Coolsingel Rotterdam"])("a street without a number is the street, not the gemeente: %s", async (input) => {
    const l = await runTest(locate(CALLER, input), { route });
    expect(l).toMatchObject({ naam: "Coolsingel, Rotterdam", type: "weg", lat: 51.92, lon: 4.479, benadering: true });
  });

  test("a town is its woonplaats point, not the gemeente centroid (the port, for Rotterdam)", async () => {
    const l = await runTest(locate(CALLER, "Rotterdam"), { route });
    expect(l).toEqual({ naam: "Rotterdam, Rotterdam, Zuid-Holland", type: "woonplaats", lat: 51.9225, lon: 4.4865, gemeente: "GM0599" });
    expect(new URL(world().calls[0]!.url).searchParams.get("rows")).toBe("10");
  });

  test("'gemeente Rotterdam' still means the gemeente", async () => {
    const l = await runTest(locate(CALLER, "gemeente Rotterdam"), { route });
    expect(l.type).toBe("gemeente");
  });

  test("a wijk in a place keeps matching: every word is in its name", async () => {
    const lombok = { type: "wijk", weergavenaam: "Lombok-Oost, Utrecht, Utrecht", centroide_ll: "POINT(5.1 52.09)", wijkcode: "WK034401" };
    const l = await runTest(locate(CALLER, "Lombok, Utrecht"), {
      route: () => docs({ type: "gemeente", weergavenaam: "Gemeente Utrecht", centroide_ll: "POINT(5.07 52.09)" }, lombok),
    });
    expect(l.naam).toBe("Lombok-Oost, Utrecht, Utrecht");
  });
});

describe("locate: names the place query matches by synonym or spelling (#23 review)", () => {
  /** A place query answers `places`; any other query a street that only looks alike, far away. */
  function world2(places: Record<string, string>[], street: Record<string, string> = { type: "weg", weergavenaam: "De Haag, Brakel", centroide_ll: "POINT(5.09 51.82)", gemeentecode: "0297" }) {
    return (u: URL) => (/type:\(gemeente/.test(u.searchParams.get("fq") ?? "") ? docs(...places) : docs(street));
  }
  const SGRAVENHAGE = [
    { type: "gemeente", weergavenaam: "Gemeente 's-Gravenhage", centroide_ll: "POINT(4.29 52.07)", gemeentecode: "0518" },
    { type: "woonplaats", weergavenaam: "'s-Gravenhage, 's-Gravenhage, Zuid-Holland", centroide_ll: "POINT(4.31 52.08)", gemeentecode: "0518" },
  ];

  test("'Den Haag' stays 's-Gravenhage (the town), not a look-alike street elsewhere", async () => {
    const l = await runTest(locate(CALLER, "Den Haag"), { route: world2(SGRAVENHAGE) });
    expect(l).toEqual({ naam: "'s-Gravenhage, 's-Gravenhage, Zuid-Holland", type: "woonplaats", lat: 52.08, lon: 4.31, gemeente: "GM0518" });
  });

  test("a look-alike that holds more words does not beat the server's top doc ('Den' starts Den Helder, not De Wolden)", async () => {
    const lookalikes = [
      { type: "gemeente", weergavenaam: "Gemeente De Wolden", centroide_ll: "POINT(6.37 52.7)", gemeentecode: "1690" },
      { type: "gemeente", weergavenaam: "Gemeente Den Helder", centroide_ll: "POINT(4.76 52.96)", gemeentecode: "0400" },
    ];
    const haag = { type: "weg", weergavenaam: "Haagweg, Den Helder", centroide_ll: "POINT(4.75 52.95)" };
    const l = await runTest(locate(CALLER, "Den Haag"), { route: world2([...SGRAVENHAGE, ...lookalikes], haag) });
    expect(l.naam).toBe("'s-Gravenhage, 's-Gravenhage, Zuid-Holland");
  });

  test.each([
    ["accents", "Sudwest-Fryslan", "Gemeente Súdwest-Fryslân"],
    ["a curly apostrophe", "’s-Hertogenbosch", "Gemeente 's-Hertogenbosch"],
    ["an abbreviation with a dot", "St. Michielsgestel", "Gemeente Sint-Michielsgestel"],
  ])("%s: the place, one request", async (_n, input, name) => {
    const l = await runTest(locate(CALLER, input), { route: world2([{ type: "gemeente", weergavenaam: name, centroide_ll: "POINT(5 52)" }]) });
    expect(l.naam).toBe(name);
    expect(world().calls).toHaveLength(1);
  });

  test("a gemeente with no woonplaats of its name stays the gemeente", async () => {
    const places = [
      { type: "gemeente", weergavenaam: "Gemeente Haarlemmermeer", centroide_ll: "POINT(4.7 52.3)" },
      { type: "woonplaats", weergavenaam: "Hoofddorp, Haarlemmermeer, Noord-Holland", centroide_ll: "POINT(4.69 52.3)" },
    ];
    expect((await runTest(locate(CALLER, "Haarlemmermeer"), { route: world2(places) })).type).toBe("gemeente");
  });

  test("no place at all: the street query answers, as before", async () => {
    const street = { type: "weg", weergavenaam: "Coolsingel, Rotterdam", centroide_ll: "POINT(4.479 51.92)" };
    const l = await runTest(locate(CALLER, "Coolsingel, 3011AD"), { route: world2([], street) });
    expect(l.naam).toBe("Coolsingel, Rotterdam");
  });
});
