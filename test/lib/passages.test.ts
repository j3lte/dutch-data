import { describe, expect, test } from "bun:test";
import { findPassages, foldAligned, queryWords } from "../../src/lib/passages.ts";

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

  test("ligatures match their letters, offsets stay in the original text", () => {
    const text = `${"x ".repeat(300)}o\ufb03ci\u00eble \ufb01etsen en \ufb02at`;
    for (const words of [["officiele"], ["fietsen"], ["flat"]]) {
      const [p] = findPassages(text, words, 5).passages;
      expect(p!.fragment).toContain("\ufb01etsen");
      expect(p!.offset).toBeGreaterThan(300);
      expect(p!.offset).toBeLessThan(text.length);
    }
    expect(queryWords("\ufb01etsen")).toEqual(["fietsen"]);
    const early = `\ufb03 `.repeat(200) + "doel";
    expect(findPassages(early, ["doel"], 5).passages[0]!.offset).toBe(early.indexOf("doel") - 200);
  });
});
