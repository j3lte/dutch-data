// Offline tests: output shaping helpers of the tool handlers (search paging/cut, ECLI lists, value filters, chain, bounds).
import { describe, expect, test } from "bun:test";
import { ToolInputError } from "../../../src/core/errors.ts";
import { fittingRows, jsonSize, MAX_OUTPUT_BYTES } from "../../../src/lib/output.ts";
import { chainRow, nextLevel } from "../../../src/sources/rechtspraak/chain.ts";
import type { Doc, Relatie } from "../../../src/sources/rechtspraak/document.ts";
import { fitSearchRows, rowFilter } from "../../../src/sources/rechtspraak/handlers.ts";
import { boundRulings, eclis } from "../../../src/sources/rechtspraak/ruling-view.ts";
import type { Hit, ScanResult } from "../../../src/sources/rechtspraak/search.ts";

function hits(n: number, size = 10): Hit[] {
  return Array.from({ length: n }, (_, i) => ({
    ecli: `ECLI:NL:HR:2024:${i}`,
    instantie: "Hoge Raad",
    datum: "2024-01-01",
    zaaknummer: String(i),
    samenvatting: "x".repeat(size),
    gewijzigd: "2024-01-02",
    url: null,
  }));
}

describe("fitSearchRows", () => {
  const few = hits(3);
  test.each<[string, ScanResult, { filtered: boolean; limit: number }, number | undefined, RegExp | undefined]>([
    ["all fit, more results: continue at the scan's offset", { totaal: 100, gescand: 3, volgende: 3, hits: few }, { filtered: false, limit: 3 }, 3, undefined],
    ["all fit, last page", { totaal: 3, gescand: 3, hits: few }, { filtered: false, limit: 20 }, undefined, undefined],
    [
      "text filter found fewer than limit: says the scan is client-side",
      { totaal: 5000, gescand: 3000, volgende: 3000, hits: few, posities: [1, 2, 3] },
      { filtered: true, limit: 20 },
      3000,
      /^Tekstfilter is client-side: 3000 van 5000 gescand\. .* offset 3000\.$/,
    ],
    ["text filter found limit: no note", { totaal: 5000, gescand: 40, volgende: 40, hits: few, posities: [1, 20, 39] }, { filtered: true, limit: 3 }, 40, undefined],
    ["text filter, scan complete: no note", { totaal: 50, gescand: 50, hits: few, posities: [1, 20, 39] }, { filtered: true, limit: 20 }, undefined, undefined],
  ])("%s", (_name, r, o, volgende, note) => {
    const shown = fitSearchRows(r.hits, r, { offset: 0, ...o });
    expect(shown.rows).toBe(r.hits);
    expect(shown.volgende).toBe(volgende);
    if (note) expect(shown.let).toMatch(note);
    else expect(shown.let).toBeUndefined();
  });
  // ~300 KB of rows: over the output cap
  const big = hits(300, 1000);
  const fit = fittingRows(big, MAX_OUTPUT_BYTES);
  test("cut by the output cap: continue right after the last row shown (offset + rows)", () => {
    expect(fit).toBeGreaterThan(0);
    expect(fit).toBeLessThan(big.length);
    const shown = fitSearchRows(big, { totaal: 1000, gescand: 300, volgende: 400, hits: big }, { offset: 100, limit: 300, filtered: false });
    expect(shown.rows).toHaveLength(fit);
    expect(shown.volgende).toBe(100 + fit);
    expect(shown.let).toBe(`Uitvoer ingekort tot ${fit} van 300 uitspraken (~250 KB): ga verder met offset ${100 + fit}, of verklein limit.`);
  });
  test("cut with a text filter: continue after the last shown hit's position, the cut note replaces the scan note", () => {
    const posities = big.map((_, i) => 7 + 3 * i); // scattered matches
    const shown = fitSearchRows(big, { totaal: 9000, gescand: 1000, volgende: 1000, hits: big, posities }, { offset: 7, limit: 500, filtered: true });
    expect(shown.volgende).toBe((posities[fit - 1] as number) + 1);
    expect(shown.let).toMatch(/^Uitvoer ingekort/);
  });
});

describe("eclis", () => {
  test.each([
    [["ECLI:NL:HR:2024:1000"], ["ECLI:NL:HR:2024:1000"]],
    [["ecli:nl:hr:2024:1000, ECLI:NL:HR:2024:1000  ECLI:NL:PHR:2024:482"], ["ECLI:NL:HR:2024:1000", "ECLI:NL:PHR:2024:482"]],
    [["ECLI:NL:RBAMS:2026:7", " ", "ECLI:NL:HR:2024:1000,"], ["ECLI:NL:RBAMS:2026:7", "ECLI:NL:HR:2024:1000"]],
    [["https://uitspraken.rechtspraak.nl/details?id=ECLI:NL:HR:2019:2007"], ["ECLI:NL:HR:2019:2007"]],
  ])("%j", (values, want) => expect(eclis(values)).toEqual(want));
  test("one bad value fails the list", () => {
    expect(() => eclis(["ECLI:NL:HR:2024:1", "NL:HR:2024:2"])).toThrow(ToolInputError);
  });
});

describe("rowFilter", () => {
  const row = { id: "http://x/RBAMS", naam: "Rechtbank Amsterdam", afkorting: "RBAMS", eind: null };
  test.each([
    [undefined, true],
    ["", true],
    ["amsterdam", true],
    ["RECHTBANK AMS", true],
    ["rbams", true], // any field
    ["null", false], // absent values are not text
    ["den haag", false],
  ])("%j → %p", (filter, want) => expect(rowFilter(filter)(row)).toBe(want));
  test("accent- and quote-insensitive", () => {
    expect(rowFilter("’s-hertogenbosch")({ naam: "Rechtbank 's-Hertogenbosch" })).toBe(true);
    expect(rowFilter("reunie")({ naam: "Réunie" })).toBe(true);
  });
});

describe("appeal chain steps", () => {
  function rel(ecli: string): Relatie {
    return { ecli, soort: "hogerBeroep", aanleg: "eerdereAanleg", gevolg: null, label: `HB: ${ecli}` };
  }
  function doc(ecli: string, relaties: Relatie[], extra: Partial<Doc> = {}): Doc {
    return { ecli, zaaknummers: [], procedures: [], rechtsgebieden: [], relaties, vindplaatsen: [], ...extra };
  }
  test("chainRow: metadata to follow and cite, or fout", () => {
    const d = doc("ECLI:NL:HR:2024:1", [rel("ECLI:NL:GHAMS:2022:1")], { type: "Uitspraak", datum: "2024-01-01", samenvatting: "s".repeat(400), tekst: "lang" });
    expect(chainRow("ECLI:NL:HR:2024:1", d)).toEqual({
      ecli: "ECLI:NL:HR:2024:1",
      type: "Uitspraak",
      instantie: undefined,
      datum: "2024-01-01",
      zaaknummers: [],
      relaties: [{ ecli: "ECLI:NL:GHAMS:2022:1", soort: "hogerBeroep", aanleg: "eerdereAanleg", gevolg: null }],
      samenvatting: "s".repeat(300),
    });
    expect(chainRow("ECLI:NL:HR:2024:2", undefined)).toEqual({ ecli: "ECLI:NL:HR:2024:2", fout: "niet gepubliceerd / niet gevonden" });
  });
  test("nextLevel: unseen related ECLIs, normalised, in order, each once; unusable ones skipped", () => {
    const docs = [
      doc("ECLI:NL:HR:2024:1", [rel("ECLI:NL:GHAMS:2022:1"), rel("ecli:nl:phr:2024:9"), rel("geen ecli")]),
      undefined, // not published
      doc("ECLI:NL:PHR:2024:9", [rel("ECLI:NL:HR:2024:1"), rel("ECLI:NL:GHAMS:2022:1"), rel("ECLI:NL:RBAMS:2020:5")]),
    ];
    const seen = new Map([
      ["ECLI:NL:HR:2024:1", {}],
      ["ECLI:NL:PHR:2024:9", {}],
    ]);
    expect(nextLevel(docs, seen)).toEqual(["ECLI:NL:GHAMS:2022:1", "ECLI:NL:RBAMS:2020:5"]);
    expect(nextLevel([undefined], seen)).toEqual([]);
  });
});

describe("boundRulings", () => {
  test("views that fit stay as they are", () => {
    const views = [{ ecli: "a", tekst: "kort" }, { ecli: "b", fragmenten: ["x"] }];
    boundRulings(views, 10_000);
    expect(views).toEqual([{ ecli: "a", tekst: "kort" }, { ecli: "b", fragmenten: ["x"] }]);
  });
  test("once the budget is spent, later texts are cut and then dropped, metadata kept", () => {
    const views: Record<string, unknown>[] = [
      { ecli: "a", tekst: "x".repeat(600) },
      { ecli: "b", tekst: "y".repeat(600) },
      { ecli: "c", tekst: "z".repeat(600) },
    ];
    boundRulings(views, 1_000);
    expect(views[0]?.tekst).toBe("x".repeat(600));
    expect(views[1]?.tekst).toMatch(/^y+ …$/);
    expect((views[1]?.tekst as string).length).toBeLessThan(600);
    expect(views[1]?.ingekort).toMatch(/^uitvoer max ~1 KB: eerste \d+ van 600 tekens/);
    expect(views[2]).toEqual({ ecli: "c", tekst: null, ingekort: expect.stringMatching(/^tekst weggelaten \(uitvoer max ~1 KB\)/) });
    expect(jsonSize(views)).toBeLessThan(1_500);
  });
  test("fragments are kept while they fit (at least one while the metadata fits), with a note when some are dropped", () => {
    const frag = "f".repeat(100);
    const views: Record<string, unknown>[] = [
      { ecli: "a", fragmenten: Array.from({ length: 5 }, () => frag) },
      { ecli: "b", fragmenten: Array.from({ length: 10 }, () => frag) },
      { ecli: "c", fragmenten: [frag, frag] },
      { ecli: "d".repeat(150), fragmenten: [frag] }, // its metadata alone is over what is left
    ];
    boundRulings(views, 1_000);
    expect(views[0]?.fragmenten).toHaveLength(5);
    const kept = (views[1]?.fragmenten as string[]).length;
    expect(kept).toBeGreaterThan(0);
    expect(kept).toBeLessThan(10);
    expect(views[1]?.ingekort).toBe(`uitvoer max ~1 KB: ${kept} van 10 fragmenten — vraag minder ECLI's per aanroep, of gebruik part, match of chars`);
    expect(views[2]?.fragmenten).toEqual([frag]);
    expect(views[2]?.ingekort).toMatch(/: 1 van 2 fragmenten/);
    expect(views[3]?.fragmenten).toEqual([]);
    expect(views[3]?.ingekort).toMatch(/: 0 van 1 fragmenten/);
  });
});
