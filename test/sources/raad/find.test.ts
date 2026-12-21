import { describe, expect, test } from "bun:test";
import { perFractie } from "../../../src/sources/raad/entity.ts";
import { clock, findPassages, foldAligned, hasAll, queryWords, segmentWindow } from "../../../src/sources/raad/find.ts";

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

describe("text search", () => {
  test("queryWords folds, splits and drops repeats", () => {
    expect(queryWords("  Warmtenet  ÉÉN warmtenet ")).toEqual(["warmtenet", "een"]);
    expect(queryWords('"sociale huur", Oud-West')).toEqual(["sociale", "huur", "oud", "west"]);
    expect(queryWords("!!")).toEqual([]);
    expect(queryWords("cafe\u0301")).toEqual(["cafe"]);
  });

  test("foldAligned keeps every index", () => {
    const s = "Één  Café — İstanbul\nStraße";
    expect(foldAligned(s)).toHaveLength(s.length);
    expect(foldAligned("Café")).toBe("cafe");
    expect(hasAll("Het WARMTENET van Utrecht", ["warmtenet", "utrecht"])).toBe(true);
    expect(hasAll("Het warmtenet", ["warmtenet", "utrecht"])).toBe(false);
  });

  const filler = "x ".repeat(400);

  test("a passage starts about 200 characters before the match, and the offset reads from there", () => {
    const text = `${filler}Het Warmtenet wordt uitgebreid.${filler}`;
    const r = findPassages(text, ["warmtenet"], 10);
    expect(r.passages).toHaveLength(1);
    const p = r.passages[0]!;
    expect(p.offset).toBe(filler.length + "Het ".length - 200);
    expect(p.fragment).toContain("Warmtenet");
    expect(text.slice(p.offset, p.offset + 400)).toContain("Warmtenet");
    expect(p.fragment.startsWith("…")).toBe(true);
  });

  test("diacritics and case do not matter, and the offset maps to the original text", () => {
    const text = `${"é ".repeat(300)}Café ÉÉN ${filler}`;
    const r = findPassages(text, queryWords("cafe een"), 10);
    expect(r.passages).toHaveLength(1);
    expect(text.slice(r.passages[0]!.offset).includes("Café ÉÉN")).toBe(true);
  });

  test("all words must be close together; words far apart are 'scattered'", () => {
    const apart = `warmtenet ${filler}${filler}utrecht`;
    expect(findPassages(apart, ["warmtenet", "utrecht"], 10)).toEqual({ passages: [], more: false, scattered: true });
    expect(findPassages("niets hier", ["warmtenet", "utrecht"], 10)).toEqual({ passages: [], more: false, scattered: false });
    expect(findPassages("warmtenet utrecht", ["warmtenet", "utrecht"], 10).passages).toHaveLength(1);
  });

  test("matches in one window are one passage; at most max passages and `more` says there are others", () => {
    const text = Array.from({ length: 15 }, () => `warmtenet warmtenet${filler}`).join("");
    const r = findPassages(text, ["warmtenet"], 10);
    expect(r.passages).toHaveLength(10);
    expect(r.more).toBe(true);
    const offsets = r.passages.map((p) => p.offset);
    expect(new Set(offsets).size).toBe(10);
    expect(findPassages(text, ["warmtenet"], 20)).toMatchObject({ more: false });
  });

  test("an empty word list finds nothing", () => {
    expect(findPassages("tekst", [], 10)).toEqual({ passages: [], more: false, scattered: false });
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
