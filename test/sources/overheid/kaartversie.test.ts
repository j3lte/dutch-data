// Which of two layer names is a newer version of the other: the live test and the point answer rest on it.
import { describe, expect, test } from "bun:test";
import { isNewer } from "../../../src/sources/overheid/kaartversie.ts";

const YEAR = 2026;

describe("isNewer", () => {
  test.each([
    ["noise_2022", "noise_2020"],
    ["rivm_20250801_Geluid_lden_allebronnen_2022", "rivm_20220601_Geluid_lden_allebronnen_2020"],
    ["rivm_Geluid_lden_allebronnen_actueel", "rivm_20250801_Geluid_lden_allebronnen_2022"],
    ["rivm_20260101_Geluid_lden_wegverkeer_2022", "rivm_20250101_Geluid_lden_wegverkeer_2022"],
    ["groen_01062023", "groen_01122022"],
  ])("%s is newer than %s, not the other way", (newer, older) => {
    expect(isNewer(newer, older, YEAR)).toBe(true);
    expect(isNewer(older, newer, YEAR)).toBe(false);
  });
  test.each([
    ["noise_2022", "heat_2020"],
    ["rivm_Geluid_lden_wegverkeer_actueel", "rivm_Geluid_lden_allebronnen_2020"],
    ["soilarea", "soilarea"],
  ])("%s is no newer version of %s", (a, b) => {
    expect(isNewer(a, b, YEAR)).toBe(false);
  });
  // eight digits that are no date say nothing; a year still to come is a scenario, not a version
  test.each([
    ["map_12345678", "map_01012022"],
    ["map_20231350", "map_20220101"],
    ["noise_2050", "noise_2022"],
    ["noise_01012030", "noise_01012022"],
  ])("%s and %s have no order", (a, b) => {
    expect(isNewer(a, b, YEAR)).toBe(false);
    expect(isNewer(b, a, YEAR)).toBe(false);
  });
  test("a scenario becomes a version once its year has come", () => {
    expect(isNewer("noise_2030", "noise_2022", 2030)).toBe(true);
  });
});
