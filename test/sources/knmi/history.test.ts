import { describe, expect, test } from "bun:test";
import { PROVINCIES } from "../../../src/lib/provinces.ts";
import { HISTORY, historyOf } from "../../../src/sources/knmi/history.ts";
import { parseKnmiCsv } from "../../../src/sources/knmi/csv.ts";
import { fixtureText } from "./helpers.ts";

describe("history", () => {
  test.each([
    [260, { sinds: 1901, tot: null, provincie: "Utrecht" }],
    [210, { sinds: 1951, tot: 2016, provincie: "Zuid-Holland" }],
    [391, { sinds: 1990, tot: 2025, provincie: "Limburg" }],
    [242, { sinds: 1996, tot: null, provincie: "Friesland" }],
    [312, { sinds: 1982, tot: null, provincie: null }],
  ] as const)("%d", (code, want) => {
    expect(historyOf(code)).toEqual(want);
  });
  test("provinces use our spelling", () => {
    for (const h of Object.values(HISTORY)) if (h.provincie) expect(PROVINCIES).toContain(h.provincie);
  });
  test("closed stations: 210, 265, 311, 391", () => {
    expect(Object.entries(HISTORY).filter(([, h]) => h.tot !== null).map(([c]) => Number(c))).toEqual([210, 265, 311, 391]);
  });
  test("every station of the KNMI header has a history", () => {
    for (const s of parseKnmiCsv(fixtureText("all-daily.csv")).stations) expect(HISTORY[s.code]).toBeDefined();
  });
});
