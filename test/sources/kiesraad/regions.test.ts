import { describe, expect, test } from "bun:test";
import { ToolInputError } from "../../../src/core/errors.ts";
import { doubleNote, indexPlaces, pickGemeente, pickRegion } from "../../../src/sources/kiesraad/regions.ts";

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

  test.each([
    ["Hengelo (O.)", "GM0164"],
    ["GM153", "GM0153"],
    ["153", "GM0153"],
    ["Enschede (gemeente)", "GM0153"],
    ["Enschede (Ov.)", "GM0153"],
  ])("also %s", (input, expected) => {
    expect(pickGemeente(input, PLACES)?.code).toBe(expected);
  });

  test("two of one name are told apart by provincie", () => {
    const twins = indexPlaces([{ code: "GM0164", naam: "Hengelo" }, { code: "GM0248", naam: "Hengelo" }]);
    expect(pickGemeente("Hengelo (Gld)", twins)?.code).toBe("GM0248");
    try {
      pickGemeente("Hengelo", twins);
      throw new Error("no error");
    } catch (e) {
      expect((e as ToolInputError).hint).toContain("Overijssel");
      expect((e as ToolInputError).hint).toContain("Gelderland");
    }
  });

  test("a plain name with one bearer here names the other one of that year", () => {
    expect(doubleNote("Bergen", "GM0373", 2010)).toEqual([expect.stringContaining("GM0893")]);
    expect(doubleNote("Bergen (NH)", "GM0373", 2010)).toEqual([]);
    expect(doubleNote("GM0373", "GM0373", 2010)).toEqual([]);
    expect(doubleNote("Hengelo", "GM0164", 2025)).toEqual([]);
    expect(doubleNote("Hengelo", "GM0164", 1998)).toEqual([expect.stringContaining("GM0248")]);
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
    { id: 4, naam: "Noord-Brabant" },
  ];
  test.each([
    ["Hoogheemraadschap van Delfland", 1],
    ["waterschap Amstel Gooi en Vecht", 3],
    ["Wetterskip Fryslân", 2],
    ["Friesland", 2],
    ["Brabant", 4],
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
