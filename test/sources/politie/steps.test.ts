/**
 * Pure steps of the politie pipelines (query, area analyses, population, api.politie.nl paging, PDOK lookups):
 * filter clauses, month sums, % recomputation, partial sums, area rows, nearest-year population, page offsets.
 * No network.
 */
import { describe, expect, test } from "bun:test";
import { areaRow, collectAreas, sideValue } from "../../../src/sources/politie/analyses.ts";
import { isBlank, matchesCase, pageOffsets } from "../../../src/sources/politie/live.ts";
import { attemptsFor } from "../../../src/sources/shared/pdok.ts";
import { memberSum, nearestYear } from "../../../src/sources/cbs/population.ts";
import type { RawRow } from "../../../src/sources/politie/client.ts";
import { catClause, finishCells, geoClause, onlyWholeYears, sumRows } from "../../../src/sources/politie/query.ts";
import { monthIdx, monthRange } from "../../../src/sources/politie/selection.ts";

function months(y: number, from: number, to: number): string[] {
  const out: string[] = [];
  for (let m = from; m <= to; m++) out.push(`${y}MM${String(m).padStart(2, "0")}`);
  return out;
}

describe("query steps", () => {
  test.each([
    ["a JJ00 year", { "2025": ["2025JJ00"] }, true],
    ["a year summed from its months", { "2025": months(2025, 1, 12) }, true],
    ["one month", { "2025-01": ["2025MM01"] }, false],
    ["a year and a month", { "2024": ["2024JJ00"], "2025-03": ["2025MM03"] }, false],
    ["an empty group", { x: [] }, false],
  ])("onlyWholeYears: %s", (_name, groups, want) => {
    expect(onlyWholeYears(new Map(Object.entries(groups)))).toBe(want);
  });

  test.each([
    ["listed codes, padded to the key width", "RegioS", { geos: [{ code: "GM0363", naam: "", kind: "GM" }] }, "RegioS eq 'GM0363'"],
    [
      "two wijk/buurt codes, sorted for the cache key",
      "WijkenEnBuurten",
      {
        geos: [
          { code: "WK0363AB", naam: "", kind: "WK" },
          { code: "BU0363AB01", naam: "", kind: "BU" },
        ],
      },
      "(WijkenEnBuurten eq 'BU0363AB01' or WijkenEnBuurten eq 'WK0363AB  ')",
    ],
    ["a prefix", "RegioS", { prefix: "GM" }, "startswith(RegioS,'GM')"],
    ["an empty list falls back to the prefix", "WijkenEnBuurten", { geos: [], prefix: "BU0363" }, "startswith(WijkenEnBuurten,'BU0363')"],
    ["neither: no clause", "RegioS", {}, undefined],
  ])("geoClause: %s", (_name, gk, spec, want) => {
    expect(geoClause(gk, { ds: "misdrijven", ...spec })).toBe(want);
  });

  function cat(Key: string): { Key: string; Title: string } {
    return { Key, Title: Key };
  }
  test.each([
    ["no category dimension", undefined, [cat("1.1.1")], 59, undefined],
    ["no categories resolved", "SoortMisdrijf", null, 59, undefined],
    ["every category: no filter", "SoortMisdrijf", [cat("0.0.0"), cat("1.1.1")], 2, undefined],
    ["one category, padded to 6", "SoortMisdrijf", [cat("1.1.1")], 59, "SoortMisdrijf eq '1.1.1 '"],
    ["two categories", "SoortMisdrijf", [cat("1.1.1"), cat("E33")], 59, "(SoortMisdrijf eq '1.1.1 ' or SoortMisdrijf eq 'E33   ')"],
  ])("catClause: %s", (_name, ck, cats, count, want) => {
    expect(catClause(ck, cats, count)).toBe(want);
  });

  // ophelderingen_pct can be recomputed from its counts; other_pct can't
  const tkeys = [
    { key: "A", out: "geregistreerde_misdrijven", pct: false },
    { key: "B", out: "ophelderingen", pct: false },
    { key: "C", out: "ophelderingen_pct", pct: true },
    { key: "D", out: "other_pct", pct: true },
  ];
  const groups = new Map([
    ["2025", months(2025, 1, 3)],
    ["2024", ["2024JJ00"]],
  ]);
  const p2g = new Map<string, string[]>();
  for (const [lab, ks] of groups) for (const k of ks) p2g.set(k, [lab]);
  const ctx = { gk: "RegioS", ck: "SoortMisdrijf", p2g, catTitle: new Map([["1.1.1", "Diefstal"]]), tkeys };

  test("sumRows + finishCells: months summed, % recomputed, nulls kept, a missing month flagged", () => {
    const data = [
      { RegioS: "GM0363", SoortMisdrijf: "1.1.1 ", Perioden: "2025MM01", A: 10, B: 5, C: 50, D: 3 },
      { RegioS: "GM0363", SoortMisdrijf: "1.1.1 ", Perioden: "2025MM02", A: 30, B: 10, C: 33, D: 4 },
      { RegioS: "GM0363", SoortMisdrijf: "1.1.1 ", Perioden: "2025MM03", A: null, B: null, C: null, D: null },
      // not asked for: skipped
      { RegioS: "GM0363", SoortMisdrijf: "1.1.1 ", Perioden: "2023MM01", A: 99, B: 99, C: 99, D: 99 },
      { RegioS: "GM0344", SoortMisdrijf: "1.1.1 ", Perioden: "2024JJ00", A: 7, B: null, C: null, D: 9 },
    ];
    const sums = sumRows(data, ctx);
    const { cells, onvolledig } = finishCells(sums, { titles: new Map([["GM0363", "Amsterdam"]]), groups, tkeys });
    expect(cells).toEqual([
      // 100·15/40 = 37.5 → 38 (whole %); other_pct over summed months has no counts → null
      { regio: "Amsterdam", code: "GM0363", soort: "Diefstal", soortCode: "1.1.1", periode: "2025", geregistreerde_misdrijven: 40, ophelderingen: 15, ophelderingen_pct: 38, other_pct: null },
      // one period: the % stays as published; an unknown count stays null; no title → the code
      { regio: "GM0344", code: "GM0344", soort: "Diefstal", soortCode: "1.1.1", periode: "2024", geregistreerde_misdrijven: 7, ophelderingen: null, ophelderingen_pct: null, other_pct: 9 },
    ]);
    // the output column order is part of the contract (tabulated output)
    expect(Object.keys(cells[0] ?? {})).toEqual(["regio", "code", "soort", "soortCode", "periode", "geregistreerde_misdrijven", "ophelderingen", "ophelderingen_pct", "other_pct"]);
    expect(onvolledig).toEqual(["Amsterdam (GM0363) 1.1.1 2025: 2 of 3 months"]);
  });

  test("a count known in fewer months than its group: summed and flagged per topic; the % from months with both counts", () => {
    // ophelderingen hidden in February: 30/100 + ?/100 + 30/100 is 60 of 200 = 30 %, not 60 of 300 = 20 %
    const data = [
      { RegioS: "RE03", SoortMisdrijf: "1.1.1", Perioden: "2025MM01", A: 100, B: 30, C: 30, D: null },
      { RegioS: "RE03", SoortMisdrijf: "1.1.1", Perioden: "2025MM02", A: 100, B: null, C: null, D: null },
      { RegioS: "RE03", SoortMisdrijf: "1.1.1", Perioden: "2025MM03", A: 100, B: 30, C: 30, D: null },
    ];
    const { cells, onvolledig } = finishCells(sumRows(data, ctx), { titles: new Map([["RE03", "Midden-Nederland"]]), groups, tkeys });
    expect(cells).toEqual([
      { regio: "Midden-Nederland", code: "RE03", soort: "Diefstal", soortCode: "1.1.1", periode: "2025", geregistreerde_misdrijven: 300, ophelderingen: 60, ophelderingen_pct: 30, other_pct: null },
    ]);
    // unknown in every month is null, not flagged; known in some months is flagged
    expect(onvolledig).toEqual(["Midden-Nederland (RE03) 1.1.1 2025: ophelderingen 2 of 3 months, ophelderingen_pct 2 of 3 months"]);
  });

  test("the % is null when no month has both counts", () => {
    const data = [
      { RegioS: "RE03", SoortMisdrijf: "1.1.1", Perioden: "2025MM01", A: 100, B: null, C: null, D: null },
      { RegioS: "RE03", SoortMisdrijf: "1.1.1", Perioden: "2025MM02", A: null, B: 30, C: null, D: null },
    ];
    const { cells, onvolledig } = finishCells(sumRows(data, ctx), { titles: new Map(), groups, tkeys });
    expect(cells[0]).toMatchObject({ geregistreerde_misdrijven: 100, ophelderingen: 30, ophelderingen_pct: null });
    expect(onvolledig).toEqual(["RE03 (RE03) 1.1.1 2025: 1 of 3 months"]);
  });

  test("finishCells: more than 20 partial sums are named up to 20, the rest counted", () => {
    const data: RawRow[] = [];
    for (let i = 1; i <= 22; i++) data.push({ RegioS: `GM${String(i).padStart(4, "0")}`, SoortMisdrijf: "1.1.1", Perioden: "2025MM01", A: 1, B: 1, C: 1, D: 1 });
    const { cells, onvolledig } = finishCells(sumRows(data, ctx), { titles: new Map(), groups, tkeys });
    expect(cells.length).toBe(22);
    expect(onvolledig.length).toBe(21);
    expect(onvolledig[0]).toBe("GM0001 (GM0001) 1.1.1 2025: 1 of 3 months");
    expect(onvolledig[20]).toBe("… and 2 more");
  });

  test("sumRows without a category dimension: no soort fields", () => {
    const s = sumRows([{ RegioS: "GM0363  ", Perioden: "2024JJ00", A: 1, B: 2, C: 3, D: 4 }], { ...ctx, ck: undefined });
    expect([...s.cells.keys()]).toEqual(["GM0363||2024"]);
    expect(Object.keys(s.cells.get("GM0363||2024") ?? {})).toEqual(["regio", "code", "periode", "geregistreerde_misdrijven", "ophelderingen", "ophelderingen_pct", "other_pct"]);
  });
});

describe("area steps", () => {
  function side(o: Partial<{ sum: number; cells: number; num: number; den: number; missing: boolean; inw: number | null }> = {}) {
    return { sum: 0, cells: 1, num: 0, den: 0, missing: false, known: 1, valued: true, inw: null, ...o };
  }
  const parts = { num: "ophelderingen", den: "geregistreerde_misdrijven", decimals: 0 };

  test.each([
    ["no side", undefined, false, undefined, null],
    ["a count: the sum", side({ sum: 120, cells: 3 }), false, undefined, 120],
    ["a % of one cell without counts: its own value", side({ sum: 41.5 }), true, undefined, 41.5],
    ["a % of several cells without counts: unknown", side({ sum: 80, cells: 2 }), true, undefined, null],
    ["a % from counts with a month missing: unknown", side({ cells: 2, num: 15, den: 40, missing: true }), true, parts, null],
    ["a % from summed counts", side({ cells: 2, num: 15, den: 40 }), true, parts, 38],
  ])("sideValue: %s", (_name, sd, isPct, p, want) => {
    expect(sideValue(sd, isPct, p)).toBe(want);
  });

  const x = { isPct: false, parts: undefined, rates: false, vs: undefined, min: 0, floor: 5000, keepSmall: false };
  test.each([
    ["a count", { nu: side({ sum: 100 }) }, x, { regio: "A", code: "GM0001", nu: 100 }],
    ["no value", {}, x, undefined],
    ["rates: too few inhabitants for a ranking", { nu: side({ sum: 10, inw: 1000 }) }, { ...x, rates: true }, undefined],
    ["rates: a map keeps it without a rate", { nu: side({ sum: 10, inw: 1000 }) }, { ...x, rates: true, keepSmall: true }, { regio: "A", code: "GM0001", nu: 10, inwoners: 1000, per1000: null }],
    ["rates", { nu: side({ sum: 100, inw: 10000 }) }, { ...x, rates: true }, { regio: "A", code: "GM0001", nu: 100, inwoners: 10000, per1000: 10 }],
    [
      "compareTo",
      { nu: side({ sum: 120 }), vorig: side({ sum: 100 }) },
      { ...x, vs: "2024" },
      { regio: "A", code: "GM0001", nu: 120, vorig: 100, verschil: 20, verschilPct: 20 },
    ],
    ["compareTo: the earlier period below minBase", { nu: side({ sum: 120 }), vorig: side({ sum: 100 }) }, { ...x, vs: "2024", min: 150 }, undefined],
    [
      "compareTo per inhabitant: the change of the rate",
      { nu: side({ sum: 120, inw: 10000 }), vorig: side({ sum: 100, inw: 8000 }) },
      { ...x, vs: "2024", rates: true },
      { regio: "A", code: "GM0001", nu: 120, vorig: 100, inwoners: 10000, per1000: 12, per1000Vorig: 12.5, verschil: 20, verschilPct: -4 },
    ],
    ["a % below minBase", { nu: side({ cells: 2, num: 15, den: 40 }) }, { ...x, isPct: true, parts, min: 50 }, undefined],
    ["a % with its base", { nu: side({ cells: 2, num: 30, den: 60 }) }, { ...x, isPct: true, parts, min: 50 }, { regio: "A", code: "GM0001", nu: 50, basis: 60 }],
    [
      "a % compared: the earlier base below minBase",
      { nu: side({ cells: 2, num: 30, den: 60 }), vorig: side({ cells: 2, num: 10, den: 20 }) },
      { ...x, isPct: true, parts, min: 50, vs: "2024" },
      undefined,
    ],
    [
      "a % compared: change in points, 1 decimal",
      { nu: side({ cells: 2, num: 30, den: 60 }), vorig: side({ cells: 2, num: 25, den: 60 }) },
      { ...x, isPct: true, parts, min: 50, vs: "2024" },
      { regio: "A", code: "GM0001", nu: 50, basis: 60, vorig: 42, verschil: 8, verschilPct: 19 },
    ],
  ])("areaRow: %s", (_name, sides, ctx, want) => {
    const row = areaRow({ regio: "A", code: "GM0001", ...sides }, ctx);
    expect(row).toEqual(want);
    // the output column order is part of the contract (tabulated output)
    if (want) expect(Object.keys(row ?? {})).toEqual(Object.keys(want));
  });

  test("collectAreas: a cell whose counts cover different months makes the area's share unknown", () => {
    const full = { regio: "A", code: "RE03", periode: "2025", ophelderingen: 60, geregistreerde_misdrijven: 200, ophelderingen_pct: 30 };
    const partialCell = { regio: "B", code: "RE05", periode: "2025", ophelderingen: 60, geregistreerde_misdrijven: 300, ophelderingen_pct: 30 };
    const x = { k: "ophelderingen_pct", parts, vs: undefined, curLabs: new Set<string>(), prevLabs: new Set<string>(), rates: false, partial: new Map([[partialCell, new Set(["ophelderingen"])]]) };
    const areas = collectAreas([full, partialCell], x);
    expect(sideValue(areas.get("RE03")?.nu, true, parts)).toBe(30);
    expect(sideValue(areas.get("RE05")?.nu, true, parts)).toBeNull();
  });
});

describe("population lookups", () => {
  const regio = new Map([
    [
      "GM0001",
      new Map([
        [2020, 100],
        [2022, 120],
      ]),
    ],
    ["GM0002", new Map([[2021, 50]])],
  ]);

  test.each([
    ["the exact year", "GM0001", 2022, 120],
    ["a tie goes to the earlier year", "GM0001", 2021, 100],
    ["a year beyond the table: the newest", "GM0001", 2030, 120],
    ["a year before the table: the oldest", "GM0001", 2010, 100],
    ["an unknown code", "GM0099", 2022, null],
  ])("nearestYear: %s", (_name, code, year, want) => {
    expect(nearestYear(regio, code, year)).toBe(want);
  });

  test.each([
    ["the sum of the members", ["GM0001", "GM0002"], 2021, 150],
    ["unknown when one member is", ["GM0001", "GM0099"], 2021, null],
    ["no members", [], 2021, null],
    ["not an eenheid we know", undefined, 2021, null],
  ])("memberSum: %s", (_name, ms, year, want) => {
    expect(memberSum(ms, regio, year)).toBe(want);
  });
});

describe("api.politie.nl paging and filters", () => {
  test.each([
    ["first batch: 4 pages of 25", 0, 200, undefined, [0, 25, 50, 75]],
    ["second batch", 100, 200, undefined, [100, 125, 150, 175]],
    ["top 10 without filtering: one page", 0, 10, undefined, [0]],
    ["capped by maxScan", 0, 60, undefined, [0, 25, 50]],
    ["capped by the total once known", 0, 200, 30, [0, 25]],
    ["past the total", 100, 200, 90, []],
    ["nothing at all", 0, 200, 0, []],
  ])("pageOffsets: %s", (_name, offset, maxScan, total, want) => {
    expect(pageOffsets(offset, maxScan, total)).toEqual(want);
  });

  const doc = { uuid: "u", titel: "Overval op juwelier", introductie: "Op 3 maart", delictSoort: "Overval", plaats: "Amsterdam", opgelost: "true" };
  test.each([
    ["no filter", {}, { zoek: undefined, openOnly: false }, true],
    ["openOnly drops a solved case", {}, { zoek: undefined, openOnly: true }, false],
    ["openOnly keeps an open case", { opgelost: "false" }, { zoek: undefined, openOnly: true }, true],
    ["search in the title", {}, { zoek: "juwelier", openOnly: false }, true],
    ["search in the place", {}, { zoek: "amsterdam", openOnly: false }, true],
    ["search without a hit", {}, { zoek: "inbraak", openOnly: false }, false],
  ])("matchesCase: %s", (_name, extra, f, want) => {
    expect(matchesCase({ ...doc, ...extra }, f)).toBe(want);
  });

  test.each([
    ["", true],
    [null, true],
    [undefined, true],
    ["false", true],
    [[], true],
    ["0", false],
    [0, false],
    [false, false],
    ["x", false],
    [[1], false],
    [{}, false],
  ])("isBlank(%p)", (v, want) => {
    expect(isBlank(v)).toBe(want);
  });
});

describe("PDOK locatieserver queries", () => {
  const AMS = ' AND (woonplaatsnaam:"Amsterdam" OR gemeentenaam:"Amsterdam")';
  test.each([
    ["a buurt code", "BU0363AB01", [{ p: { q: "buurtcode:BU0363AB01", fq: "type:buurt" }, approx: false }]],
    ["a wijk code, any case", "wk0363ab", [{ p: { q: "wijkcode:WK0363AB", fq: "type:wijk" }, approx: false }]],
    ["a gemeente code without its prefix", "GM0363", [{ p: { q: "gemeentecode:0363", fq: "type:gemeente" }, approx: false }]],
    ["postcode + huisnummer", "3511AB 99", [{ p: { q: "postcode:3511AB AND huisnummer:99", fq: "type:adres" }, approx: false }]],
    ["a postcode alone, upper-cased", "3511 ab", [{ p: { q: "postcode:3511AB", fq: "type:adres" }, approx: false }]],
    [
      "street + number in a place",
      "Dam 1, Amsterdam",
      [
        { p: { q: "Dam 1 Amsterdam", fq: `type:adres AND huisnummer:1 AND straatnaam:"Dam"${AMS}` }, approx: false },
        { p: { q: "Dam 1 Amsterdam", fq: `type:adres AND huisnummer:1${AMS}` }, approx: true },
      ],
    ],
    [
      "street + number + postcode: no place constraint",
      "Oudegracht 100, 3511AB",
      [
        { p: { q: "Oudegracht 100 3511AB", fq: 'type:adres AND huisnummer:100 AND straatnaam:"Oudegracht"' }, approx: false },
        { p: { q: "Oudegracht~ 100 3511AB", fq: "type:adres AND huisnummer:100" }, approx: true },
      ],
    ],
    [
      "a place",
      "Utrecht",
      [
        { p: { q: "Utrecht", fq: "type:(gemeente OR woonplaats OR wijk OR buurt)", rows: 10 }, approx: false, place: true },
        { p: { q: "Utrecht", fq: "type:(weg OR postcode OR adres)" }, approx: true },
      ],
    ],
    [
      "quotes are stripped from the place constraint",
      'Jordaan, A"dam',
      [
        { p: { q: 'Jordaan A"dam', fq: 'type:(gemeente OR woonplaats OR wijk OR buurt) AND (woonplaatsnaam:"Adam" OR gemeentenaam:"Adam")', rows: 10 }, approx: false, place: true },
        { p: { q: 'Jordaan A"dam', fq: 'type:(weg OR postcode OR adres) AND (woonplaatsnaam:"Adam" OR gemeentenaam:"Adam")' }, approx: true },
      ],
    ],
  ])("attemptsFor: %s", (_name, input, want) => {
    expect(attemptsFor(input)).toEqual(want);
  });
});

describe("month ranges", () => {
  test.each([
    ["2025-01..2025-03", [monthIdx("2025MM01"), monthIdx("2025MM03")]],
    ["2025MM11..2026-1", [monthIdx("2025MM11"), monthIdx("2026MM01")]],
    ["2020..2025", null],
    ["2025-01", null],
    ["a..b", null],
  ])("monthRange(%s)", (part, want) => {
    expect(monthRange(part)).toEqual(want as [number, number] | null);
  });
});
