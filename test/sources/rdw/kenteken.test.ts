import { describe, expect, test } from "bun:test";
import { ToolInputError } from "../../../src/core/errors.ts";
import { normaliseKenteken, normaliseKentekens } from "../../../src/sources/rdw/kenteken.ts";

describe("normaliseKenteken", () => {
  test.each([
    ["AB12CD", "AB12CD"],
    ["ab-12-cd", "AB12CD"],
    [" AB-1.2 CD ", "AB12CD"],
    ["1-AB-23", "1AB23"],
    ["A000AA", "A000AA"],
    ["AB", "AB"],
    ["AB\u201012\u2011CD", "AB12CD"], // hyphen, non-breaking hyphen
    ["AB\u201312\u2014CD", "AB12CD"], // en dash, em dash
    ["AB\u201512CD", "AB12CD"], // horizontal bar
  ])("%j → %j", (raw, want) => {
    expect(normaliseKenteken(raw)).toBe(want);
  });

  test.each(["", "---", "AB1*", "AB%", "AB_12CD", "AB12CD12345", "AB'12", "é-12-ab", "AB\u221212CD", "AB 1;2C"])("%j is refused with a hint", (raw) => {
    try {
      normaliseKenteken(raw);
      throw new Error("did not throw");
    } catch (e) {
      expect(e).toBeInstanceOf(ToolInputError);
      expect((e as ToolInputError).hint).toContain("full plate");
    }
  });
});

describe("normaliseKentekens", () => {
  test("duplicates after normalising are removed, first-seen order", () => {
    expect(normaliseKentekens(["ab-12-cd", "ZZ-99-ZZ", "AB12CD"])).toEqual(["AB12CD", "ZZ99ZZ"]);
  });
  test("one bad plate refuses the list", () => {
    expect(() => normaliseKentekens(["AB12CD", "AB*"])).toThrow(ToolInputError);
  });
});
