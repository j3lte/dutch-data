import { describe, expect, test } from "bun:test";
import { ELECTIONS, resolveElection, stationsAvailable } from "../../../src/sources/kiesraad/elections.ts";
import { ToolInputError } from "../../../src/core/errors.ts";

function code(input?: string): string {
  return resolveElection(input).election.code;
}

describe("the seed", () => {
  test("newest first, from 1918 on, without the broken GR19561123", () => {
    const codes = ELECTIONS.map((e) => e.code.slice(2));
    expect(codes).toEqual([...codes].sort().reverse());
    expect(codes.every((c) => c >= "1918")).toBe(true);
    expect(ELECTIONS.some((e) => e.code === "GR19561123")).toBe(false);
  });

  test("herindeling elections name their gemeenten", () => {
    const e = ELECTIONS.find((x) => x.code === "GR20221123");
    expect(e).toMatchObject({ soort: "GR", datum: "2022-11-23", subtype: "herindelingsverkiezing", gemeenten: ["GM1992"] });
  });
});

describe("resolveElection", () => {
  test.each([
    ["TK20251029", "TK20251029"],
    ["tk2025", "TK20251029"],
    ["TK 2023", "TK20231122"],
    ["Tweede Kamer 2023", "TK20231122"],
    ["Tweede Kamerverkiezingen 2023", "TK20231122"],
    ["tweede kamer", "TK20251029"],
    ["gemeenteraad 2026", "GR20260318"],
    ["gemeenteraadsverkiezingen 2022", "GR20220316"],
    ["GR2022", "GR20220316"],
    ["provinciale staten 2023", "PS20230315"],
    ["waterschappen 2023", "WS20230315"],
    ["waterschapsverkiezingen", "WS20230315"],
    ["Europees Parlement 2024", "EP20240606"],
    ["referendum 2018", "NR20180321"],
    ["Eerste Kamer 2023", "EK20230530"],
    ["eilandsraad 2023", "ER20230315"],
    ["kiescollege", "KC20230315"],
    ["2025", "TK20251029"],
    ["Tweede-Kamerverkiezingen 2025", "TK20251029"],
    ["verkiezingen Tweede Kamer 2025", "TK20251029"],
    ["gemeenteraadsverkiezing van 2026", "GR20260318"],
    ["tweede kamer 2025-10-29", "TK20251029"],
    ["TK 29-10-2025", "TK20251029"],
    ["TK2025.", "TK20251029"],
    ["Oekraïne-referendum (2016)", "NR20160406"],
  ])("%s -> %s", (input, expected) => {
    expect(code(input)).toBe(expected);
  });

  test("a year with a general and a herindeling election takes the general one and names the others", () => {
    const { andere } = resolveElection("GR2022");
    expect(andere).toEqual(["GR20221123"]);
  });

  test("a code newer than the seed is tried live", () => {
    const { election, live } = resolveElection("PS20270317");
    expect(election).toMatchObject({ code: "PS20270317", soort: "PS", datum: "2027-03-17", opkomst: null });
    expect(live).toBe(true);
  });

  test.each(["TK2019", "TK19131017", "verkiezing 2020", "xyz", "TK20261399"])("%s is refused with a hint", (input) => {
    expect(() => resolveElection(input)).toThrow(ToolInputError);
  });

  test("an unknown year lists the nearest elections and says how to try a newer one", () => {
    try {
      resolveElection("TK2019");
      throw new Error("no error");
    } catch (e) {
      const hint = (e as ToolInputError).hint ?? "";
      expect(hint).toContain("TK20170315");
      expect(hint).toContain("full code");
    }
  });
});

test("station files", () => {
  expect(stationsAvailable("TK20251029")).toBe(true);
  expect(stationsAvailable("GR20180321")).toBe(true);
  expect(stationsAvailable("GR20220316")).toBe(false);
});

describe("dates and years in words", () => {
  test.each([
    ["Tweede Kamer 29 oktober 2025", "TK20251029"],
    ["de Tweede Kamerverkiezingen van 29 oktober 2025", "TK20251029"],
    ["gemeenteraadsverkiezingen maart 2026", "GR20260318"],
    ["2026", "GR20260318"],
    ["de verkiezingen van 2026", "GR20260318"],
    ["2023", "TK20231122"],
  ])("%s", (input, code) => {
    expect(resolveElection(input).election.code).toBe(code);
  });

  test("a year with several soorten names them", () => {
    let hint = "";
    try {
      resolveElection("de verkiezingen van 2023");
    } catch (error) {
      hint = (error as { hint?: string }).hint ?? "";
    }
    for (const code of ["TK20231122", "PS20230315", "WS20230315", "EK20230530"]) expect(hint).toContain(code);
  });
});
