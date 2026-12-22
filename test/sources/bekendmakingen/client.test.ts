import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { Breaker } from "../../../src/core/breaker.ts";
import { ToolInputError } from "../../../src/core/errors.ts";
import { UpstreamSettings } from "../../../src/core/http/settings.ts";
import { creatorName, geoFor, groupCounts, locateBij, lookupDetail, pickCreator, resolveCreator, searchPage, verifyTerms } from "../../../src/sources/bekendmakingen/client.ts";
import type { Loc } from "../../../src/sources/shared/pdok.ts";
import { drive, json, runDriven, runDrivenExit, runTest, testSession } from "../../support/effect.ts";
import { buildCql } from "../../../src/sources/bekendmakingen/cql.ts";
import { either, facetXml, fixture, OUDEGRACHT, pdokRoute, sruRoute, xml } from "./support.ts";

const LOC: Loc = { naam: "Oudegracht 119, 3511AH Utrecht", type: "adres", lat: 52.0905, lon: 5.1205 } as Loc;
const loc = (type: string, naam = "X, 1234AB Utrecht"): Loc => ({ ...LOC, type, naam }) as Loc;
const FILTERS = { blad: "gemeenteblad" };
const SEVEN = buildCql({}, { privacy: false, sort: "none" });
const PAGE = { limit: 20, start: 1, relevantie: false };

function messageOf(exit: { _tag: string }): string {
  return JSON.stringify(exit);
}

describe("creator resolution", () => {
  test("Den Haag is published as 's-Gravenhage; the lookup drops the leading 's- (the index splits at the apostrophe)", () => {
    expect(creatorName("Den Haag")).toBe("'s-gravenhage");
    expect(creatorName("Gemeente Utrecht")).toBe("Utrecht");
  });

  test.each([
    ["Den Haag", "'s-gravenhage"],
    ["gemeente Den Haag", "'s-gravenhage"],
    ["Den Bosch", "'s-hertogenbosch"],
    ["Gemeente Den Bosch", "'s-hertogenbosch"],
    ["Utrecht", "Utrecht"],
    ["provincie Utrecht", "Utrecht"],
    ["provincie Friesland", "fryslan"],
  ])("the prefix comes off before the alias: %s", (input, name) => {
    expect(creatorName(input)).toBe(name);
  });

  test("the alias of Friesland picks the published Fryslân", () => {
    expect(pickCreator(creatorName("provincie Friesland"), ["Fryslân"])).toBe("Fryslân");
  });

  test("pickCreator: exact (any case) first, a single candidate next, else the candidates", () => {
    expect(pickCreator("utrecht", ["Utrecht (provincie)", "Utrecht"])).toBe("Utrecht");
    expect(pickCreator("Gravenhage", ["'s-Gravenhage"])).toBe("'s-Gravenhage");
    expect(pickCreator("Bergen", ["Bergen (L)", "Bergen (NH)"])).toEqual(["Bergen (L)", "Bergen (NH)"]);
    expect(pickCreator("Zzz", [])).toEqual([]);
  });

  test("alias: the facet request asks for gravenhage; the answer's spelling is used and cached for the next call", async () => {
    const queries: string[] = [];
    const route = sruRoute((r) => {
      queries.push(r.query);
      return facetXml("dt.creator", [["'s-Gravenhage", 40]]);
    });
    const out = await runDriven(Effect.all([resolveCreator("Den Haag"), resolveCreator("den haag")]), { route, clock: "test" });
    expect(out).toEqual(["'s-Gravenhage", "'s-Gravenhage"]);
    expect(queries).toEqual([`${SEVEN} AND dt.creator all "gravenhage"`]);
  });

  test("several candidates and no exact one: an input error listing them", async () => {
    const route = sruRoute(() => facetXml("dt.creator", [["Bergen (L)", 3], ["Bergen (NH)", 2]]));
    const exit = await runDrivenExit(resolveCreator("Bergen"), { route, clock: "test" });
    expect(messageOf(exit)).toContain("is ambiguous");
    expect(messageOf(exit)).toContain("Bergen (L); Bergen (NH)");
  });

  test("none: did-you-mean from the cached top list of creators", async () => {
    const route = sruRoute((r) => (r.query.includes("dt.creator all") ? facetXml("dt.creator", []) : facetXml("dt.creator", [["Utrecht", 900], ["Amersfoort", 500], ["Rotterdam", 400]])));
    const exit = await runDrivenExit(resolveCreator("Utrech"), { route, clock: "test" });
    expect(messageOf(exit)).toContain('no organisatie \\"Utrech\\" in the publications');
    expect(messageOf(exit)).toContain("Did you mean Utrecht");
  });
});

describe("soort and activiteit checks", () => {
  const terms = sruRoute(() => facetXml("dt.type", [["omgevingsvergunning", 900], ["evenementenvergunning", 100]]));

  test("a known value is returned in the published spelling", async () => {
    const out = await runDriven(verifyTerms({ ...FILTERS, soort: "Omgevingsvergunning" }), { route: terms, clock: "test" });
    expect(out.soort).toBe("omgevingsvergunning");
  });

  test("an unknown value is an input error with the nearest known ones", async () => {
    const exit = await runDrivenExit(verifyTerms({ ...FILTERS, soort: "omgevingsvergunningg" }), { route: terms, clock: "test" });
    expect(messageOf(exit)).toContain('unknown soort \\"omgevingsvergunningg\\"');
    expect(messageOf(exit)).toContain("Did you mean omgevingsvergunning");
  });
});

describe("soort resolved to a person label", () => {
  test("a published label about private persons is refused even when the typed value was not on the list", async () => {
    const terms = sruRoute(() => facetXml("dt.type", [["Gerechtelijke aankondigingen | Overige aankondigingen", 5]]));
    const exit = await runDrivenExit(verifyTerms({ ...FILTERS, soort: "gerechtelijke aankondigingen | overige aankondigingen" }), { route: terms, clock: "test" });
    expect(messageOf(exit)).toContain("publications about private persons");
  });
});

describe("locateBij: a typed coordinate is a point only", () => {
  test("lat,lon reverse-geocodes to an address name, but the street clause is not built from it", async () => {
    const out = await runDriven(locateBij("52.0907,5.1214", 500), { route: pdokRoute(OUDEGRACHT), clock: "test" });
    expect(out.geo.street).toBeUndefined();
    expect(out.geo.point).toEqual({ lat: 52.0907, lon: 5.1214 });
  });

  test("an address keeps the street clause", async () => {
    const out = await runDriven(locateBij("Oudegracht 119, Utrecht", 500), { route: pdokRoute(OUDEGRACHT), clock: "test" });
    expect(out.geo.street).toEqual({ straat: "Oudegracht", woonplaats: "Utrecht" });
  });
});

describe("geoFor", () => {
  test.each([
    ["adres", true, true],
    ["weg", false, true],
    ["postcode", true, false],
    ["coördinaat", true, false],
  ])("%s: point %p, street %p", (type, point, street) => {
    const { geo } = geoFor(loc(type), 500);
    expect(Boolean(geo.point)).toBe(point);
    expect(Boolean(geo.street)).toBe(street);
    expect(geo.km).toBe(0.5);
  });

  test.each(["woonplaats", "gemeente", "provincie", "wijk", "buurt"])("%s is no location: input error", (type) => {
    expect(() => geoFor(loc(type), 500)).toThrow(ToolInputError);
  });

  test("rd is the point in Rijksdriehoek metres", () => {
    const { rd } = geoFor(loc("adres"), 500);
    expect(Math.round(rd.x / 1000)).toBe(137);
    expect(Math.round(rd.y / 1000)).toBe(456);
  });
});

describe("search pages", () => {
  test("rows and totaal; the second identical call is served from the cache", async () => {
    let n = 0;
    const route = sruRoute(() => (n++, fixture("search.xml")));
    const [a, b] = await runDriven(Effect.all([searchPage(FILTERS, PAGE), searchPage(FILTERS, PAGE)], { concurrency: 1 }), { route, clock: "test" });
    expect(a.totaal).toBe(12345);
    expect(a.rows.map((r) => r.id)).toEqual(["gmb-2026-587395", "gmb-2026-591710", "prb-2026-21834", "prb-2026-21881"]);
    expect(b).toEqual(a);
    expect(n).toBe(1);
  });

  test("the request carries the privacy NOT clauses and the newest-first sort inside the CQL", async () => {
    const seen: URLSearchParams[] = [];
    const route = sruRoute((r) => (seen.push(r.params), fixture("empty.xml")));
    await runDriven(searchPage(FILTERS, PAGE), { route, clock: "test" });
    const q = seen[0]?.get("query") ?? "";
    expect(q).toContain('NOT dt.type=="echtscheiding of ontbinding"');
    expect(q).toEndWith("sortBy dt.date/sort.descending");
    expect(seen[0]?.get("maximumRecords")).toBe("20");
  });

  test("groupCounts carries the privacy NOT clauses too (a count with zoek or bij is a lookup) and reads the facet", async () => {
    const seen: string[] = [];
    const route = sruRoute((r) => (seen.push(r.query), fixture("facets.xml")));
    const out = await runDriven(groupCounts(FILTERS, "soort", 10), { route, clock: "test" });
    expect(seen[0]).toContain('NOT dt.type adj "Gerechtelijke aankondigingen"');
    expect(seen[0]).toContain('NOT dt.type=="echtscheiding of ontbinding"');
    expect(seen[0]).not.toContain("sortBy");
    expect(out.totaal).toBe(6854);
    expect(out.groepen.length).toBe(6);
    expect(out.groepen[0]).toEqual({ waarde: "overige overheidsinformatie", aantal: 2919 });
  });

  test("a diagnostic is an input error with the hint, not a crash", async () => {
    const exit = await runDrivenExit(searchPage(FILTERS, PAGE), { route: sruRoute(() => fixture("diagnostic.xml")), clock: "test" });
    expect(messageOf(exit)).toContain("rejected the query");
    expect(messageOf(exit)).toContain("ToolInputError");
  });

  test("an upstream 500 is an UpstreamError", async () => {
    const exit = await runDrivenExit(searchPage(FILTERS, PAGE).pipe(Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), retries: 0 })), { route: sruRoute(() => xml("down", 500)), clock: "test" });
    expect(messageOf(exit)).toContain("UpstreamError");
  });
});

describe("second line of defence", () => {
  test("a returned record whose types hit the person list is dropped from the rows (fetched still counts it)", async () => {
    const route = sruRoute(() => fixture("old-person.xml"));
    const page = await runDriven(searchPage(FILTERS, PAGE), { route, clock: "test" });
    expect(page.rows).toEqual([]);
    expect(page.fetched).toBe(1);
  });
});

describe("staleness", () => {
  test("a failing SRU within the hour is answered from the stored page; after it, the error shows", async () => {
    let down = false;
    const route = sruRoute(() => (down ? xml("down", 500) : fixture("search.xml")));
    const once = Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), retries: 0 });
    const s = testSession({ route, clock: "test" });
    try {
      const fresh = await s.run(drive(searchPage(FILTERS, PAGE).pipe(once)));
      down = true;
      const within = await s.run(drive(Effect.andThen(TestClock.adjust("40 minutes"), searchPage(FILTERS, PAGE).pipe(once))));
      expect(within).toEqual(fresh);
      const after = await s.runExit(drive(Effect.andThen(TestClock.adjust("30 minutes"), searchPage(FILTERS, PAGE).pipe(once))));
      expect(after._tag).toBe("Failure");
    } finally {
      await s.dispose();
    }
  });
});

describe("lookup", () => {
  test("by id; a miss is not stored (it may be indexed soon)", async () => {
    let n = 0;
    const route = sruRoute((r) => {
      n++;
      expect(r.query).toBe('dt.identifier=="gmb-2026-594713"');
      return n === 1 ? fixture("empty.xml") : fixture("lookup.xml");
    });
    const [first, second, third] = await runDriven(Effect.all([lookupDetail("gmb-2026-594713"), lookupDetail("gmb-2026-594713"), lookupDetail("gmb-2026-594713")], { concurrency: 1 }), { route, clock: "test" });
    expect(first).toBeNull();
    expect(second?.id).toBe("gmb-2026-594713");
    expect(third?.id).toBe("gmb-2026-594713");
    expect(n).toBe(2);
  });
});

describe("its own breaker", () => {
  test("SRU failing opens bekendmakingen-sru only: tk-sru stays closed", async () => {
    const route = either(sruRoute(() => xml("down", 504)), (u) => (u.hostname === "api.pdok.nl" ? json({}) : undefined));
    const once = Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), retries: 0 });
    const states = await runTest(
      drive(
        Effect.gen(function* () {
          for (let i = 0; i < 5; i++) yield* Effect.exit(searchPage({ blad: "gemeenteblad", zoek: `t${i}` }, PAGE).pipe(once));
          const b = yield* Breaker;
          return [yield* b.state("bekendmakingen-sru"), yield* b.state("tk-sru")];
        }),
      ),
      { route, clock: "test" },
    );
    expect(states[0]?._tag).toBe("open");
    expect(states[1]?._tag).toBe("closed");
  });
});
