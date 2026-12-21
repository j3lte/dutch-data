import { describe, expect, test } from "bun:test";
import { pickByPrefix, words } from "../../src/lib/prefix-pick.ts";

const name = (s: string): string => s;
const P = ["gemeente", "provincie"] as const;

describe("words", () => {
  test.each([
    ["Gemeente 's-Hertogenbosch", "gemeente s hertogenbosch"],
    ["  Ministerie van Financiën ", "ministerie van financien"],
    ["Omgevingsdienst regio Utrecht (ODRU)", "omgevingsdienst regio utrecht odru"],
  ])("%s", (input, out) => expect(words(input)).toBe(out));
});

describe("pickByPrefix", () => {
  test("the first prefix with a match wins and the next one is reported as other", () => {
    const items = ["Provincie Utrecht", "Gemeente Utrecht", "Hogeschool Utrecht"];
    expect(pickByPrefix("utrecht", items, name, P)).toEqual({ hits: ["Gemeente Utrecht"], other: "Provincie Utrecht" });
  });
  test("a later prefix alone is picked without other", () => {
    expect(pickByPrefix("gelderland", ["Provincie Gelderland", "Gelderland Wonen"], name, P)).toEqual({ hits: ["Provincie Gelderland"] });
  });
  test("prefix order decides: provincie first picks the provincie", () => {
    const picked = pickByPrefix("utrecht", ["Gemeente Utrecht", "Provincie Utrecht"], name, ["provincie", "gemeente"]);
    expect(picked).toEqual({ hits: ["Provincie Utrecht"], other: "Gemeente Utrecht" });
  });
  test("no prefixed name: undefined (contains is not a prefix)", () => {
    expect(pickByPrefix("utrecht", ["Hogeschool Utrecht", "Gemeente Utrechtse Heuvelrug"], name, P)).toBeUndefined();
  });
  test("diacritics and quotes are ignored", () => {
    expect(pickByPrefix("s hertogenbosch", ["Gemeente ’s-Hertogenbosch"], name, P)).toEqual({ hits: ["Gemeente ’s-Hertogenbosch"] });
  });
});
