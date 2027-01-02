/** Shared PDOK Locatieserver client (src/sources/shared/pdok.ts): area lookup, caller attribution, cache. Offline. */
import { describe, expect, test } from "bun:test";
import { CacheStore } from "../../../src/core/cache/store.ts";
import { Effect } from "effect";
import { attemptsFor, findAddressDoc, findStreetDoc, linkedParcels, locate, locateArea, parseSuffix, quote, reverseAt } from "../../../src/sources/shared/pdok.ts";
import { json, runDrivenExit, runTest, runTestExit, world } from "../../support/effect.ts";

const CALLER = { source: "overheid", breakerKey: "overheid-pdok" };
const SQUARE = "MULTIPOLYGON(((5.0 52.0,5.2 52.0,5.2 52.2,5.0 52.2,5.0 52.0)))";

function docs(...d: Record<string, string | number>[]): Response {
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

  // PDOK writes "(NH)" and "(L)", CBS "(NH.)" and "(L.)", and "(LI)" from 2027
  test.each([
    ["Bergen (NH.)", "Gemeente Bergen (NH)"],
    ["gemeente Bergen (NH)", "Gemeente Bergen (NH)"],
    ["Bergen (L.)", "Gemeente Bergen (L)"],
    ["Bergen (LI)", "Gemeente Bergen (L)"],
  ])("the suffix of a gemeente, with or without its dots: %s", async (name, naam) => {
    const bergens = ["Gemeente Bergen (L)", "Gemeente Bergen (NH)"].map((weergavenaam) => ({ type: "gemeente", weergavenaam, geometrie_ll: SQUARE }));
    for (const order of [bergens, bergens.toReversed()]) expect((await runTest(locateArea(CALLER, name), { route: () => docs(...order) })).naam).toBe(naam);
  });

  // PDOK may follow CBS in 2027
  test.each(["Bergen (L)", "Bergen (L.)", "Bergen (LI)", "gemeente Bergen (L)"])("a gemeente that PDOK has as (LI): %s", async (name) => {
    const bergens = ["Gemeente Bergen (NH)", "Gemeente Groot Bergen (L)", "Gemeente Bergen (LI)"].map((weergavenaam) => ({ type: "gemeente", weergavenaam, geometrie_ll: SQUARE }));
    expect((await runTest(locateArea(CALLER, name), { route: () => docs(...bergens) })).naam).toBe("Gemeente Bergen (LI)");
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
    expect(l).toMatchObject({ naam: "Coolsingel, Rotterdam", type: "weg", lat: 51.92, lon: 4.479 });
    expect(l.benadering).toBeUndefined();
  });

  test("an unknown street that resolves to its town is flagged", async () => {
    const l = await runTest(locate(CALLER, "Nergensweg Rotterdam"), { route: (u) => (/type:\(gemeente/.test(u.searchParams.get("fq") ?? "") ? docs(GEMEENTE, WOONPLAATS) : docs()) });
    expect(l).toMatchObject({ type: "woonplaats", benadering: true });
  });

  test.each<[string, string]>([
    ["rotterdam", "Rotterdam, Rotterdam, Zuid-Holland"],
    ["Sudwest Fryslan", "Súdwest-Fryslân, Súdwest-Fryslân, Fryslân"],
    ["Den Haag", "'s-Gravenhage, 's-Gravenhage, Zuid-Holland"],
    ["s Gravenhage", "'s-Gravenhage, 's-Gravenhage, Zuid-Holland"],
    ["Kalverstr. Amsterdam", "Kalverstraat, Amsterdam"],
    ["St. Michielsgestel", "Sint-Michielsgestel, Sint-Michielsgestel, Noord-Brabant"],
    ["3511 AB Utrecht", "Utrecht, Utrecht, Utrecht"],
  ])("another spelling of the name is not flagged: %s", async (input, weergavenaam) => {
    const l = await runTest(locate(CALLER, input), { route: () => docs({ type: "woonplaats", weergavenaam, centroide_ll: "POINT(5 52)" }) });
    expect(l.benadering).toBeUndefined();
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

describe("parseSuffix", () => {
  test.each([
    ["", {}],
    ["A", { letter: "A" }],
    ["a", { letter: "A" }],
    [" B", { letter: "B" }],
    ["-1", { toevoeging: "1" }],
    [" 2", { toevoeging: "2" }],
    ["bis", { toevoeging: "bis" }],
    [" hs", { toevoeging: "hs" }],
    ["A-2", { letter: "A", toevoeging: "2" }],
    ["A 2", { letter: "A", toevoeging: "2" }],
    ["-A", { letter: "A" }],
    ["II", { toevoeging: "II" }],
  ])("%j", (tail, want) => {
    expect(parseSuffix(tail)).toEqual(want);
  });
});

describe("address parsing: attemptsFor", () => {
  const exactFq = (input: string) => attemptsFor(input)[0]?.p;
  test.each([
    ["Dam 1 Amsterdam", 'type:adres AND huisnummer:1 AND straatnaam:"Dam" AND (woonplaatsnaam:"Amsterdam" OR gemeentenaam:"Amsterdam")'],
    ["Damrak 1 Amsterdam", 'type:adres AND huisnummer:1 AND straatnaam:"Damrak" AND (woonplaatsnaam:"Amsterdam" OR gemeentenaam:"Amsterdam")'],
    ["Dam 1A Amsterdam", 'type:adres AND huisnummer:1 AND straatnaam:"Dam" AND huisletter:"A" AND (woonplaatsnaam:"Amsterdam" OR gemeentenaam:"Amsterdam")'],
    ["Dam 1 Goes", 'type:adres AND huisnummer:1 AND straatnaam:"Dam" AND (woonplaatsnaam:"Goes" OR gemeentenaam:"Goes")'],
    ["Plein 1944 5, Nijmegen", 'type:adres AND huisnummer:5 AND straatnaam:"Plein 1944" AND (woonplaatsnaam:"Nijmegen" OR gemeentenaam:"Nijmegen")'],
    ["Kerkstraat 2, Bergen (LI)", 'type:adres AND huisnummer:2 AND straatnaam:"Kerkstraat" AND (woonplaatsnaam:"Bergen (LI)" OR woonplaatsnaam:"Bergen (L)" OR gemeentenaam:"Bergen (LI)" OR gemeentenaam:"Bergen (L)")'],
    ["Laan 1940-1945 12, X", 'type:adres AND huisnummer:12 AND straatnaam:"Laan 1940-1945" AND (woonplaatsnaam:"X" OR gemeentenaam:"X")'],
    ["Oudegracht 99-1, Utrecht", 'type:adres AND huisnummer:99 AND straatnaam:"Oudegracht" AND huisnummertoevoeging:("1" OR "01") AND (woonplaatsnaam:"Utrecht" OR gemeentenaam:"Utrecht")'],
    ["Oudegracht 99 B 2, Utrecht", 'type:adres AND huisnummer:99 AND straatnaam:"Oudegracht" AND huisletter:"B" AND huisnummertoevoeging:("2" OR "02") AND (woonplaatsnaam:"Utrecht" OR gemeentenaam:"Utrecht")'],
    ["Oudegracht 99 B 2 Utrecht", 'type:adres AND huisnummer:99 AND straatnaam:"Oudegracht" AND huisletter:"B" AND huisnummertoevoeging:("2" OR "02") AND (woonplaatsnaam:"Utrecht" OR gemeentenaam:"Utrecht")'],
  ])("%s", (input, fq) => {
    expect(exactFq(input)?.fq).toBe(fq);
  });

  test("a place word after the number is not a toevoeging: '1012JS 1 Amsterdam' is the postcode and number", () => {
    expect(exactFq("1012JS 1 Amsterdam")).toEqual({ q: "postcode:1012JS AND huisnummer:1", fq: "type:adres" });
    expect(exactFq("1012JS 1A")).toEqual({ q: "postcode:1012JS AND huisnummer:1", fq: 'type:adres AND huisletter:"A"' });
  });

  test("a letter or toevoeging adds the number-only retry before the free-text fallback", () => {
    const a = attemptsFor("Oudegracht 99A, Utrecht");
    expect(a.map((x) => [x.retry === true, x.approx])).toEqual([[false, false], [true, true], [false, true]]);
    expect(a[1]?.p.fq).toBe('type:adres AND huisnummer:99 AND straatnaam:"Oudegracht" AND (woonplaatsnaam:"Utrecht" OR gemeentenaam:"Utrecht")');
    expect(attemptsFor("Dam 1, Amsterdam")).toHaveLength(2);
  });

  test("only street words of 4 letters or more get a ~, special characters are not let through", () => {
    const q = (i: string) => attemptsFor(i).at(-1)?.p.q;
    expect(q("Dam 1, Amsterdam")).toBe("Dam 1 Amsterdam");
    expect(q("Grote Markt 22, Haarlem")).toBe("Grote~ Markt~ 22 Haarlem");
    expect(q("F.C. Dondersstraat 1, Amsterdam")).toBe("F.C. Dondersstraat~ 1 Amsterdam");
    expect(q("Da+m(ark 1, X")).toBe("Da+m(ark 1 X");
  });

  test.each([
    ["Dam 1, 1012JS Amsterdam", { q: "postcode:1012JS AND huisnummer:1", fq: 'type:adres AND straatnaam:"Dam"' }],
    ["Nieuwegracht 56C-1, 3512LT Utrecht", { q: "postcode:3512LT AND huisnummer:56", fq: 'type:adres AND straatnaam:"Nieuwegracht" AND huisletter:"C" AND huisnummertoevoeging:("1" OR "01")' }],
    ["Dam 1, 1012 js Amsterdam", { q: "postcode:1012JS AND huisnummer:1", fq: 'type:adres AND straatnaam:"Dam"' }],
  ])("the tools' own output '%s' goes back in: postcode + number, the street as a check", (input, want) => {
    expect(exactFq(input)).toEqual(want);
  });

  test("a lone letter after '-' or a space is a letter or a toevoeging; glued to the number it is a letter", () => {
    expect(exactFq("F.C. Dondersstraat 1-H, Amsterdam")?.fq).toContain('AND (huisletter:"H" OR huisnummertoevoeging:"H")');
    expect(exactFq("Dam 1 H, Amsterdam")?.fq).toContain('AND (huisletter:"H" OR huisnummertoevoeging:"H")');
    expect(exactFq("Dam 1H, Amsterdam")?.fq).toContain('AND huisletter:"H" AND');
    expect(exactFq("Dam 1H, Amsterdam")?.fq).not.toContain("OR huisnummertoevoeging");
  });

  test("a numeric toevoeging also asks its zero-padded form, and the other way round", () => {
    expect(exactFq("Dam 1-1, Goes")?.fq).toContain('huisnummertoevoeging:("1" OR "01")');
    expect(exactFq("Dam 1-01, Goes")?.fq).toContain('huisnummertoevoeging:("01" OR "1")');
    expect(exactFq("Dam 1-10, Goes")?.fq).toContain('huisnummertoevoeging:"10"');
  });

  test("quote strips quotes and backslashes (a trailing backslash is a 400 upstream)", () => {
    expect(quote('Da"m\\')).toBe("Dam");
    expect(exactFq("Dam\\ 1, A\\")?.fq).toBe('type:adres AND huisnummer:1 AND straatnaam:"Dam" AND (woonplaatsnaam:"A" OR gemeentenaam:"A")');
  });
});

describe("locate: a letter or toevoeging is a preference", () => {
  test("no such letter: the number alone answers (flagged), before any free text", async () => {
    const l = await runTest(locate(CALLER, "Oudegracht 99A, Utrecht"), {
      route: (u) => {
        const fq = u.searchParams.get("fq") ?? "";
        if (fq.includes("huisletter")) return docs();
        return fq.includes("straatnaam") ? docs({ type: "adres", weergavenaam: "Oudegracht 99, Utrecht", centroide_ll: "POINT(5.1 52.1)" }) : docs({ type: "adres", weergavenaam: "Oudegracht 40C-C, Utrecht", centroide_ll: "POINT(5.2 52.2)" });
      },
    });
    expect(l).toMatchObject({ naam: "Oudegracht 99, Utrecht", benadering: true });
    expect(world().calls).toHaveLength(2);
  });
});

describe("locate: coordinates in every format", () => {
  const near = (u: URL) => (u.pathname.endsWith("/reverse") ? docs({ type: "adres", weergavenaam: "Dam 2, 1012JS Amsterdam", centroide_ll: "POINT(4.8926 52.3731)", gemeentecode: "0363", wijkcode: "WK036300", buurtcode: "BU03630000" }) : undefined);

  test("lat,lon asks the reverse endpoint with lat and lon", async () => {
    const l = await runTest(locate(CALLER, "52.3731, 4.8926"), { route: near });
    const u = new URL(world().calls[0]?.url ?? "");
    expect(u.pathname).toEndWith("/reverse");
    expect([u.searchParams.get("lat"), u.searchParams.get("lon"), u.searchParams.get("type")]).toEqual(["52.3731", "4.8926", "adres"]);
    expect(l).toMatchObject({ naam: "52.3731, 4.8926 (bij Dam 2, 1012JS Amsterdam)", lat: 52.3731, lon: 4.8926, gemeente: "GM0363", buurt: "BU03630000" });
  });

  test("lon,lat is swapped to lat,lon", async () => {
    const l = await runTest(locate(CALLER, "4.8926,52.3731"), { route: near });
    expect(l).toMatchObject({ lat: 52.3731, lon: 4.8926 });
    expect(new URL(world().calls[0]?.url ?? "").searchParams.get("lat")).toBe("52.3731");
  });

  test("RD x,y asks with X and Y and answers the WGS84 point", async () => {
    const l = await runTest(locate(CALLER, "155000 463000"), { route: near });
    const u = new URL(world().calls[0]?.url ?? "");
    expect([u.searchParams.get("X"), u.searchParams.get("Y"), u.searchParams.has("lat")]).toEqual(["155000", "463000", false]);
    expect(l.lat).toBeCloseTo(52.15517, 4);
    expect(l.lon).toBeCloseTo(5.38721, 4);
  });

  test.each(["3511 99", "0 0"])("%s is no point in the Netherlands and no address: a postcode needs its two letters, no request", async (input) => {
    const exit = await runTestExit(locate(CALLER, input), { route: () => docs() });
    expect(failure(exit)).toContain("a postcode needs its two letters");
    expect(failure(exit)).toContain("3511AB 99");
    expect(world().calls).toHaveLength(0);
  });

  test.each(["60,5"])("%s is no point in the Netherlands: a text query, not reverse", async (input) => {
    await runTestExit(locate(CALLER, input), { route: () => docs() });
    expect(world().calls.every((c) => !c.url.includes("/reverse"))).toBe(true);
    expect(world().calls.length).toBeGreaterThan(0);
  });
});

describe("reverseAt", () => {
  const TYPES = ["gemeente", "buurt", "perceel"];

  test("one request with repeated type params, distance, rows and fl; coordinates rounded", async () => {
    const out = await runTest(reverseAt(CALLER, { lat: 52.37310049, lon: 4.89260012 }, TYPES, { distance: 0, rows: 20, fl: "type,weergavenaam,afstand" }), {
      route: () => docs({ type: "gemeente", weergavenaam: "Gemeente Amsterdam", afstand: "0" }),
    });
    expect(out).toHaveLength(1);
    const u = new URL(world().calls[0]?.url ?? "");
    expect(u.searchParams.getAll("type")).toEqual(TYPES);
    expect(Object.fromEntries(["lat", "lon", "distance", "rows", "fl"].map((k) => [k, u.searchParams.get(k)]))).toEqual({ lat: "52.3731", lon: "4.8926", distance: "0", rows: "20", fl: "type,weergavenaam,afstand" });
    expect(world().calls).toHaveLength(1);
  });

  test("RD uses X and Y rounded to 2 decimals; no distance param when not asked", async () => {
    await runTest(reverseAt(CALLER, { x: 121000.123456, y: 487000.5 }, ["adres"], { fl: "weergavenaam" }), { route: () => docs() });
    const u = new URL(world().calls[0]?.url ?? "");
    expect([u.searchParams.get("X"), u.searchParams.get("Y"), u.searchParams.has("distance"), u.searchParams.has("lat")]).toEqual(["121000.12", "487000.5", false, false]);
  });

  test("near-identical points share one cache row (one request)", async () => {
    await runTest(
      Effect.all([reverseAt(CALLER, { lat: 52.3731000001, lon: 4.8926 }, TYPES, { fl: "type" }), reverseAt(CALLER, { lat: 52.3731, lon: 4.8926000004 }, TYPES, { fl: "type" })], { concurrency: 1 }),
      { route: () => docs() },
    );
    expect(world().calls).toHaveLength(1);
  });

  test("an upstream 500 fails", async () => {
    const exit = await runDrivenExit(reverseAt(CALLER, { lat: 52, lon: 5 }, TYPES, { fl: "type" }), { route: () => json({}, 500) });
    expect(failure(exit)).toContain("UpstreamError");
  });
});

describe("findAddressDoc", () => {
  const DAM = { weergavenaam: "Dam 1, 1012JS Amsterdam", adrestype: "hoofdadres", nummeraanduiding_id: "0363200003761447" };
  const fqOf = (i = 0) => new URL(world().calls[i]?.url ?? "").searchParams.get("fq") ?? "";
  const paramOf = (k: string, i = 0) => new URL(world().calls[i]?.url ?? "").searchParams.get(k);

  test("street + number + place: one request, exact fq, 10 rows, caller fields added to ours", async () => {
    const f = await runTest(findAddressDoc(CALLER, "Dam 1, Amsterdam", "nummeraanduiding_id,centroide_ll"), { route: () => docs(DAM) });
    expect(f).toMatchObject({ doc: DAM, approx: false });
    expect(f.url).toBe(world().calls[0]?.url ?? "");
    // no letter or toevoeging asked: the plain number first (the doc order would drown it in "1B-01…")
    expect(fqOf()).toBe('type:adres AND huisnummer:1 AND straatnaam:"Dam" AND (woonplaatsnaam:"Amsterdam" OR gemeentenaam:"Amsterdam") AND -huisletter:[* TO *] AND -huisnummertoevoeging:[* TO *]');
    expect(paramOf("rows")).toBe("10");
    expect(paramOf("fl")).toContain("nummeraanduiding_id,centroide_ll");
    expect(paramOf("fl")).toContain("huisletter");
    expect(world().calls).toHaveLength(1);
  });

  test.each([
    ["Oudegracht 99A, Utrecht", 'type:adres AND huisnummer:99 AND straatnaam:"Oudegracht" AND huisletter:"A"'],
    ["Oudegracht 99-1, Utrecht", 'type:adres AND huisnummer:99 AND straatnaam:"Oudegracht" AND huisnummertoevoeging:("1" OR "01")'],
    ["Oudegracht 99 bis, Utrecht", 'type:adres AND huisnummer:99 AND straatnaam:"Oudegracht" AND huisnummertoevoeging:"bis"'],
    ["Oudegracht 99 B 2, Utrecht", 'type:adres AND huisnummer:99 AND straatnaam:"Oudegracht" AND huisletter:"B" AND huisnummertoevoeging:("2" OR "02")'],
  ])("%s asks the letter / toevoeging as fq", async (input, want) => {
    await runTest(findAddressDoc(CALLER, input, "id"), { route: () => docs({ weergavenaam: "x", huisletter: "A", huisnummertoevoeging: "1" }) });
    expect(fqOf().startsWith(want)).toBe(true);
  });

  test("postcode + number + letter", async () => {
    await runTest(findAddressDoc(CALLER, "3511AE 99A", "id"), { route: () => docs({ weergavenaam: "x", huisletter: "A" }) });
    expect(paramOf("q")).toBe("postcode:3511AE AND huisnummer:99");
    expect(fqOf()).toBe('type:adres AND huisletter:"A" AND -huisnummertoevoeging:[* TO *]');
  });

  test("several matches and no letter: the plain number wins when it is the only exact one", async () => {
    const f = await runTest(findAddressDoc(CALLER, "Dam 1, Goes", "id"), {
      route: () => docs({ weergavenaam: "Dam 1B-01, Goes", huisletter: "B", huisnummertoevoeging: "01" }, { weergavenaam: "Dam 1, Goes" }),
    });
    expect(f.doc.weergavenaam).toBe("Dam 1, Goes");
  });

  test("several matches that cannot be told apart: input error listing at most 10 weergavenamen", async () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ weergavenaam: `Dam 1B-${String(i).padStart(2, "0")}, Goes`, huisletter: "B", huisnummertoevoeging: String(i).padStart(2, "0") }));
    const exit = await runTestExit(findAddressDoc(CALLER, "Dam 1", "id"), { route: () => docs(...many) });
    const f = failure(exit) ?? "";
    expect(f).toContain("ToolInputError");
    expect(f).toContain("matches several addresses");
    expect(f).toContain("Dam 1B-09, Goes");
    expect(f).not.toContain("Dam 1B-10, Goes");
  });

  test("no exact hit: the free-text fallback answers, flagged approximate, when it is the same number", async () => {
    const f = await runTest(findAddressDoc(CALLER, "Dam 1, Amsterdam", "id"), {
      route: (u) => (u.searchParams.get("fq")?.includes("straatnaam") ? docs() : docs({ weergavenaam: "Damstraat 1, Amsterdam", huisnummer: 1, straatnaam: "Damstraat", woonplaatsnaam: "Amsterdam" })),
    });
    expect(f).toMatchObject({ doc: { weergavenaam: "Damstraat 1, Amsterdam" }, approx: true });
    // plain-number query, loose exact query, free text
    expect(world().calls).toHaveLength(3);
    expect(paramOf("rows", 2)).toBe("1");
  });

  test("the free-text fallback never answers with another huisnummer or suffix: address not found", async () => {
    for (const hit of [{ weergavenaam: "Dam 40C-C, Utrecht", huisnummer: 40, huisletter: "C", huisnummertoevoeging: "C" }, { weergavenaam: "Dam 1B, Amsterdam", huisnummer: 1, huisletter: "B", huisnummertoevoeging: "" }]) {
      const exit = await runTestExit(findAddressDoc(CALLER, "Dam 1, Amsterdam", "id"), { route: (u) => (u.searchParams.get("fq")?.includes("straatnaam") ? docs() : docs(hit)) });
      expect(failure(exit)).toContain("address not found");
    }
  });

  test("a letter that does not exist: input error naming the number without it", async () => {
    const plain = { weergavenaam: "Oudegracht 99, 3511AE Utrecht", huisnummer: 99, straatnaam: "Oudegracht", woonplaatsnaam: "Utrecht" };
    const exit = await runTestExit(findAddressDoc(CALLER, "Oudegracht 99A, Utrecht", "id"), { route: (u) => (u.searchParams.get("fq")?.includes("huisletter") ? docs() : docs(plain)) });
    const f = failure(exit) ?? "";
    expect(f).toContain("address not found");
    expect(f).toContain("no 99A");
    expect(f).toContain("Oudegracht 99, 3511AE Utrecht");
  });

  test("ambiguity candidates: one per street and place, with the total", async () => {
    const mk = (n: number, place: string) => ({ weergavenaam: `Dam 1, ${place}${n}`, huisnummer: 1, straatnaam: "Dam", woonplaatsnaam: `${place}${n}` });
    const same = Array.from({ length: 3 }, (_, i) => ({ weergavenaam: `Dam 1B-0${i}, Goes`, huisnummer: 1, straatnaam: "Dam", woonplaatsnaam: "Goes", huisletter: "B", huisnummertoevoeging: `0${i}` }));
    const exit = await runTestExit(findAddressDoc(CALLER, "Dam 1", "id"), {
      route: () => json({ response: { numFound: 40, docs: [mk(1, "A"), mk(2, "B"), ...same] } }),
    });
    const f = failure(exit) ?? "";
    expect(f).toContain("40 in all");
    expect(f).toContain("Dam 1B-00, Goes");
    expect(f).not.toContain("Dam 1B-01, Goes");
  });

  describe("an approximate hit must be the asked street and place", () => {
    const hit = (o: Record<string, unknown>) => (u: URL) => (u.searchParams.get("fq")?.includes("straatnaam") ? docs() : docs({ huisnummer: 99, ...o }));
    const run = (input: string, o: Record<string, unknown>) => runTestExit(findAddressDoc(CALLER, input, "id"), { route: hit(o) });

    test("the same number in another street is refused without a hint: it is another object", async () => {
      const exit = await run("Oudegrach 99, Utrecht", { weergavenaam: "Abstederdijk 99, 3582BK Utrecht", straatnaam: "Abstederdijk", woonplaatsnaam: "Utrecht", gemeentenaam: "Utrecht" });
      const f = failure(exit) ?? "";
      expect(f).toContain("address not found");
      expect(f).not.toContain("Did you mean");
    });

    test("the free-text fallback asks the number and a typo-tolerant street", async () => {
      await run("Oudegrach 99, Utrecht", { weergavenaam: "x", straatnaam: "Oudegracht", woonplaatsnaam: "Utrecht" });
      const last = world().calls.at(-1)?.url ?? "";
      const u = new URL(last);
      expect(u.searchParams.get("q")).toBe("Oudegrach~ 99 Utrecht");
      expect(u.searchParams.get("fq")).toBe('type:adres AND huisnummer:99 AND (woonplaatsnaam:"Utrecht" OR gemeentenaam:"Utrecht")');
    });

    test.each([
      ["a near spelling of the street", "Oudegrach 99, Utrecht", { straatnaam: "Oudegracht", woonplaatsnaam: "Utrecht" }],
      ["a street the asked name starts", "Oudegracht 99, Utrecht", { straatnaam: "Oudegracht Noordzijde", woonplaatsnaam: "Utrecht" }],
      ["no accents or case", "súdwest 99, Heerenveen", { straatnaam: "Sudwest", woonplaatsnaam: "Heerenveen" }],
      ["the place as gemeente", "Oudegracht 99, Utrecht", { straatnaam: "Oudegracht", woonplaatsnaam: "Vleuten", gemeentenaam: "Utrecht" }],
    ])("%s answers, flagged", async (_n, input, o) => {
      const f = await runTest(findAddressDoc(CALLER, input, "id"), { route: hit({ weergavenaam: "x", ...o }) });
      expect(f.approx).toBe(true);
    });

    test("the right street in another place is refused", async () => {
      const exit = await run("Oudegracht 99, Utrecht", { weergavenaam: "Oudegracht 99, Alkmaar", straatnaam: "Oudegracht", woonplaatsnaam: "Alkmaar", gemeentenaam: "Alkmaar" });
      expect(failure(exit)).toContain("Did you mean Oudegracht 99, Alkmaar?");
    });
  });

  test.each(["3511 99", "3511 99 Utrecht"])("'%s': a postcode needs its two letters, no request", async (input) => {
    const exit = await runTestExit(findAddressDoc(CALLER, input, "id"), { route: () => docs() });
    expect(failure(exit)).toContain("a postcode needs its two letters ('3511AB 99')");
    expect(world().calls).toHaveLength(0);
  });

  test("'1-H' is a letter or a toevoeging: one query for both, the one that exists answers", async () => {
    const f = await runTest(findAddressDoc(CALLER, "F.C. Dondersstraat 1-H, Amsterdam", "id"), { route: () => docs({ weergavenaam: "F.C. Dondersstraat 1-H, Amsterdam", huisnummer: 1, huisletter: "", huisnummertoevoeging: "H" }) });
    expect(f).toMatchObject({ approx: false });
    expect(fqOf()).toContain('(huisletter:"H" OR huisnummertoevoeging:"H")');
    expect(fqOf()).not.toContain("-huisnummertoevoeging");
    expect(world().calls).toHaveLength(1);
  });

  test("'1-H' that exists as letter and as toevoeging: ambiguous, both are listed", async () => {
    const exit = await runTestExit(findAddressDoc(CALLER, "Dam 1-H, Goes", "id"), { route: () => docs({ weergavenaam: "Dam 1H, Goes", huisnummer: 1, huisletter: "H" }, { weergavenaam: "Dam 1-H, Goes", huisnummer: 1, huisnummertoevoeging: "H" }) });
    const f = failure(exit) ?? "";
    expect(f).toContain("matches several addresses");
    expect(f).toContain("Dam 1H, Goes");
    expect(f).toContain("Dam 1-H, Goes");
  });

  test.each([["Dam 1-1, Goes", "01"], ["Dam 1-01, Goes", "1"]])("%s is the stored toevoeging '%s' too: compared as numbers", async (input, stored) => {
    const f = await runTest(findAddressDoc(CALLER, input, "id"), { route: () => docs({ weergavenaam: "Dam 1-x, Goes", huisnummer: 1, huisnummertoevoeging: stored }) });
    expect(f.approx).toBe(false);
  });

  test("a letter that does not exist lists the distinct addresses that do, with the total", async () => {
    const complex = Array.from({ length: 12 }, (_, i) => ({ weergavenaam: `Dam 1B-${String(i).padStart(2, "0")}, Goes`, huisnummer: 1, straatnaam: "Dam", woonplaatsnaam: "Goes", huisletter: "B", huisnummertoevoeging: String(i).padStart(2, "0") }));
    const exit = await runTestExit(findAddressDoc(CALLER, "Dam 1B-99, Goes", "id"), { route: (u) => (u.searchParams.get("fq")?.includes("huisnummertoevoeging:(") || u.searchParams.get("fq")?.includes('huisnummertoevoeging:"99"') ? docs() : json({ response: { numFound: 40, docs: [...complex, complex[0]] } })) });
    const f = failure(exit) ?? "";
    expect(f).toContain("no 1B-99");
    expect(f).toContain("Dam 1B-00, Goes");
    expect(f).toContain("Dam 1B-09, Goes");
    expect(f).not.toContain("Dam 1B-10, Goes");
    expect(f).toContain("40 in all");
  });

  test.each(["Amsterdam", "Dam, Amsterdam", "3511AE", "GM0363"])("%s is no address: input error with the caller's hint for places", async (input) => {
    const exit = await runTestExit(findAddressDoc(CALLER, input, "id", "For a place use pdok_locate."), { route: () => docs() });
    expect(failure(exit)).toContain("no huisnummer");
    expect(failure(exit)).toContain("For a place use pdok_locate.");
    expect(world().calls).toHaveLength(0);
  });

  test("not found", async () => {
    const exit = await runTestExit(findAddressDoc(CALLER, "Xyzzy 1, Nergens", "id"), { route: () => docs() });
    expect(failure(exit)).toContain("address not found");
  });

  test.each([
    ["0363200003761447", "nummeraanduiding_id:0363200003761447"],
    ["0363010003761571", "adresseerbaarobject_id:0363010003761571"],
    ["0363020000000001", "adresseerbaarobject_id:0363020000000001"],
    ["0363030000000001", "adresseerbaarobject_id:0363030000000001"],
  ])("BAG id %s: fq %s", async (id, fq) => {
    const f = await runTest(findAddressDoc(CALLER, id, "id"), { route: () => docs({ weergavenaam: "nevenadres", adrestype: "nevenadres" }, DAM) });
    expect(fqOf()).toBe(fq);
    expect(f.doc.adrestype).toBe("hoofdadres");
  });

  test("a pand id is no address id", async () => {
    const exit = await runTestExit(findAddressDoc(CALLER, "0363100012345678", "id"), { route: () => docs() });
    expect(failure(exit)).toContain("is not an address id");
    expect(world().calls).toHaveLength(0);
  });

  test("an upstream 500 fails", async () => {
    const exit = await runDrivenExit(findAddressDoc(CALLER, "Dam 1, Amsterdam", "id"), { route: () => json({}, 500) });
    expect(failure(exit)).toContain("UpstreamError");
  });
});

/** Docs cut from real Locatieserver answers (2026-12-22): the place query, then the street query. */
function answers(places: Record<string, string>[], streets: Record<string, string>[] = []) {
  return (u: URL) => (/type:\(gemeente/.test(u.searchParams.get("fq") ?? "") ? docs(...places) : docs(...streets));
}

function doc(type: string, weergavenaam: string, gemeentecode: string, ll = "POINT(5 52)"): Record<string, string> {
  return { type, weergavenaam, gemeentecode, centroide_ll: ll };
}

const HAAG = [doc("gemeente", "Gemeente 's-Gravenhage", "0518"), doc("woonplaats", "'s-Gravenhage, 's-Gravenhage, Zuid-Holland", "0518")];

describe("findStreetDoc: a place with the suffix of its provincie", () => {
  const street = (woonplaatsnaam: string, gemeentenaam: string, id: string) => ({ straatnaam: "Kerkstraat", woonplaatsnaam, gemeentenaam, openbareruimte_id: id, woonplaatscode: id });
  // another street of that name in the gemeente, before the one in the woonplaats itself
  const found = [street("Well L", "Bergen (LI)", "1"), street("Bergen (LI)", "Bergen (LI)", "2")];
  const NH = street("Bergen (NH)", "Bergen (NH)", "3");

  test.each<[string, string | undefined]>([
    ["Kerkstraat", "Bergen (L)"],
    ["Kerkstraat", "Bergen (LI)"],
    ["Kerkstraat Bergen (L.)", undefined],
    ["Kerkstraat Bergen (LI)", undefined],
  ])("%s, %p", async (name, plaats) => {
    const r = await runTest(findStreetDoc(CALLER, name, plaats), { route: () => docs(...found, ...(plaats ? [] : [NH])) });
    expect(r?.doc.openbareruimte_id).toBe("2");
    expect(r?.others).toEqual(["Kerkstraat, Well L (gemeente Bergen (LI))"]);
  });

  test("the request asks for a place in Limburg in both spellings", async () => {
    await runTest(findStreetDoc(CALLER, "Kerkstraat", "Bergen (LI)"), { route: () => docs(...found) });
    expect(new URL(world().calls[0]?.url ?? "").searchParams.get("fq")).toBe(
      'type:weg AND (woonplaatsnaam:"Bergen (LI)" OR woonplaatsnaam:"Bergen (L)" OR gemeentenaam:"Bergen (LI)" OR gemeentenaam:"Bergen (L)")',
    );
  });
});

describe("locate: a street must hold every word of the query", () => {
  test("'Spui Den Haag' is the Spui in Den Haag, not the hamlet Spui", async () => {
    const places = [doc("woonplaats", "Spui, Terneuzen, Zeeland", "0715"), ...HAAG];
    const l = await runTest(locate(CALLER, "Spui Den Haag"), { route: answers(places, [doc("weg", "Spui, 's-Gravenhage", "0518")]) });
    expect(l.naam).toBe("Spui, 's-Gravenhage");
    expect(l.benadering).toBeUndefined();
  });

  test("'station Zwolle' is Zwolle, flagged, not a street Station elsewhere", async () => {
    const places = [doc("gemeente", "Gemeente Zwolle", "0193"), doc("woonplaats", "Zwolle, Zwolle, Overijssel", "0193"), doc("buurt", "Vlodrop Station Roerdalen", "1669")];
    const l = await runTest(locate(CALLER, "station Zwolle"), { route: answers(places, [doc("weg", "Station, Vlodrop", "1669")]) });
    expect(l).toMatchObject({ naam: "Zwolle, Zwolle, Overijssel", benadering: true });
  });

  test.each(["Spui The Hague", "Spui, Den Haag"])("an alias inside the text names the same place: %s", async (input) => {
    const l = await runTest(locate(CALLER, input), { route: answers([], [doc("weg", "Spui, 's-Gravenhage", "0518")]) });
    expect(l.benadering).toBeUndefined();
  });

  test("a street that carries the alias word itself is not flagged either", async () => {
    const l = await runTest(locate(CALLER, "Friesland Amsterdam"), { route: answers([], [doc("weg", "Friesland, Amsterdam", "0363")]) });
    expect(l.benadering).toBeUndefined();
  });

  test.each(["Utrecht, Nederland", "Utrecht, Netherlands", "Utrecht, NL"])("the country is no part of the place: %s", async (input) => {
    const utrecht = [doc("woonplaats", "Utrecht, Utrecht, Utrecht", "0344")];
    const l = await runTest(locate(CALLER, input), { route: answers(utrecht) });
    expect(l.naam).toBe("Utrecht, Utrecht, Utrecht");
    expect(l.benadering).toBeUndefined();
    expect(new URL(world().calls[0]?.url ?? "").searchParams.get("q")).toBe("Utrecht");
    expect(world().calls[0]?.url).not.toContain("woonplaatsnaam");
  });

  test("an address with the country keeps its place filter", () => {
    expect(attemptsFor("Dam 1, Amsterdam, Nederland")[0]?.p.fq).toContain('woonplaatsnaam:"Amsterdam"');
  });
});

describe("locate: other ways to write a place are not flagged", () => {
  const HENGELO = [doc("gemeente", "Gemeente Hengelo", "0164"), doc("woonplaats", "Hengelo, Bronckhorst, Gelderland", "1876", "POINT(6.3 52.05)")];

  test.each<[string, Record<string, string>[]]>([
    ["gemeente Den Haag", HAAG],
    ["stad Den Haag", HAAG],
    ["plaats Den Haag", HAAG],
    ["Hengelo Gld", HENGELO],
    ["Hengelo (Gld)", HENGELO],
    ["Bergen (LI)", [doc("gemeente", "Gemeente Bergen (L)", "0893")]],
    ["Raalte Ov", [doc("woonplaats", "Raalte, Raalte, Overijssel", "0177")]],
    ["Bergen NH", [doc("woonplaats", "Bergen, Bergen (NH.), Noord-Holland", "0373")]],
    ["Delft ZH", [doc("woonplaats", "Delft, Delft, Zuid-Holland", "0503")]],
    ["Weert Lb", [doc("woonplaats", "Weert, Weert, Limburg", "0988")]],
    ["Oss NB", [doc("woonplaats", "Oss, Oss, Noord-Brabant", "0828")]],
    ["Snits", [doc("woonplaats", "Sneek, Súdwest-Fryslân, Fryslân", "1900")]],
    ["A'dam", [doc("woonplaats", "Amsterdam, Amsterdam, Noord-Holland", "0363")]],
    ["A’dam", [doc("woonplaats", "Amsterdam, Amsterdam, Noord-Holland", "0363")]],
  ])("%s", async (input, places) => {
    const l = await runTest(locate(CALLER, input), { route: answers(places) });
    expect(l.benadering).toBeUndefined();
  });

  // in the order of a real answer (2027-01-02, the first two score the same), and with the first two turned round
  const BERGENS = [doc("gemeente", "Gemeente Bergen (L)", "0893"), doc("gemeente", "Gemeente Bergen (NH)", "0373"), doc("gemeente", "Gemeente Bergen op Zoom", "0748")];
  test.each([
    ["Bergen (LI)", "0893"],
    ["Bergen (L.)", "0893"],
    ["Bergen (NH.)", "0373"],
  ])("the suffix picks the gemeente: %s", async (input, gemeentecode) => {
    for (const places of [BERGENS, [BERGENS[1]!, BERGENS[0]!, BERGENS[2]!]]) {
      const l = await runTest(locate(CALLER, input), { route: answers(places) });
      expect(l).toMatchObject({ gemeente: `GM${gemeentecode}` });
      expect(l.benadering).toBeUndefined();
    }
  });

  test("the province picks the town of that name", async () => {
    const l = await runTest(locate(CALLER, "Hengelo Gld"), { route: answers(HENGELO) });
    expect(l.naam).toBe("Hengelo, Bronckhorst, Gelderland");
  });

  test.each([
    ["A'dam", "Amsterdam"],
    ["Snits", "Sneek"],
    ["Ljouwert", "Leeuwarden"],
    ["The Hague", "Den Haag"],
    ["Rotterdam The Hague Airport", "Rotterdam The Hague Airport"],
  ])("%s is asked as %s (PDOK doesn't know it)", async (input, q) => {
    await runTest(locate(CALLER, input), { route: answers([doc("woonplaats", `${q}, ${q}, Fryslân`, "1900")]) });
    expect(new URL(world().calls[0]?.url ?? "").searchParams.get("q")).toBe(q);
  });

  test.each(["Zuidlaren, Drenthe", "Hengelo, Gelderland", "Hengelo, Gld", "Goutum, Fryslân", "Goutum, Friesland", "Bergen, NH"])("%s: a province is text, not a place filter", (input) => {
    expect(attemptsFor(input)[0]?.p.fq).toBe("type:(gemeente OR woonplaats OR wijk OR buurt)");
    expect(attemptsFor(input)[0]?.p.q).toBe(input.replace(",", ""));
  });

  test.each([
    ["Amersfoort, Utrecht", "Utrecht"],
    ["Middelburg, Zeeland", "Zeeland"],
    ["Winschoten, Groningen", "Groningen"],
  ])("%s: a place in the town or the province of that name, a street in the town only", (input, name) => {
    const inTown = `woonplaatsnaam:"${name}" OR gemeentenaam:"${name}"`;
    expect(attemptsFor(input).map((a) => a.p.fq)).toEqual([
      `type:(gemeente OR woonplaats OR wijk OR buurt) AND (${inTown} OR provincienaam:"${name}")`,
      `type:(weg OR postcode OR adres) AND (${inTown})`,
    ]);
  });

  test("'The Hague' is the city, not a street that carries the words", async () => {
    const l = await runTest(locate(CALLER, "The Hague"), { route: answers(HAAG, [doc("weg", "Rotterdam The Hague 11, Rotterdam", "0599")]) });
    expect(l.naam).toBe("'s-Gravenhage, 's-Gravenhage, Zuid-Holland");
    expect(l.benadering).toBeUndefined();
  });

  test("an address in 'The Hague' filters on Den Haag", () => {
    expect(attemptsFor("Spui 70, The Hague")[0]?.p.fq).toContain('woonplaatsnaam:"Den Haag"');
  });

  test.each<[string, string]>([
    ["Markt Den Bosch", "Markt, 's-Hertogenbosch"],
    ["1e Jan Steenstraat Amsterdam", "Eerste Jan Steenstraat, Amsterdam"],
    ["2e Jan Steenstraat Amsterdam", "Tweede Jan Steenstraat, Amsterdam"],
    ["3e Oosterparkstraat Amsterdam", "Derde Oosterparkstraat, Amsterdam"],
  ])("a street: %s", async (input, name) => {
    const town = [doc("woonplaats", "Amsterdam, Amsterdam, Noord-Holland", "0363")];
    const l = await runTest(locate(CALLER, input), { route: answers(town, [doc("weg", name, "0363")]) });
    expect(l.naam).toBe(name);
    expect(l.benadering).toBeUndefined();
  });

  test("a type word alone asks no street, and a look-alike street does not answer for the gemeente", async () => {
    const l = await runTest(locate(CALLER, "gemeente Den Haag"), { route: answers(HAAG, [doc("weg", "Gravenhagestraat, Den Helder", "0400")]) });
    expect(l.naam).toBe("'s-Gravenhage, 's-Gravenhage, Zuid-Holland");
  });

  test("a street named after a type word is still found", async () => {
    const l = await runTest(locate(CALLER, "Plaats Den Haag"), { route: answers(HAAG, [doc("weg", "Plaats, 's-Gravenhage", "0518")]) });
    expect(l.naam).toBe("Plaats, 's-Gravenhage");
  });
});

describe("locate: one word must be a word of the name", () => {
  test.each<[string, string]>([
    ["Hout", "Houten, Houten, Utrecht"],
    ["gemeente Hout", "Gemeente Houten"],
  ])("%s is not quietly %s", async (input, name) => {
    const l = await runTest(locate(CALLER, input), { route: answers([doc("woonplaats", name, "0321")]) });
    expect(l.benadering).toBe(true);
  });

  test.each<[string, string]>([
    ["Michielsgestel", "Sint-Michielsgestel, Sint-Michielsgestel, Noord-Brabant"],
    ["Alphen a/d Rijn", "Alphen aan den Rijn, Alphen aan den Rijn, Zuid-Holland"],
    ["Kalverstr. Amsterdam", "Kalverstraat, Amsterdam"],
  ])("a whole word, or a prefix among more words: %s", async (input, name) => {
    const l = await runTest(locate(CALLER, input), { route: answers([doc("woonplaats", name, "0344")]) });
    expect(l.benadering).toBeUndefined();
  });
});

describe("locate: an address for a question without huisnummer", () => {
  const METRO = doc("adres", "Metrostation Centraal Station, Amsterdam", "0363");

  test("is approximate, though its name holds every word", async () => {
    const l = await runTest(locate(CALLER, "Centraal Station Amsterdam"), { route: answers([], [METRO]) });
    expect(l).toMatchObject({ type: "adres", benadering: true });
  });

  test("a weg is not", async () => {
    const l = await runTest(locate(CALLER, "Coolsingel Rotterdam"), { route: answers([], [doc("weg", "Coolsingel, Rotterdam", "0599")]) });
    expect(l.benadering).toBeUndefined();
  });
});

describe("linkedParcels", () => {
  const address = { weergavenaam: "Dam 1, 1012JS Amsterdam", straatnaam: "Dam", huisnummer: 1, woonplaatsnaam: "Amsterdam", gemeentenaam: "Amsterdam", gemeentecode: "0363", centroide_rd: "POINT(121400 487400)", gekoppeld_perceel: ["ASD04-F-2", "ASD04-F-1", "ASD04-F-3"] };
  const route = (u: URL) =>
    u.searchParams.get("fq")?.startsWith("type:perceel")
      ? docs({ identificatie: "ASD04-F-1" }, { identificatie: "ASD04-F-2" })
      : json({ response: { numFound: 1, docs: [address] } });
  const options = { fl: "identificatie,geometrie_rd", addressFields: ["centroide_rd", "gemeentecode"], max: 2, placeHint: "" };

  test("the parcels in the address's order, at most max, with the asked fields", async () => {
    const r = await runTest(linkedParcels(CALLER, "Dam 1, Amsterdam", options), { route });
    const [first, second] = world().calls.map((c) => new URL(c.url).searchParams);
    expect(first?.get("fl")).toEndWith("gekoppeld_perceel,centroide_rd,gemeentecode");
    expect(second?.get("fl")).toBe("identificatie,geometrie_rd");
    expect(second?.get("fq")).toBe('type:perceel AND identificatie:("ASD04-F-2" OR "ASD04-F-1")');
    expect(r.address).toMatchObject({ centroide_rd: "POINT(121400 487400)", gemeentecode: "0363", gemeentenaam: "Amsterdam" });
    expect(r.parcels.map((p) => p.identificatie)).toEqual(["ASD04-F-2", "ASD04-F-1"]);
    expect([r.linked, r.missing, r.approx]).toEqual([3, 0, false]);
    expect(r.bron).toEqual(world().calls.map((c) => c.url));
  });

  test("no linked parcel: no second request", async () => {
    const r = await runTest(linkedParcels(CALLER, "Dam 1, Amsterdam", options), { route: () => json({ response: { numFound: 1, docs: [{ ...address, gekoppeld_perceel: [] }] } }) });
    expect([r.parcels, r.linked, r.missing]).toEqual([[], 0, 0]);
    expect(world().calls).toHaveLength(1);
  });
});
