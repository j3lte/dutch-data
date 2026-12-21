import { describe, expect, test } from "bun:test";
import { aggregate, codeAt, joinFases, matchName, reduceBody, repaired, sortRows, totals, type BudgetRow } from "../../../src/sources/rijksfin/budget-data.ts";
import { chaptersOf, isChapterCode, relatedChapters, resolveChapterName } from "../../../src/sources/rijksfin/chapters.ts";
import { fixture } from "./helpers.ts";

function row(over: Partial<BudgetRow>): BudgetRow {
  return { hoofdstukNr: "X", hoofdstuk: "Defensie", artikelNr: "1", artikel: "Inzet", onderdeelNr: "", onderdeel: "", instrumentNr: "", instrument: "", regelingNr: "", regeling: "", vuo: "U", bedrag: 0, ...over };
}

describe("reduceBody", () => {
  const raw = fixture<unknown[]>("bt-2024-owb-b.json");

  test("keeps the rows of the requested jaar and fase, with the structure of a chapter", () => {
    const rows = reduceBody(raw, 2024, "OWB", "regeling") ?? [];
    expect(rows).toHaveLength(8);
    expect(rows[0]).toMatchObject({ hoofdstukNr: "B", artikelNr: "1", onderdeelNr: "1", instrumentNr: "14", regelingNr: "484079", vuo: "U", bedrag: 38_393_830 });
  });

  test("the API answers both phases for an unknown phase: other fases and years are filtered out", () => {
    expect(reduceBody(raw, 2024, "JV", "regeling")).toBeNull();
    expect(reduceBody(raw, 2023, "OWB", "regeling")).toBeNull();
    expect(reduceBody([], 2024, "OWB", "regeling")).toBeNull();
    expect(reduceBody({ not: "an array" }, 2024, "OWB", "regeling")).toBeNull();
  });

  test("a year summary is summed per hoofdstuk, artikel and vuo and drops the deeper columns", () => {
    const rows = reduceBody(raw, 2024, "OWB", "artikel") ?? [];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ hoofdstukNr: "B", artikelNr: "1", vuo: "U", regelingNr: "", bedrag: (reduceBody(raw, 2024, "OWB", "regeling") ?? []).reduce((a, r) => a + r.bedrag, 0) });
  });
});

describe("aggregate, join and sort", () => {
  const rows = [
    row({ artikelNr: "1", artikel: "Inzet", onderdeelNr: "1", onderdeel: "Landmacht", bedrag: 100 }),
    row({ artikelNr: "1", artikel: "Inzet", onderdeelNr: "2", onderdeel: "Marine", bedrag: 50 }),
    row({ artikelNr: "2", artikel: "Materieel", onderdeelNr: "1", onderdeel: "Vliegtuigen", bedrag: -20 }),
    row({ artikelNr: "2", artikel: "Materieel", onderdeelNr: "1", onderdeel: "Vliegtuigen", vuo: "O", bedrag: 7 }),
  ];

  test("sums per level and vuo, with the citable code path", () => {
    const art = aggregate(rows, { vuo: "U", level: "artikel" });
    expect(art).toEqual([
      { key: "X.1", code: "X.1", naam: "Inzet", bedrag: 150 },
      { key: "X.2", code: "X.2", naam: "Materieel", bedrag: -20 },
    ]);
    expect(aggregate(rows, { vuo: "O", level: "artikelonderdeel" })).toEqual([{ key: "X.2.1", code: "X.2.1", naam: "Vliegtuigen", bedrag: 7 }]);
    expect(aggregate(rows, { vuo: "U", level: "artikelonderdeel", artikel: "1" }).map((g) => g.code)).toEqual(["X.1.1", "X.1.2"]);
    expect(aggregate(rows, { vuo: "V", level: "artikel" })).toEqual([]);
  });

  test("codeAt skips empty parts (old years have no regeling number)", () => {
    expect(codeAt(row({ onderdeelNr: "3", instrumentNr: "14", regelingNr: "" }), "regeling")).toBe("X.1.3.14");
  });

  test("zoek is case and diacritics insensitive", () => {
    const g = aggregate(rows, { vuo: "U", level: "artikelonderdeel" });
    expect(matchName(g, "VLIEG").map((x) => x.naam)).toEqual(["Vliegtuigen"]);
    expect(matchName(g, undefined)).toHaveLength(3);
    expect(matchName(g, "zzz")).toEqual([]);
  });

  test("OWB/JV join: verschil is JV - OWB, a phase without the code is null", () => {
    const owb = [{ key: "X.1", code: "X.1", naam: "Inzet", bedrag: 100 }, { key: "X.2", code: "X.2", naam: "Materieel", bedrag: 10 }];
    const jv = [{ key: "X.1", code: "X.1", naam: "Inzet", bedrag: 130 }, { key: "X.3", code: "X.3", naam: "Nieuw", bedrag: -5 }];
    expect(joinFases(owb, jv)).toEqual([
      { code: "X.1", naam: "Inzet", OWB: 100, JV: 130, verschil: 30 },
      { code: "X.2", naam: "Materieel", OWB: 10, JV: null, verschil: null },
      { code: "X.3", naam: "Nieuw", OWB: null, JV: -5, verschil: null },
    ]);
    expect(joinFases(owb, null).every((r) => r.JV === null)).toBe(true);
  });

  test("a regeling joins on its name: the number differs per phase, the same name under another instrument stays apart", () => {
    const at = (instrumentNr: string, regelingNr: string, regeling: string, bedrag: number) => row({ onderdeelNr: "1", instrumentNr, regelingNr, regeling, bedrag });
    const f = { vuo: "U", level: "regeling" } as const;
    const owb = aggregate([at("14", "596188", "Steun Oekraïne", 100), at("20", "596189", "Steun Oekraïne", 7)], f);
    const jv = aggregate([at("14", "686238", "Steun Oekraine", 90), at("14", "686300", "Nieuw", 5)], f);
    expect(joinFases(owb, jv)).toEqual([
      { code: "X.1.1.14.596188", naam: "Steun Oekraïne", OWB: 100, JV: 90, verschil: -10 },
      { code: "X.1.1.20.596189", naam: "Steun Oekraïne", OWB: 7, JV: null, verschil: null },
      { code: "X.1.1.14.686300", naam: "Nieuw", OWB: null, JV: 5, verschil: null },
    ]);
  });

  test("double-encoded names are repaired, other text is left alone", () => {
    expect(repaired("Internationale financi\u00c3\u00able betrekkingen")).toBe("Internationale financiële betrekkingen");
    for (const s of ["Financiële markten", "Bijdrage € 5", "Ã", "plain"]) expect(repaired(s)).toBe(s);
  });

  test("sorted on the signed amount (JV, else OWB) descending, ties by code as numbers", () => {
    const joined = joinFases([{ key: "X.10", code: "X.10", naam: "a", bedrag: 5 }, { key: "X.2", code: "X.2", naam: "b", bedrag: 5 }, { key: "X.3", code: "X.3", naam: "c", bedrag: -9 }, { key: "X.4", code: "X.4", naam: "d", bedrag: 1 }], [{ key: "X.4", code: "X.4", naam: "d", bedrag: 50 }]);
    expect(sortRows(joined).map((r) => r.code)).toEqual(["X.4", "X.2", "X.10", "X.3"]);
  });

  test("totals per phase; null when a phase has no amount", () => {
    expect(totals(joinFases([{ key: "a", code: "a", naam: "a", bedrag: 1 }, { key: "b", code: "b", naam: "b", bedrag: 2 }], [{ key: "a", code: "a", naam: "a", bedrag: 5 }]))).toEqual({ OWB: 3, JV: 5, verschil: 2 });
    expect(totals(joinFases([{ key: "a", code: "a", naam: "a", bedrag: 1 }], null))).toEqual({ OWB: 1, JV: null, verschil: null });
  });
});

describe("hoofdstukken", () => {
  const rows = fixture<unknown[]>("bt-2024-owb-year.json");
  const chapters = chaptersOf(reduceBody(rows, 2024, "OWB", "artikel") ?? []);

  test("codes: roman numerals with an optional letter, or one letter", () => {
    for (const c of ["VII", "vii", "IXB", "IIA", "A", "k", "X"]) expect([c, isChapterCode(c)]).toEqual([c, true]);
    for (const c of ["Defensie", "Gemeentefonds", "VIIA1", "", "AB"]) expect([c, isChapterCode(c)]).toEqual([c, false]);
  });

  test("the distinct hoofdstukken of the summary, 24 in 2024", () => {
    expect(chapters).toHaveLength(24);
    expect(chapters.find((c) => c.code === "X")).toEqual({ code: "X", naam: "Defensie" });
  });

  test("related hoofdstukken share the numeral: IX and IXB, not VIII or X", () => {
    const list = ["IX", "IXA", "X", "VIII", "A"].map((code) => ({ code, naam: code }));
    expect(relatedChapters("IXB", list).map((c) => c.code)).toEqual(["IX", "IXA"]);
    expect(relatedChapters("IX", list).map((c) => c.code)).toEqual(["IX", "IXA"]);
    expect(relatedChapters("Q", list)).toEqual([]);
  });

  test("a name resolves to its code: exact, or one name that contains it", () => {
    expect(resolveChapterName("defensie", chapters).code).toBe("X");
    expect(resolveChapterName("Binnenlandse Zaken", chapters).code).toBe("VII");
    expect(resolveChapterName("gemeentefonds", chapters).code).toBe("B");
  });

  test("several matches list code: naam; none lists the hoofdstukken", () => {
    expect(() => resolveChapterName("fonds", chapters)).toThrow(/matches \d+ hoofdstukken/);
    const hint = (q: string): string => {
      try {
        resolveChapterName(q, chapters);
      } catch (e) {
        return JSON.stringify(e);
      }
      return "";
    };
    expect(hint("fonds")).toContain("B: Gemeentefonds");
    expect(hint("zzzz")).toContain("X: Defensie");
  });
});
