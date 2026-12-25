// Which of two layer names is a newer version of the other: the live test and the point answer rest on it.
import { describe, expect, test } from "bun:test";
import { isNewer } from "../../../src/sources/overheid/kaartversie.ts";

describe("isNewer", () => {
  test.each([
    ["noise_2022", "noise_2020"],
    ["rivm_20250801_Geluid_lden_allebronnen_2022", "rivm_20220601_Geluid_lden_allebronnen_2020"],
    ["rivm_Geluid_lden_allebronnen_actueel", "rivm_20250801_Geluid_lden_allebronnen_2022"],
    ["rivm_20260101_Geluid_lden_wegverkeer_2022", "rivm_20250101_Geluid_lden_wegverkeer_2022"],
    ["groen_01062023", "groen_01122022"],
  ])("%s is newer than %s, not the other way", (newer, older) => {
    expect(isNewer(newer, older)).toBe(true);
    expect(isNewer(older, newer)).toBe(false);
  });
  test.each([
    ["noise_2022", "heat_2020"],
    ["rivm_Geluid_lden_wegverkeer_actueel", "rivm_Geluid_lden_allebronnen_2020"],
    ["soilarea", "soilarea"],
  ])("%s is no newer version of %s", (a, b) => {
    expect(isNewer(a, b)).toBe(false);
  });
});
