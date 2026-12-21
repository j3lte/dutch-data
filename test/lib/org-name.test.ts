import { describe, expect, test } from "bun:test";
import { bareName, expandAbbreviation, firstOf, placeVariants, sharingAWord } from "../../src/lib/org-name.ts";

describe("organisation names", () => {
  test("bareName drops an addition in brackets", () => {
    expect(bareName("Dienst Uitvoering Onderwijs (DUO)")).toBe("dienst uitvoering onderwijs");
  });

  test.each([
    ["uwv", "uitvoeringsinstituut werknemersverzekeringen"],
    ["ministerie van bzk", "ministerie van binnenlandse zaken en koninkrijksrelaties"],
    ["ministerie van uwv", undefined],
    ["utrecht", undefined],
  ])("expandAbbreviation(%p)", (q, full) => {
    expect(expandAbbreviation(q)).toBe(full);
  });

  test("expandAbbreviation reads another table when given one", () => {
    const table = new Map([["ez", "ministerie van economische zaken"]]);
    expect(expandAbbreviation("ministerie van ez", table)).toBe("ministerie van economische zaken");
  });

  test.each([
    ["den bosch", ["s hertogenbosch"]],
    ["gemeente the hague", ["gemeente den haag", "gemeente s gravenhage"]],
    ["waterschap fryslan", ["waterschap fryslan", "hoogheemraadschap fryslan", "wetterskip fryslan"]],
    ["rijkswaterstaat", []],
  ])("placeVariants(%p)", (typed, variants) => {
    expect(placeVariants(typed)).toEqual(variants);
  });

  test("sharingAWord ignores the words that only say what kind of body it is", () => {
    const names = ["gemeente Utrecht", "Het Utrechts Archief", "gemeente Ede"];
    expect(sharingAWord(["gemeente utrecht"], names, (n) => n)).toEqual(["gemeente Utrecht"]);
  });

  test("firstOf takes the first variant with a result", () => {
    expect(firstOf(["a", "b", "c"], (q) => (q === "a" ? undefined : q.toUpperCase()))).toBe("B");
    expect(firstOf(["a"], () => undefined)).toBeUndefined();
  });
});
