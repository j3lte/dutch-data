import { describe, expect, test } from "bun:test";
import { expandYears } from "../../../src/app/map/index-csv.ts";
import { RECORDED, RECORDED_DATE } from "../../../src/app/map/recorded-index.ts";
import { REGIO_INFO } from "../../../src/app/map/regions.ts";

describe("recorded index", () => {
  test("every recorded type has a description in regions.ts", () => {
    const undescribed = Object.keys(RECORDED).filter((regio) => !REGIO_INFO[regio]);
    expect(undescribed).toEqual([]);
  });

  test("every described type is recorded", () => {
    expect(Object.keys(REGIO_INFO).filter((regio) => !RECORDED[regio])).toEqual([]);
  });

  test("dated, and each entry's newest year is the last of its years", () => {
    expect(RECORDED_DATE).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    for (const [regio, r] of Object.entries(RECORDED)) {
      expect(expandYears(r.jaren).at(-1), regio).toBe(r.jaar);
      expect(r.features, regio).toBeGreaterThan(0);
      expect(r.bytes.wgs84.topojson, regio).toBeGreaterThan(0);
    }
  });
});
