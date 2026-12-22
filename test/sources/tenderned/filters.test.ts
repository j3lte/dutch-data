import { describe, expect, test } from "bun:test";
import { NOTICE_TYPES, REGIONS, labelOf, lookupCode, resolveCode } from "../../../src/sources/tenderned/codes.ts";
import { cpvParam, filterEntries, queryString, regionCodes } from "../../../src/sources/tenderned/filters.ts";

function failure(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    const err = e as { message?: string; hint?: string };
    return `${err.message ?? ""} ${err.hint ?? ""}`;
  }
  return "";
}

describe("NUTS 2024 renumbered Utrecht and Zuid-Holland: both codes are searched", () => {
  test.each([
    ["Utrecht", ["NL35", "NL31"]],
    ["NL31", ["NL35", "NL31"]],
    ["Zuid-Holland", ["NL36", "NL33"]],
    ["nl350", ["NL350", "NL310"]],
    ["NL33C", ["NL366", "NL33C"]],
    ["NL365", ["NL365", "NL33B"]],
    ["NL411", ["NL411"]],
    ["NL114", ["NL114", "NL111"]],
    ["NL111", ["NL114", "NL111"]],
    ["NL115", ["NL115", "NL113"]],
    ["NL127", ["NL127", "NL124"]],
    ["NL128", ["NL128", "NL125"]],
    ["NL32A", ["NL32A", "NL324"]],
    ["NL32B", ["NL32B", "NL329"]],
    ["NL415", ["NL415", "NL412"]],
    ["NL416", ["NL416", "NL413"]],
  ])("%s", (asked, codes) => {
    expect(regionCodes(asked)).toEqual(codes);
  });

  test("each code once in the query", () => {
    expect(filterEntries({ regio: ["Zuid-Holland", "NL33"] })).toEqual([["nutsCodes", "NL36"], ["nutsCodes", "NL33"]]);
  });
});

describe("codes", () => {
  test("a code, its label and a loose spelling all resolve", () => {
    expect(resolveCode(NOTICE_TYPES, "AAO")).toBe("AAO");
    expect(resolveCode(NOTICE_TYPES, "aao")).toBe("AAO");
    expect(lookupCode(NOTICE_TYPES, "nonsense-xyz")).toBeUndefined();
  });
  test("an unknown value says which values exist", () => {
    expect(failure(() => resolveCode(NOTICE_TYPES, "XYZ"))).toContain("AAO");
  });
  test("labels", () => {
    expect(labelOf(NOTICE_TYPES, "AGO")).not.toBe("AGO");
    expect(labelOf(NOTICE_TYPES, "ZZZ")).toBe("ZZZ");
  });
  test("provinces: names, accents and the usual short forms", () => {
    expect(regionCodes("Fryslân")).toEqual(["NL12"]);
    expect(regionCodes("friesland")).toEqual(["NL12"]);
    expect(regionCodes("Noord-Brabant")).toEqual(["NL41"]);
    expect(REGIONS.rows).toHaveLength(12);
    expect(failure(() => regionCodes("Atlantis"))).toContain("NUTS");
  });
});

describe("cpvParam", () => {
  test.each([
    ["72000000", "72000000-0"],
    ["72000000-5", "72000000-5"],
    [" 45000000 ", "45000000-0"],
  ])("%s → %s", (a, b) => expect(cpvParam(a)).toBe(b));
  test.each(["7200", "abc", "72000000-55", "720000000"])("%s is refused with a hint", (v) => expect(failure(() => cpvParam(v))).toContain("8 digits"));
});

describe("filterEntries", () => {
  test("nothing → nothing", () => expect(filterEntries({})).toEqual([]));

  test("every parameter maps to its query key; lists repeat the key", () => {
    const entries = filterEntries(
      {
        zoek: "software",
        soortOpdrachtgever: ["cga"],
        publicatieType: ["AAO", "AGO"],
        procedure: ["OPE"],
        typeOpdracht: ["D"],
        niveau: "EU",
        aard: ["RAA"],
        cpv: ["72000000", "45000000-1"],
        regio: ["Utrecht", "NL411"],
        van: "2025",
        tot: "2025-06",
        sluitingVan: "2026-01-15",
        sluitingTot: "2026-02",
      },
      ["a".repeat(32), "b".repeat(32)],
    );
    expect(entries).toEqual([
      ["search", "software"],
      ["aanbestedendeDienstId", "a".repeat(32)],
      ["aanbestedendeDienstId", "b".repeat(32)],
      ["typeAanbestedendeDienst", "cga"],
      ["publicatieType", "AAO"],
      ["publicatieType", "AGO"],
      ["procedure", "OPE"],
      ["typeOpdracht", "D"],
      ["aardVanDeOpdracht", "RAA"],
      ["nationaalOfEuropees", "EU"],
      ["cpvCodes", "72000000-0"],
      ["cpvCodes", "45000000-1"],
      ["nutsCodes", "NL35"],
      ["nutsCodes", "NL31"],
      ["nutsCodes", "NL411"],
      ["publicatieDatumVanaf", "2025-01-01"],
      ["publicatieDatumTot", "2025-06-30"],
      ["sluitingsDatumVanaf", "2026-01-15"],
      ["sluitingsDatumTot", "2026-02-28"],
    ]);
  });

  test("duplicates collapse", () => {
    expect(filterEntries({ publicatieType: ["AAO", "aao"], cpv: ["72000000", "72000000-0"] })).toEqual([
      ["publicatieType", "AAO"],
      ["cpvCodes", "72000000-0"],
    ]);
  });

  test("open → the TKM preset; with a closing date it is a conflict", () => {
    expect(filterEntries({ open: true })).toEqual([["sluitingsDatumPreset", "TKM"]]);
    expect(filterEntries({ open: false })).toEqual([]);
    expect(failure(() => filterEntries({ open: true, sluitingTot: "2026" }))).toContain("open cannot be combined");
  });

  test("bad input is refused with a hint", () => {
    expect(failure(() => filterEntries({ van: "2025-02", tot: "2024" }))).toContain("van is after tot");
    expect(failure(() => filterEntries({ van: "2025-13" }))).not.toBe("");
    expect(failure(() => filterEntries({ zoek: "x".repeat(201) }))).toContain("200");
    expect(failure(() => filterEntries({ cpv: Array.from({ length: 11 }, (_, i) => `7200000${i % 10}`) }))).toContain("too many");
    expect(failure(() => filterEntries({ niveau: "WORLD" }))).not.toBe("");
  });

  test("a blank zoek is no filter", () => expect(filterEntries({ zoek: "   " })).toEqual([]));
});

describe("queryString", () => {
  test("repeats keys and escapes values", () => {
    expect(queryString([["publicatieType", "AAO"], ["publicatieType", "AGO"], ["search", "a b&c"]])).toBe("publicatieType=AAO&publicatieType=AGO&search=a+b%26c");
  });
});
