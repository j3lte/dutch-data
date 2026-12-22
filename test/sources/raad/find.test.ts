import { describe, expect, test } from "bun:test";
import { perFractie } from "../../../src/sources/raad/entity.ts";
import { clock, hasAll, segmentWindow } from "../../../src/sources/raad/find.ts";

describe("perFractie", () => {
  const v = (group_name: string | undefined, option: string): Record<string, unknown> => ({ group_name, option });
  test.each([
    ["one fractie, both ways", [v("VVD", "voor"), v("VVD", "tegen"), v("VVD", "voor")], [{ fractie: "VVD", voor: 2, tegen: 1 }]],
    ["sorted by name, whatever the vote order", [v("PvdA", "voor"), v("CDA", "tegen"), v("D66", "voor")], [{ fractie: "CDA", voor: 0, tegen: 1 }, { fractie: "D66", voor: 1, tegen: 0 }, { fractie: "PvdA", voor: 1, tegen: 0 }]],
    ["other options are not counted", [v("SP", "onthouding"), v("SP", "voor")], [{ fractie: "SP", voor: 1, tegen: 0 }]],
    ["a vote without fractie", [v(undefined, "tegen")], [{ fractie: "(no fractie)", voor: 0, tegen: 1 }]],
    ["no votes", [], []],
  ])("%s", (_n, votes, expected) => {
    expect(perFractie(votes)).toEqual(expected);
  });
});

describe("hasAll", () => {
  test("every word, case and accents ignored", () => {
    expect(hasAll("Het WARMTENET van Utrecht", ["warmtenet", "utrecht"])).toBe(true);
    expect(hasAll("Het warmtenet", ["warmtenet", "utrecht"])).toBe(false);
  });
});

describe("transcript", () => {
  test.each([
    [0, "0:00:00"],
    [7.9, "0:00:07"],
    [65, "0:01:05"],
    [3599, "0:59:59"],
    [3600, "1:00:00"],
    [3723.4, "1:02:03"],
    [-5, "0:00:00"],
  ])("clock(%p) = %s", (secs, expected) => {
    expect(clock(secs)).toBe(expected);
  });

  test("a segment window is about 300 characters around the match, with ellipses where it was cut", () => {
    const text = `${"voor ".repeat(100)}de rondweg komt er ${"na ".repeat(100)}`;
    const w = segmentWindow(text, "rondweg");
    expect(w).toContain("rondweg");
    expect(w.length).toBeLessThanOrEqual(302 + 2);
    expect(w.startsWith("…")).toBe(true);
    expect(w.endsWith("…")).toBe(true);
    expect(segmentWindow("kort rondweg stuk", "rondweg")).toBe("kort rondweg stuk");
    expect(segmentWindow("alles begint hier", "onbekend")).toBe("alles begint hier");
  });
});
