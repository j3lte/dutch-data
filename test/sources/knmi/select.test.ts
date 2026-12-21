import { describe, expect, test } from "bun:test";
import { stationCount, variablesGiven } from "../../../src/sources/knmi/select.ts";

describe("stationCount", () => {
  test.each([
    ["bij is one", { bij: "Utrecht" }, 1],
    ["none named", {}, 0],
    ["distinct", { stations: ["260", "380"] }, 2],
    ["exact duplicates", { stations: ["260", "260", "260"] }, 1],
    ["trim and fold", { stations: ["De Bilt", " de bilt ", "DE BILT"] }, 1],
    ["different ones stay", { stations: ["260", "De Bilt"] }, 2],
  ])("%s", (_n, args, n) => {
    expect(stationCount(args)).toBe(n);
  });
});

describe("variablesGiven", () => {
  test.each([
    [undefined, false],
    [[], false],
    [["", " "], false],
    [["TG"], true],
  ])("%j", (v, given) => {
    expect(variablesGiven(v)).toBe(given);
  });
});
