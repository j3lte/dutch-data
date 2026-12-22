import { describe, expect, test } from "bun:test";
import { countAfter } from "../../support/roo-counts.ts";

const merge = { voor: "gemeente Wijdemeren (gm1696); gemeente Hilversum (gm0402)", na: "gemeente Hilversum (gm0402)" };

describe("how many there should be, from the changes since the day they were counted", () => {
  test("a merger into an existing gemeente leaves one less", () => {
    expect(countAfter(342, "gm", [merge])).toBe(341);
  });

  test("three into a new one leaves two less; a rename and another type change nothing", () => {
    const three = { voor: "A (gm0501); B (gm0530); C (gm0614)", na: "D (gm1992)" };
    const rename = { voor: "gemeente Bergen (L) (gm0893)", na: "gemeente Bergen (LI) (gm0893)" };
    expect(countAfter(10, "gm", [three, rename, { voor: "X (so0175)", na: "geen opvolger geregistreerd" }])).toBe(8);
  });

  test("a new one adds one", () => {
    expect(countAfter(12, "mnre", [{ voor: "nieuw", na: "ministerie van Iets (mnre9)" }])).toBe(13);
  });
});
