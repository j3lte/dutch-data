import { describe, expect, test } from "bun:test";
import { ToolInputError } from "../../../src/core/errors.ts";
import { normaliseKenteken, normaliseKentekens } from "../../../src/sources/rdw/kenteken.ts";

describe("normaliseKenteken", () => {
  test.each([
    ["GTZ35H", "GTZ35H"],
    ["gtz-35-h", "GTZ35H"],
    [" GT-Z3.5 H ", "GTZ35H"],
    ["1-AB-23", "1AB23"],
    ["K026SV", "K026SV"],
    ["AB", "AB"],
  ])("%j → %j", (raw, want) => {
    expect(normaliseKenteken(raw)).toBe(want);
  });

  test.each(["", "---", "GTZ*", "GT%", "GT_35H", "GTZ35H12345", "GTZ'35", "é-12-ab", "GT Z;35"])("%j is refused with a hint", (raw) => {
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
    expect(normaliseKentekens(["gtz-35-h", "AB-12-CD", "GTZ35H"])).toEqual(["GTZ35H", "AB12CD"]);
  });
  test("one bad plate refuses the list", () => {
    expect(() => normaliseKentekens(["GTZ35H", "AB*"])).toThrow(ToolInputError);
  });
});
