// Offline tests: filter clauses, count groups, court ranking, and "today" in Europe/Amsterdam (fixed system clock).
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { dateRange } from "../../../src/sources/rechtspraak/dates.ts";
import { buildFilters, type FilterInput } from "../../../src/sources/rechtspraak/filters.ts";
import { clip, groups, type GroupBy } from "../../../src/sources/rechtspraak/groups.ts";
import { actief, courtRank, type Instantie } from "../../../src/sources/rechtspraak/lists.ts";
import type { Zoek } from "../../../src/sources/rechtspraak/search.ts";
import { runTest, text, world, type Route } from "../../support/effect.ts";
import { fixture } from "./fixtures.ts";

const RG = "http://psi.rechtspraak.nl/rechtsgebied#";
const HR = "http://standaarden.overheid.nl/owms/terms/Hoge_Raad_der_Nederlanden";
const PHR = "http://standaarden.overheid.nl/owms/terms/Parket_bij_de_Hoge_Raad";

/** Value lists from the fixtures; anything else is a 404 (the tests here send no searches). */
const lists: Route = (u) => {
  if (u.pathname === "/Waardelijst/Instanties") return text(fixture("instanties.xml"), 200, "application/xml");
  if (u.pathname === "/Waardelijst/Rechtsgebieden") return text(fixture("rechtsgebieden.xml"), 200, "application/xml");
  return undefined;
};

function filtersOf(input: FilterInput) {
  return runTest(buildFilters(input), { route: lists });
}

function groupsOf(per: GroupBy, zoek: Zoek, now?: string) {
  return runTest(groups(per, { zoek, uitleg: {} }, now), { route: lists });
}

afterEach(() => {
  setSystemTime(); // back to the real clock
});

describe("today is Amsterdam's, not UTC's", () => {
  // 23:30 UTC on 31 December is 00:30 on 1 January in Amsterdam (winter, +01:00); 22:30 UTC in July is 00:30 (+02:00)
  test.each([
    ["2026-12-31T23:30:00Z", "2026-12-01..", ["2026-12-01", "2027-01-01"]],
    ["2026-12-31T23:30:00Z", "2027-01-01..", ["2027-01-01", "2027-01-01"]], // reversed if "today" were UTC's
    ["2026-07-14T22:30:00Z", "2026-07..", ["2026-07-01", "2026-07-15"]],
    ["2026-07-14T21:30:00Z", "2026-07..", ["2026-07-01", "2026-07-14"]], // 23:30 in Amsterdam: same day
    ["2026-12-31T23:30:00Z", "2026", ["2026-01-01", "2026-12-31"]], // a closed range does not depend on the clock
  ])("at %s, %s is %j", (now, s, want) => {
    setSystemTime(new Date(now));
    expect(dateRange(s)).toEqual(want as [string, string]);
  });
  test("count groups default to Amsterdam's year and month", async () => {
    setSystemTime(new Date("2026-12-31T23:30:00Z"));
    const months = await groupsOf("month", {});
    expect(months).toEqual([{ label: "2027-01", zoek: { datum: ["2027-01-01", "2027-01-01"] } }]);
    const years = await groupsOf("year", {});
    expect(years.map((g) => g.label)).toEqual(["2018", "2019", "2020", "2021", "2022", "2023", "2024", "2025", "2026", "2027"]);
  });
  test("a court abolished on 31 December is no longer current from Amsterdam's midnight", () => {
    const court: Instantie = { id: "x", naam: "Oud", afkorting: "OUD", type: "Rechtbank", begin: null, eind: "2026-12-31" };
    setSystemTime(new Date("2026-12-31T22:30:00Z")); // 23:30 in Amsterdam
    expect(actief(court)).toBe(true);
    setSystemTime(new Date("2026-12-31T23:30:00Z"));
    expect(actief(court)).toBe(false);
  });
  test("an open date filter ends today in Amsterdam", async () => {
    setSystemTime(new Date("2026-12-31T23:30:00Z"));
    const f = await filtersOf({ date: "2027-01-01.." });
    expect(f.zoek.datum).toEqual(["2027-01-01", "2027-01-01"]);
  });
});

describe("filter clauses without value lists (no requests)", () => {
  test.each<[string, FilterInput, Zoek, Record<string, unknown>]>([
    ["defaults: only with text, newest first", {}, { alleenDoc: true, sort: "DESC" }, { alleenMetTekst: true }],
    ["includeWithoutText, oldestFirst", { includeWithoutText: true, oldestFirst: true }, { alleenDoc: false, sort: "ASC" }, { alleenMetTekst: false }],
    ["type", { type: "uitspraak" }, { alleenDoc: true, sort: "DESC", type: "Uitspraak" }, { type: "Uitspraak", alleenMetTekst: true }],
    ["conclusie without HR: no parket switch", { type: "conclusie" }, { alleenDoc: true, sort: "DESC", type: "Conclusie" }, { type: "Conclusie", alleenMetTekst: true }],
    ["date", { date: "2024-02" }, { alleenDoc: true, sort: "DESC", datum: ["2024-02-01", "2024-02-29"] }, { uitspraakdatum: "2024-02-01 t/m 2024-02-29", alleenMetTekst: true }],
    ["modified, one day: since", { modified: "2026-12-01" }, { alleenDoc: true, sort: "DESC", gewijzigd: ["2026-12-01"] }, { gewijzigd: "2026-12-01 t/m nu", alleenMetTekst: true }],
    ["modified, one month: since its first day", { modified: "2026-11" }, { alleenDoc: true, sort: "DESC", gewijzigd: ["2026-11-01"] }, { gewijzigd: "2026-11-01 t/m nu", alleenMetTekst: true }],
    [
      "modified, a range",
      { modified: "2026-11..2026-12-10" },
      { alleenDoc: true, sort: "DESC", gewijzigd: ["2026-11-01", "2026-12-10"] },
      { gewijzigd: "2026-11-01 t/m 2026-12-10", alleenMetTekst: true },
    ],
    ["ljn: trimmed, upper case", { ljn: " aa1005 " }, { alleenDoc: true, sort: "DESC", ljn: "AA1005" }, { ljn: "AA1005", alleenMetTekst: true }],
    ["a court list of only separators is no court filter", { court: [" , "] }, { alleenDoc: true, sort: "DESC" }, { alleenMetTekst: true }],
  ])("%s", async (_name, input, zoek, uitleg) => {
    const f = await filtersOf(input);
    expect(f.zoek).toEqual(zoek);
    expect(f.uitleg).toEqual(uitleg);
    expect(Object.keys(f.uitleg)).toEqual(Object.keys(uitleg)); // key order is output order
    expect(world().calls).toHaveLength(0);
  });
});

describe("filter clauses with value lists", () => {
  test("every clause, in output order; conclusies at the Hoge Raad go to the Parket", async () => {
    const f = await filtersOf({ court: ["HR", "RBAMS, hr"], area: ["strafrecht", "belasting"], type: "conclusie", date: "2024", modified: "2026-12-01", ljn: "x" });
    expect(f.zoek.instanties).toEqual([PHR, "http://standaarden.overheid.nl/owms/terms/Rechtbank_Amsterdam"]);
    expect(f.zoek.rechtsgebieden).toEqual([`${RG}strafrecht`, `${RG}bestuursrecht_belastingrecht`]);
    expect(Object.keys(f.uitleg)).toEqual(["instanties", "rechtsgebieden", "type", "let", "uitspraakdatum", "gewijzigd", "ljn", "alleenMetTekst"]);
    expect(f.uitleg.instanties).toEqual(["Hoge Raad (HR)", "Rechtbank Amsterdam (RBAMS)", "Hoge Raad (HR)"]); // labels per input, as resolved
    expect(f.uitleg.rechtsgebieden).toEqual(["Strafrecht (incl. subgebieden)", "Bestuursrecht › Belastingrecht"]);
    expect(f.uitleg.let).toMatch(/Parket \(PHR\)/);
  });
  test("uitspraken at the Hoge Raad stay there", async () => {
    const f = await filtersOf({ court: ["HR"], type: "uitspraak" });
    expect(f.zoek.instanties).toEqual([HR]);
    expect(f.uitleg.let).toBeUndefined();
  });
  test("a group without current members is an input error", async () => {
    const kanton = "<Instantie><Identifier>http://x/KGAMS</Identifier><Naam>Kantongerecht Amsterdam</Naam><Type>Kantongerecht</Type><EndDate>2001-12-31</EndDate></Instantie>";
    const route: Route = () => text(`<Instanties>${kanton}</Instanties>`, 200, "application/xml");
    await expect(runTest(buildFilters({ court: ["kantongerechten"], date: "2024" }), { route })).rejects.toThrow(/no current court for "kantongerechten"/);
  });
});

describe("count groups", () => {
  test.each([
    ["2024-01-01", "2024-12-31", "2024-03-10", "2024-06-01", ["2024-03-10", "2024-06-01"]],
    ["2024-01-01", "2024-12-31", "2023-06-01", "2025-01-01", ["2024-01-01", "2024-12-31"]],
    ["2024-02-01", "2024-02-29", "2024-02-15", "2030-01-01", ["2024-02-15", "2024-02-29"]],
  ])("clip [%s, %s] to [%s, %s]", (lo, hi, a, b, want) => {
    expect(clip(lo, hi, a, b)).toEqual(want as [string, string]);
  });
  test.each<[GroupBy, Zoek, string[]]>([
    ["area", {}, ["Bestuursrecht", "Civiel recht", "Strafrecht", "Internationaal publiekrecht"]],
    [
      "area",
      { rechtsgebieden: [`${RG}strafrecht`] },
      ["Strafrecht › Europees strafrecht", "Strafrecht › Internationaal strafrecht", "Strafrecht › Materieel strafrecht", "Strafrecht › Penitentiair strafrecht", "Strafrecht › Strafprocesrecht"],
    ],
    ["area", { rechtsgebieden: [`${RG}bestuursrecht_belastingrecht`] }, ["Bestuursrecht › Belastingrecht"]], // a sub-area is its own group
    ["subarea", { rechtsgebieden: [`${RG}bestuursrecht_belastingrecht`] }, ["Bestuursrecht › Belastingrecht"]],
    [
      "area",
      { rechtsgebieden: [`${RG}bestuursrecht_belastingrecht`, `${RG}strafrecht`] },
      [
        "Bestuursrecht › Belastingrecht",
        "Strafrecht › Europees strafrecht",
        "Strafrecht › Internationaal strafrecht",
        "Strafrecht › Materieel strafrecht",
        "Strafrecht › Penitentiair strafrecht",
        "Strafrecht › Strafprocesrecht",
      ],
    ],
    [
      "subarea",
      { rechtsgebieden: [`${RG}strafrecht`] },
      ["Strafrecht › Europees strafrecht", "Strafrecht › Internationaal strafrecht", "Strafrecht › Materieel strafrecht", "Strafrecht › Penitentiair strafrecht", "Strafrecht › Strafprocesrecht"],
    ],
    ["court", { instanties: [HR, "http://unknown"] }, ["Hoge Raad"]],
  ])("%s %j", async (per, zoek, labels) => {
    const g = await groupsOf(per, zoek, "2026-12-17");
    expect(g.map((x) => x.label)).toEqual(labels);
  });
  test("every sub-area once; each group narrows the search to one id", async () => {
    const g = await groupsOf("subarea", { alleenDoc: true }, "2026-12-17");
    expect(g).toHaveLength(28);
    expect(g[0]?.zoek).toEqual({ alleenDoc: true, rechtsgebieden: [`${RG}bestuursrecht_ambtenarenrecht`] });
  });
  test("court groups without a court filter: the 20 current main courts", async () => {
    const g = await groupsOf("court", { datum: ["2020-01-01", "2020-12-31"] }, "2026-12-17");
    expect(g).toHaveLength(20);
    expect(g.map((x) => x.label)).toContain("Hoge Raad");
    expect(g.map((x) => x.label)).not.toContain("Rechtbank Utrecht [opgeheven 2012-12-31]"); // abolished in 2013
  });
});

describe("court ranking (ties in a partial name match)", () => {
  function court(type: string, eind: string | null = null): Instantie {
    return { id: type, naam: type, afkorting: null, type, begin: null, eind };
  }
  test.each([
    [court("TypeHr"), 1],
    [court("Rechtbank"), 6],
    [court("Kantongerecht"), 10],
    [court("Onbekend"), 50],
    [court("TypeHr", "2012-12-31"), 101], // historical after every current court
    [court("Rechtbank", "2030-01-01"), 6], // abolished only in the future: still current
  ])("%j → %d", (i, rank) => expect(courtRank(i, "2026-12-17")).toBe(rank));
});

describe("courts abolished in 2013", () => {
  const codes = (labels: unknown) => (labels as string[]).map((l) => /\(([A-Z]+)\)/.exec(l)?.[1] ?? l);
  async function courts(court: string, date?: string) {
    return codes((await filtersOf({ court: [court], ...(date ? { date } : {}) })).uitleg.instanties);
  }

  test("a place counts the court it had before 2013, when the period reaches back", async () => {
    expect(await courts("Utrecht", "2010")).toEqual(["RBUTR"]);
    expect(await courts("Utrecht", "2012..2014")).toEqual(["RBMNE", "RBUTR"]);
    expect(await courts("Utrecht")).toEqual(["RBMNE", "RBUTR"]);
    expect(await courts("Utrecht", "2014")).toEqual(["RBMNE"]);
    expect(await courts("Nijmegen", "2010")).toEqual(["RBARN"]);
    expect(await courts("Amsterdam", "2010")).toEqual(["RBAMS"]);
    expect(await courts("gerechtshof Den Haag", "2010")).toEqual(["GHSGR"]);
  });

  test("a court asked by code or full name stays that court", async () => {
    expect(await courts("RBMNE", "2010")).toEqual(["RBMNE"]); // the only court asked: kept, never all courts
    expect(await courts("Rechtbank Midden-Nederland", "2010")).toEqual(["RBMNE"]);
  });

  test("a group takes the abolished courts of its type along, each once", async () => {
    const hoven = await courts("gerechtshoven", "2010");
    expect(hoven).toEqual(expect.arrayContaining(["GHARN", "GHLEE", "GHSGR"]));
    const banks = await filtersOf({ court: ["rechtbanken", "Utrecht"], date: "2010" });
    expect(codes(banks.uitleg.instanties)).toContain("RBZUT");
    const ids = banks.zoek.instanties as string[];
    expect(new Set(ids).size).toBe(ids.length);
    expect(await courts("rechtbanken", "2020")).toHaveLength(11);
  });

  test("groupBy court lists them too when the period reaches back", async () => {
    const labels = async (datum: [string, string]) => (await groupsOf("court", { datum })).map((g) => g.label);
    expect(await labels(["2010-01-01", "2010-12-31"])).toContain("Rechtbank Utrecht [opgeheven 2012-12-31]");
    expect(await labels(["2020-01-01", "2020-12-31"])).not.toContain("Rechtbank Utrecht [opgeheven 2012-12-31]");
    const all = (await groupsOf("court", {})).map((g) => g.label);
    expect(all).toContain("Gerechtshof Leeuwarden [opgeheven 2012-12-31]");
    expect(all.length).toBeLessThanOrEqual(60);
  });

  test("the first months of 2013: Oost-Nederland for the places it served, and Zwolle-Lelystad's older court", async () => {
    for (const place of ["Zwolle", "Almelo", "Enschede", "Arnhem", "Nijmegen", "Zutphen"]) expect(await courts(place, "2013-01-01..2013-03-31")).toContain("RBONE");
    expect(await courts("Zwolle", "2014")).toEqual(["RBOVE"]);
    expect(await courts("Lelystad", "2000..2003")).toContain("RBZWO");
  });

  test("a period group asks only the courts that existed in it", async () => {
    const banks = (await filtersOf({ court: ["rechtbanken"], date: "2010..2015" })).zoek;
    const years = await groupsOf("year", banks);
    const ids = (label: string) => (years.find((g) => g.label === label)?.zoek.instanties ?? []).map((u) => u.split("/").at(-1));
    expect(ids("2010")).toContain("Rechtbank_Utrecht");
    expect(ids("2010")).not.toContain("Rechtbank_Midden-Nederland");
    expect(ids("2015")).toContain("Rechtbank_Midden-Nederland");
    expect(ids("2015")).not.toContain("Rechtbank_Utrecht");
    expect(ids("2015")).toHaveLength(11);
  });

  test("a period without any of the courts asked keeps them: never a search over all courts", async () => {
    const utrecht = (await filtersOf({ court: ["RBUTR"], date: "2014..2015" })).zoek;
    for (const g of await groupsOf("year", utrecht)) expect(g.zoek.instanties).toEqual(utrecht.instanties);
  });

  test("groupBy court marks the abolished courts", async () => {
    const labels = (await groupsOf("court", { datum: ["2010-01-01", "2010-12-31"] })).map((g) => g.label);
    expect(labels).toContain("Rechtbank Utrecht [opgeheven 2012-12-31]");
    expect(labels).toContain("Hoge Raad");
  });

  test.each([
    ["rechtbanken", "2005..2012"],
    ["gerechtshoven", "2005"],
  ])("%s in %s asks no court that began in 2013", async (court, date) => {
    const got = await courts(court, date);
    for (const later of ["RBMNE", "RBGEL", "RBOVE", "RBONE", "GHARL"]) expect(got).not.toContain(later);
  });

  test("groupBy court without a court filter leaves out courts that began later", async () => {
    const labels = (await groupsOf("court", { datum: ["2005-01-01", "2005-12-31"] })).map((g) => g.label);
    expect(labels).not.toContain("Rechtbank Midden-Nederland");
    expect(labels).not.toContain("Gerechtshof Arnhem-Leeuwarden");
    expect(labels).toContain("Rechtbank Utrecht [opgeheven 2012-12-31]");
    expect(labels).toContain("Hoge Raad");
  });

  test.each([
    ["hof Arnhem", "2005", ["GHARN"]],
    ["hof Leeuwarden", "2005", ["GHLEE"]],
    ["hof Arnhem", "2015", ["GHARL"]],
    ["hof Leeuwarden", "2012..2013", ["GHARL", "GHLEE"]],
    ["hof Den Haag", "2010", ["GHSGR"]],
  ])("%s in %s", async (court, date, want) => {
    expect(await courts(court, date)).toEqual(want);
  });

  test.each([
    [["RBUTR", "RBMNE"], "2020", '"RBUTR" bestond niet in deze periode en is niet meegeteld'],
    [["RBMNE", "Hoge Raad"], "2005", '"RBMNE" bestond niet in deze periode en is niet meegeteld'],
    [["Rechtbank Arnhem"], "2020", '"Rechtbank Arnhem" bestond niet in deze periode:'],
  ])("%p in %s: a court that did not exist then is named, never dropped silently", async (court, date, note) => {
    expect(String((await filtersOf({ court, date })).uitleg.let)).toContain(note);
  });

  test.each(["Utrecht", "rechtbanken", "Rechtbank Den Haag"])("no such note when %s covers the period by another court", async (court) => {
    expect((await filtersOf({ court: [court], date: "2010" })).uitleg.let).toBeUndefined();
  });

  test("Oost-Nederland coming in through a place is noted: it counts the whole region", async () => {
    const note = async (court: string, date: string) => String((await filtersOf({ court: [court], date })).uitleg.let ?? "");
    expect(await note("Arnhem", "2013-02")).toContain("Oost-Nederland");
    expect(await note("Arnhem", "2014")).toBe("");
    expect(await note("rechtbanken", "2013-02")).toBe("");
  });
});
