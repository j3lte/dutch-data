import { describe, expect, test } from "bun:test";
import { ToolInputError } from "../../../src/core/errors.ts";
import { indexPlaces, pickGemeente, pickRegion } from "../../../src/sources/kiesraad/regions.ts";

const PLACES = indexPlaces([
  { code: "GM0153", naam: "Enschede" },
  { code: "GM0518", naam: "'s-Gravenhage" },
  { code: "GM0796", naam: "'s-Hertogenbosch" },
  { code: "GM0373", naam: "Bergen" },
  { code: "GM0893", naam: "Bergen" },
  { code: "GM0748", naam: "Bergen op Zoom" },
  { code: "GM0164", naam: "Hengelo (O)" },
]);

describe("pickGemeente", () => {
  test.each([
    ["Enschede", "GM0153"],
    ["gemeente Enschede", "GM0153"],
    ["GM0153", "GM0153"],
    ["0153", "GM0153"],
    ["g0153", "GM0153"],
    ["Den Haag", "GM0518"],
    ["Den Bosch", "GM0796"],
    ["'s Gravenhage", "GM0518"],
    ["Bergen (NH)", "GM0373"],
    ["Bergen (L.)", "GM0893"],
    ["Bergen Limburg", "GM0893"],
    ["Hengelo", "GM0164"],
    ["bergen op zoom", "GM0748"],
  ])("%s", (input, expected) => {
    expect(pickGemeente(input, PLACES)?.code).toBe(expected);
  });

  test("the two Bergens are ambiguous, with their codes", () => {
    expect(() => pickGemeente("Bergen", PLACES)).toThrow(ToolInputError);
    try {
      pickGemeente("Bergen", PLACES);
    } catch (e) {
      expect((e as ToolInputError).hint).toContain("GM0373");
      expect((e as ToolInputError).hint).toContain("GM0893");
    }
  });

  test("unknown is undefined", () => {
    expect(pickGemeente("Atlantis", PLACES)).toBeUndefined();
    expect(pickGemeente("GM9999", PLACES)).toBeUndefined();
  });
});

describe("pickRegion", () => {
  const WATER = [
    { id: 1, naam: "Delfland" },
    { id: 2, naam: "Fryslân" },
    { id: 3, naam: "Amstel, Gooi en Vecht" },
  ];
  test.each([
    ["Hoogheemraadschap van Delfland", 1],
    ["waterschap Amstel Gooi en Vecht", 3],
    ["Wetterskip Fryslân", 2],
    ["Friesland", 2],
  ])("%s", (input, id) => {
    expect(pickRegion("waterschap", input, WATER).id).toBe(id);
  });

  test("unknown names the nearest", () => {
    try {
      pickRegion("waterschap", "Delfand", WATER);
      throw new Error("no error");
    } catch (e) {
      expect((e as ToolInputError).hint).toContain("Delfland");
    }
  });
});
