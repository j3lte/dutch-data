import { expect, test } from "bun:test";
import { officialProvince, PROVINCIES } from "../../src/lib/provinces.ts";

test("12 provinces; Friesland is Fryslân officially, the rest unchanged", () => {
  expect(PROVINCIES).toHaveLength(12);
  expect(officialProvince("Friesland")).toBe("Fryslân");
  expect(officialProvince("Noord-Brabant")).toBe("Noord-Brabant");
});
