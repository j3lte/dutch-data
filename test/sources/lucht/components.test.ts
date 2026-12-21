import { describe, expect, test } from "bun:test";
import { allFormulas, componentInfo, CORE, normFormula } from "../../../src/sources/lucht/components.ts";

describe("normFormula", () => {
  test.each([
    ["NO2", "NO2"],
    ["no2", "NO2"],
    [" No2 ", "NO2"],
    ["PM25", "PM25"],
    ["PM2.5", "PM25"],
    ["pm2,5", "PM25"],
    ["pm 2.5", "PM25"],
    ["PM10", "PM10"],
    ["ozon", "O3"],
    ["O3", "O3"],
    ["Stikstofdioxide", "NO2"],
    ["roet", "FN"],
    ["houtroet", "BCWB"],
    ["lki", "LKI"],
    ["benzeen", "C6H6"],
    ["UFP", "PS"],
    ["PM2.5", "PM25"],
    ["BCwb", "BCWB"],
    ["NOx", "NOx"],
    ["fijnstof", undefined],
    ["xyz", undefined],
    ["", undefined],
  ])("%p → %p", (input, formula) => {
    expect(normFormula(input)).toBe(formula);
  });
});

describe("componentInfo", () => {
  test("every formula has Dutch and English names; the unit is null only where the API names none", () => {
    for (const f of allFormulas()) {
      const c = componentInfo(f);
      expect(c?.naam).toBeTruthy();
      expect(c?.name).toBeTruthy();
      if (c?.eenheid === null) expect(["FN", "BCWB", "Hg"]).toContain(f);
    }
    expect(componentInfo("PS")?.eenheid).toBe("n/cm³");
    expect(componentInfo("FN")?.eenheid).toBeNull();
    expect(componentInfo("LKI")?.eenheid).toBe("index");
    expect(componentInfo("NO2")?.eenheid).toBe("µg/m³");
  });

  test("the units the API does not state are marked indicatief", () => {
    expect(allFormulas().filter((f) => componentInfo(f)?.indicatief)).toEqual(["FN", "BCWB"]);
  });

  test("an unknown formula is undefined; the core stoffen are in the table", () => {
    expect(componentInfo("XX")).toBeUndefined();
    for (const f of CORE) expect(componentInfo(f)).toBeDefined();
    expect([...CORE]).toEqual(["NO2", "PM10", "PM25", "O3"]);
  });

  test("normalising each formula gives itself", () => {
    for (const f of allFormulas()) expect(normFormula(f)).toBe(f);
  });
});
