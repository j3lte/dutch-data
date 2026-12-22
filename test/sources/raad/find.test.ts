import { describe, expect, test } from "bun:test";
import { perFractie } from "../../../src/sources/raad/entity.ts";
import { allWordMoments, anyWordMoments, clock, excerpt, segmentWindow } from "../../../src/sources/raad/find.ts";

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

describe("moments", () => {
  const spoken = (...texts: string[]) => texts.map((t) => ({ opname: "a", t }));

  test("every word, case ignored, in one segment or a few neighbouring ones, without overlap", () => {
    expect(allWordMoments(spoken("Het WARMTENET van Utrecht"), ["warmtenet", "utrecht"])).toHaveLength(1);
    expect(allWordMoments(spoken("Het warmtenet"), ["warmtenet", "utrecht"])).toEqual([]);
    const s = spoken("x", "warmtenet utrecht", "utrecht", "warmtenet");
    expect(allWordMoments(s, ["warmtenet", "utrecht"]).map((m) => m.text)).toEqual(["warmtenet utrecht", "utrecht warmtenet"]);
  });

  test("any word, the segments with most words first", () => {
    const s = spoken("utrecht", "niets", "warmtenet in Utrecht");
    expect(anyWordMoments(s, ["warmtenet", "utrecht"]).map((m) => [m.text, m.words])).toEqual([["warmtenet in Utrecht", ["warmtenet", "utrecht"]], ["utrecht", ["utrecht"]]]);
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

describe("words that say little", () => {
  const spoken = (...texts: string[]) => texts.map((t) => ({ opname: "a", t }));
  // "de" in every segment, "weg" in three, "das" in one
  const meeting = spoken("de weg", "de a", "de weg", "de b", "de c", "de d", "de weg e", "de f", "de g", "de das");

  test("a word in most segments picks no moment, and the rarest word ranks first", () => {
    expect(anyWordMoments(meeting, ["de", "weg", "das"]).map((m) => m.text)).toEqual(["de das", "de weg", "de weg", "de weg e"]);
    expect(anyWordMoments(meeting, ["de", "weg", "das"])[0]?.words[0]).toBe("das");
  });

  test("a common word still counts when no rarer word occurs at all", () => {
    expect(anyWordMoments(meeting, ["de", "windmolens"])).toHaveLength(10);
  });

  test("when every word says little, they all count", () => {
    expect(anyWordMoments(meeting, ["de"])).toHaveLength(10);
  });

  test("an all-word moment lists its rarest word first", () => {
    const long = spoken(...meeting.map((m) => m.t), "de das en weg");
    expect(allWordMoments(long, ["de", "weg", "das"]).at(-1)?.words).toEqual(["das", "weg", "de"]);
  });

  test("the excerpt is around the rarest word, with a second window for a word further off", () => {
    const text = `de start ${"x ".repeat(400)}de rondweg ${"y ".repeat(400)}de das hier ${"z ".repeat(200)}`;
    const out = excerpt(text, ["das", "rondweg", "de"]);
    expect(out).toContain("de das hier");
    expect(out).toContain("de rondweg");
    expect(out.indexOf("rondweg")).toBeLessThan(out.indexOf("das"));
    expect(out).not.toContain("de start");
    expect(out.length).toBeLessThanOrEqual(610);
  });

  test("more of the words outranks one somewhat rarer word", () => {
    // das in one segment; kerk, brug and park in two each
    const many = spoken("das", "kerk brug park", "kerk", "brug", "park", "x", "x", "x", "x", "x", "x", "x");
    expect(anyWordMoments(many, ["das", "kerk", "brug", "park"]).map((m) => m.text)).toEqual(["kerk brug park", "das", "kerk", "brug", "park"]);
  });

  test("two windows that overlap become one: nothing is said twice", () => {
    const text = `${"x ".repeat(300)}rondweg ${"y ".repeat(110)}das ${"z ".repeat(300)}`;
    const out = excerpt(text, ["das", "rondweg"]);
    expect(out.match(/rondweg/g)).toHaveLength(1);
    expect(out.match(/das/g)).toHaveLength(1);
    expect(out.match(/…/g)).toHaveLength(2);
    expect(out.length).toBeLessThanOrEqual(602);
  });
});
