// Offline tests: input resolution (courts, areas, dates, ECLIs), query building, regex guard, output shaping.
import { describe, expect, test } from "bun:test";
import { ToolInputError } from "../../../src/core/errors.ts";
import { uniformRows } from "../../../src/lib/output.ts";
import { dateRange, isoDate } from "../../../src/sources/rechtspraak/dates.ts";
import { normEcli, snippets } from "../../../src/sources/rechtspraak/document.ts";
import type { Filters } from "../../../src/sources/rechtspraak/filters.ts";
import { groups } from "../../../src/sources/rechtspraak/groups.ts";
import { bareName, isJudgeId } from "../../../src/sources/rechtspraak/judges.ts";
import { indexInstanties, matchInstantie, matchRechtsgebied, parseInstanties, parseRechtsgebieden } from "../../../src/sources/rechtspraak/lists.ts";
import { searchUrl } from "../../../src/sources/rechtspraak/search.ts";
import { phraseRegex, splitValues } from "../../../src/sources/rechtspraak/text.ts";
import { runTest } from "../../support/effect.ts";
import { fixture } from "./fixtures.ts";

function inputError(fn: () => unknown): ToolInputError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ToolInputError);
    return err as ToolInputError;
  }
  throw new Error("expected a ToolInputError");
}

describe("courts", () => {
  const idx = indexInstanties(parseInstanties(fixture("instanties-small.xml")), "2026-12-17");
  function codes(q: string): (string | null)[] {
    return matchInstantie(idx, q).map((i) => i.afkorting);
  }
  test.each([
    ["hr", ["HR"]],
    ["ECLI:NL:RBAMS:2024:1", ["RBAMS"]],
    ["Hoge Raad der Nederlanden", ["HR"]],
    ["Rechtbank Utrecht", ["RBUTR"]], // exact name, even if abolished
    ["Utrecht", ["RBMNE"]], // place → current court
    ["gerechtshof amsterdam", ["GHAMS"]],
    ["gerechtshoven", ["GHAMS", "GHDHA"]], // group: current courts of a type
    ["Den Haag hof", ["GHDHA"]], // all words in the name
    ["http://standaarden.overheid.nl/owms/terms/Rechtbank_Amsterdam", ["RBAMS"]], // URI
  ])("%s", (q, want) => expect(codes(q)).toEqual(want));
  test("unknown and ambiguous names are ToolInputErrors with a hint", () => {
    const unknown = inputError(() => matchInstantie(idx, "Amsterdam x"));
    expect(unknown.message).toMatch(/unknown court/);
    expect(unknown.hint).toMatch(/rechtspraak_values/);
    expect(inputError(() => matchInstantie(idx, "")).message).toMatch(/empty/);
  });
  test("ambiguity lists candidates", () => {
    const full = indexInstanties(parseInstanties(fixture("instanties.xml")), "2026-12-17");
    // two current courts of the same type sharing the words: ambiguous, candidates in the hint
    const err = inputError(() => matchInstantie(full, "rechtbank noord"));
    expect(err.message).toMatch(/ambiguous court/);
    expect(err.hint).toContain("(RBNHO)");
    expect(err.hint).toContain("(RBNNE)");
    expect(matchInstantie(full, "Rechtbank Gelderland").map((i) => i.afkorting)).toEqual(["RBGEL"]);
    expect(matchInstantie(full, "tucht").length).toBeGreaterThan(5);
    expect(matchInstantie(full, "buitenland").map((i) => i.afkorting)).toEqual(["XX"]);
  });
  // Object.prototype names are not groups, aliases or places: an empty "group" gave "no current court" before
  test.each(["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"])("group table: %s is an unknown court", (q) => {
    expect(inputError(() => matchInstantie(idx, q)).message).toMatch(/unknown court/);
  });
  test.each(["constructor", "__proto__"])("alias and place tables: %s falls through to the court code", (q) => {
    const own = indexInstanties([{ id: `x:${q}`, naam: "Testgerecht", afkorting: q.toUpperCase(), type: "Rechtbank", begin: null, eind: null }], "2026-12-17");
    expect(matchInstantie(own, q).map((i) => i.id)).toEqual([`x:${q}`]);
  });
});

describe("legal areas", () => {
  const rg = parseRechtsgebieden(fixture("rechtsgebieden-small.xml"));
  test("name, partial, id suffix", () => {
    expect(matchRechtsgebied(rg, "strafrecht").id).toEndWith("#strafrecht");
    expect(matchRechtsgebied(rg, "belasting").id).toEndWith("bestuursrecht_belastingrecht");
    expect(matchRechtsgebied(rg, "familierecht").naam).toBe("Personen- en familierecht");
    expect(matchRechtsgebied(rg, "civielrecht").naam).toBe("Civiel recht");
    expect(matchRechtsgebied(rg, "civielRecht_mededingingsrecht").ouder).toBe("Civiel recht");
  });
  test("ambiguous and unknown", () => {
    expect(inputError(() => matchRechtsgebied(rg, "mededingingsrecht")).hint).toMatch(/bestuursrecht_mededingingsrecht/);
    expect(inputError(() => matchRechtsgebied(rg, "huurrecht")).hint).toMatch(/summaryRegex/);
  });
});

describe("dates", () => {
  test.each([
    ["2024", ["2024-01-01", "2024-12-31"]],
    ["2024-02", ["2024-02-01", "2024-02-29"]],
    ["2023-02", ["2023-02-01", "2023-02-28"]],
    ["2023-02..2024", ["2023-02-01", "2024-12-31"]],
    ["2024-05-01..", ["2024-05-01", "2026-12-15"]],
    ["..2000", ["1900-01-01", "2000-12-31"]],
    [" 2024-03-15 ", ["2024-03-15", "2024-03-15"]],
  ])("%s", (s, want) => expect(dateRange(s, "2026-12-15")).toEqual(want as [string, string]));
  test.each(["gisteren", "2024-13", "2024-02-30", "2024-1-1", "2024..2025..2026"])("bad: %s", (s) => {
    expect(inputError(() => dateRange(s)).message).toMatch(/bad date/);
  });
  test("reversed", () => expect(inputError(() => dateRange("2025..2024")).message).toMatch(/reversed/));
  test("isoDate", () => {
    expect(isoDate("30-10-2026")).toBe("2026-10-30");
    expect(isoDate("2026-10-30")).toBe("2026-10-30");
  });
});

describe("query building", () => {
  test("searchUrl repeats params (OR) and encodes URIs", () => {
    const u = searchUrl(
      {
        instanties: ["http://x/A", "http://x/B"],
        rechtsgebieden: ["http://psi.rechtspraak.nl/rechtsgebied#strafrecht"],
        type: "Uitspraak",
        datum: ["2024-01-01", "2024-12-31"],
        alleenDoc: true,
        sort: "DESC",
      },
      0,
    );
    expect(u).toBe(
      "https://data.rechtspraak.nl/uitspraken/zoeken?creator=http%3A%2F%2Fx%2FA&creator=http%3A%2F%2Fx%2FB&subject=http%3A%2F%2Fpsi.rechtspraak.nl%2Frechtsgebied%23strafrecht&type=Uitspraak&date=2024-01-01&date=2024-12-31&return=DOC&sort=DESC&max=0",
    );
    expect(searchUrl({}, 5000, 1000)).toEndWith("max=1000&from=1000");
    expect(searchUrl({ gewijzigd: ["2026-12-01"], ljn: "AA1005" }, 10)).toBe("https://data.rechtspraak.nl/uitspraken/zoeken?modified=2026-12-01&replaces=AA1005&max=10");
  });
  test.each([
    [" ecli:nl:hr:2024:1000 ", "ECLI:NL:HR:2024:1000"],
    ["ECLI:NL:CRVB:2020:1.2", "ECLI:NL:CRVB:2020:1.2"],
    ["https://uitspraken.rechtspraak.nl/details?id=ECLI:NL:RBARN:1998:AA1005", "ECLI:NL:RBARN:1998:AA1005"],
    ["https://uitspraken.rechtspraak.nl/inziendocument?id=ECLI:NL:HR:2019:2007&showbutton=true", "ECLI:NL:HR:2019:2007"],
    ["https://uitspraken.rechtspraak.nl/details?id=ECLI%3ANL%3AHR%3A2019%3A2007#uitspraak", "ECLI:NL:HR:2019:2007"],
    ["https://example.nl/x?valid=1&id=ECLI:NL:HR:2019:2007", "ECLI:NL:HR:2019:2007"],
    ["http://deeplink.rechtspraak.nl/uitspraak?id=ECLI:NL:HR:2019:2007", "ECLI:NL:HR:2019:2007"],
    // hash routes of the uitspraken app: the query is inside the fragment
    ["https://uitspraken.rechtspraak.nl/#!/details?id=ECLI:NL:HR:2019:2006", "ECLI:NL:HR:2019:2006"],
    ["https://uitspraken.rechtspraak.nl/#/details?id=ECLI:NL:HR:2019:2006", "ECLI:NL:HR:2019:2006"],
    ["https://uitspraken.rechtspraak.nl/#!/details?id=ecli%3Anl%3Ahr%3A2019%3A2006&showbutton=true", "ECLI:NL:HR:2019:2006"],
    // another parameter name: the first ECLI-shaped token
    ["https://linkeddata.overheid.nl/front/portal/document-viewer?ext-id=ECLI:NL:HR:2019:2006", "ECLI:NL:HR:2019:2006"],
    ["https://example.nl/zoek?q=x&ecli=ECLI%3ANL%3ACRVB%3A2020%3A1.2", "ECLI:NL:CRVB:2020:1.2"],
  ])("normEcli(%p) → %p", (input, want) => {
    expect(normEcli(input)).toBe(want);
  });
  test.each(["NL:HR:2024:1", "https://uitspraken.rechtspraak.nl/#!/details?id=NL:HR:2019:2006", "https://example.nl/?id=geen-ecli", "ECLI:NL:HR:2024:1000 en meer"])(
    "normEcli(%p) is an input error",
    (input) => {
      expect(inputError(() => normEcli(input)).hint).toMatch(/ECLI:NL:HR:2024:1000/);
    },
  );
  test("splitValues", () => {
    expect(splitValues(["RBAMS, RBROT", "HR;PHR", ""])).toEqual(["RBAMS", "RBROT", "HR", "PHR"]);
    expect(splitValues(undefined)).toEqual([]);
  });
  test("judge ids and names", () => {
    expect(isJudgeId("08b86c0c-55de-494f-8c99-082a1cd42d7b")).toBe(true);
    expect(isJudgeId("V. van den Brink")).toBe(false);
    expect(bareName("dhr. mr.dr. A. van den Brink")).toBe("a. van den brink");
    expect(bareName("mr. V. van den Brink")).toBe(bareName("V. van den Brink"));
    expect(bareName("mw. Bakker")).toBe("bakker");
  });
});

describe("count groups", () => {
  const f: Filters = { zoek: { alleenDoc: true, datum: ["2024-11-15", "2025-02-10"] }, uitleg: {} };
  test("month groups clip to the date range", async () => {
    const g = await runTest(groups("month", f));
    expect(g.map((x) => x.label)).toEqual(["2024-11", "2024-12", "2025-01", "2025-02"]);
    expect(g[0]?.zoek.datum).toEqual(["2024-11-15", "2024-11-30"]);
    expect(g[3]?.zoek.datum).toEqual(["2025-02-01", "2025-02-10"]);
  });
  test("year groups: default last 10 years", async () => {
    const g = await runTest(groups("year", { zoek: {}, uitleg: {} }, "2026-12-17"));
    expect(g.map((x) => x.label)).toEqual(["2017", "2018", "2019", "2020", "2021", "2022", "2023", "2024", "2025", "2026"]);
    expect(g[9]?.zoek.datum).toEqual(["2026-01-01", "2026-12-17"]);
  });
  test("type groups", async () => {
    expect((await runTest(groups("type", f))).map((x) => x.zoek.type)).toEqual(["Uitspraak", "Conclusie"]);
  });
  test("a very long month range stops building past the cap", async () => {
    const g = await runTest(groups("month", { zoek: { datum: ["1900-01-01", "2026-12-31"] }, uitleg: {} }));
    expect(g.length).toBe(61);
  });
});

describe("caller phrases (no regex)", () => {
  test("words or phrases separated by |, case-insensitive, any whitespace run", () => {
    const re = phraseRegex(" ontruiming | huur achterstand ", "summaryRegex");
    expect(re.test("ONTRUIMING")).toBe(true);
    expect(re.test("Huur\n  achterstand")).toBe(true);
    expect(re.test("huur")).toBe(false);
  });
  test("regex syntax is plain text", () => {
    expect(phraseRegex("a.c", "match").test("abc")).toBe(false);
    expect(phraseRegex("a.c", "match").test("a.c")).toBe(true);
    expect(phraseRegex("art. 6:162 (BW)", "match").test("op grond van art. 6:162 (BW) is")).toBe(true);
    expect(phraseRegex("[x]|^y$|\\d", "match").test("een [x] hier")).toBe(true);
  });
  test.each(["(.|.)*Q", "((a+))+$", "(a+)+$", "(\\w*x)*", "(.*a){3}"])("evil pattern %s is literal and fast", (p) => {
    const re = phraseRegex(p, "summaryRegex");
    const t = performance.now();
    expect(re.test(`de rechtbank wijst de vordering af ${"a".repeat(20_000)}!`)).toBe(false);
    expect(performance.now() - t).toBeLessThan(100);
    expect(re.test(`tekst ${p} tekst`)).toBe(true);
  });
  test.each(["x".repeat(201), "", " | | "])("refused: %j", (p) => {
    expect(() => phraseRegex(p, "summaryRegex")).toThrow(ToolInputError);
  });
});

describe("output shaping", () => {
  test("uniformRows fills missing keys with null", () => {
    const rows: Record<string, unknown>[] = [{ a: 1 }, { a: 2, b: "x" }, { c: undefined }];
    expect(uniformRows(rows)).toEqual([
      { a: 1, b: null, c: null },
      { a: 2, b: "x", c: null },
      { c: null, a: null, b: null },
    ]);
  });
  test("snippets: matching paragraphs with context, gaps marked", () => {
    const t = ["p0", "p1 hit", "p2", "p3", "p4", "p5 hit", "p6 hit", "p7"].join("\n");
    expect(snippets(t, /hit/)).toEqual(["p0", "p1 hit", "p2", "…", "p4", "p5 hit", "p6 hit", "p7"]);
    expect(snippets(t, /nothing/)).toEqual([]);
  });
});
