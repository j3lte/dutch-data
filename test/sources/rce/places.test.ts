import { describe, expect, test } from "bun:test";
import { matchPlace } from "../../../src/sources/rce/places.ts";

const GEMEENTEN = ["'s-Gravenhage", "'s-Hertogenbosch", "Bergen (L)", "Bergen (NH)", "Bergen op Zoom", "Hengelo (O)", "Enschede", "Súdwest-Fryslân", "Nuenen, Gerwen en Nederwetten", "Utrecht"];
const PLACES = ["'s-Gravenhage", "'S-Gravenhage", "Hengelo", "Hengelo (Gld)", "Bergen", "Bergen (NH)", "Bergen L", "Bergen op Zoom"];

describe("matchPlace", () => {
  test.each([
    ["Enschede", ["Enschede"]],
    ["enschede ", ["Enschede"]],
    ["Den Haag", ["'s-Gravenhage"]],
    ["'s Gravenhage", ["'s-Gravenhage"]],
    ["Den Bosch", ["'s-Hertogenbosch"]],
    ["Bergen (NH)", ["Bergen (NH)"]],
    ["Bergen NH", ["Bergen (NH)"]],
    ["Bergen (NH.)", ["Bergen (NH)"]],
    ["Bergen Noord-Holland", ["Bergen (NH)"]],
    ["Bergen Limburg", ["Bergen (L)"]],
    ["Bergen (L.)", ["Bergen (L)"]],
    ["Hengelo", ["Hengelo (O)"]],
    ["gemeente Utrecht", ["Utrecht"]],
    ["Sudwest Fryslan", ["Súdwest-Fryslân"]],
    ["Nuenen", ["Nuenen, Gerwen en Nederwetten"]],
  ])("gemeente %p", (input, names) => {
    expect(matchPlace(input, GEMEENTEN)).toMatchObject({ names });
  });

  test("two of a name are ambiguous", () => {
    expect(matchPlace("Bergen", GEMEENTEN)).toEqual({ ambiguous: ["Bergen (L)", "Bergen (NH)"] });
  });

  test("an exact woonplaats wins, its namesakes are named", () => {
    expect(matchPlace("Hengelo", PLACES)).toEqual({ names: ["Hengelo"], also: ["Hengelo (Gld)"] });
    expect(matchPlace("Bergen", PLACES)).toEqual({ names: ["Bergen"], also: ["Bergen (NH)", "Bergen L"] });
  });

  test("spellings of one place are taken together", () => {
    expect(matchPlace("Den Haag", PLACES)).toEqual({ names: ["'s-Gravenhage", "'S-Gravenhage"], also: [] });
  });

  test.each<[string, readonly string[], string[]]>([
    ["Hengelo (Gld)", GEMEENTEN, ["Hengelo (O)"]],
    ["Bergen (Gld)", GEMEENTEN, ["Bergen (L)", "Bergen (NH)"]],
    ["Enschede (NH)", GEMEENTEN, ["Enschede"]],
    ["Hengelo (NH)", PLACES, ["Hengelo", "Hengelo (Gld)"]],
  ])("a province that fits no candidate is not dropped: %p", (input, all, unfit) => {
    expect(matchPlace(input, all)).toEqual({ unfit });
  });

  test.each(["Schaesberg", "", "  "])("unknown %p", (input) => {
    expect(matchPlace(input, GEMEENTEN)).toBeUndefined();
  });
});
