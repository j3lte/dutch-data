import { describe, expect, test } from "bun:test";
import { description } from "../../../src/sources/roo/shape.ts";

describe("mobile numbers in free text, in the register's own notation too", () => {
  test.each(["06-12345678", "(06) 12 34 56 78", "+31 (0)6 12345678", "06 - 12345678", "0031 6 1234 5678", "+316 12345678"])("%s", (n) => {
    expect(description({ beschrijving: `Bel ${n} voor vragen.` })).toBe("Bel [telefoon] voor vragen.");
  });

  test.each(["(030) 291 60 25", "14 053", "053-481 81 81", "de jaren 2006 - 2026"])("not %s", (n) => {
    expect(description({ beschrijving: `Zie ${n} hier.` })).toBe(`Zie ${n} hier.`);
  });
});
