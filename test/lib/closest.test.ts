import { describe, expect, test } from "bun:test";
import { closest, fold, nearest } from "../../src/lib/closest.ts";

const LEVELS = ["nederland", "landsdeel", "regionale eenheid", "district", "basisteam", "gemeente", "wijk", "buurt"];
const INDEX = /^\d+$/;
const POLITIE_LEVELS = ["nederland", "landsdeel", "regio", "district", "basisteam", "wijk", "buurt"];

describe("fold", () => {
  test.each([
    ["Gemeente", "gemeente"],
    ["Kop/staart", "kopstaart"],
    ["'s-Hertogenbosch", "shertogenbosch"],
    ["Fryslân", "fryslan"],
    ["  A b_C9 ", "abc9"],
    ["", ""],
    ["---", ""],
  ])("%p → %p", (input, expected) => {
    expect(fold(input)).toBe(expected);
  });
});

describe("closest", () => {
  test.each([
    ["case", "Gemeente", LEVELS, ["gemeente"]],
    ["plural by prefix", "gemeenten", LEVELS, ["gemeente"]],
    ["typo", "provinsie", ["gemeente", "provincie", "landsdeel"], ["provincie"]],
    ["punctuation", "kop-staart", ["Noord", "Kop/staart", "Zuid"], ["Kop/staart"]],
    ["prefix, candidate longer", "kamerstukken", ["motie", "kamerstuk", "amendement"], ["kamerstuk"]],
    ["input is a prefix of the candidate", "regio", ["regionale eenheid", "district"], ["regionale eenheid"]],
    ["nothing near", "municipality", POLITIE_LEVELS, []],
    ["empty input", "", LEVELS, []],
    ["input without letters or digits", "//", LEVELS, []],
    ["no candidates", "gemeente", [], []],
    ["one char input does not prefix match", "g", ["gemeente"], []],
  ] as const)("%s", (_name, input, candidates, expected) => {
    expect(closest(input, candidates)).toEqual([...expected]);
  });

  test("exact beats prefix beats edit distance", () => {
    expect(closest("wijk", ["wijkagent", "wijl", "Wijk"])).toEqual(["Wijk", "wijkagent", "wijl"]);
  });

  test("within a tier the smaller distance wins, ties keep list order", () => {
    // prefix tier: length difference decides
    expect(closest("gem", ["gemeenten", "gemeente", "gemeentes"], { max: 3 })).toEqual(["gemeente", "gemeenten", "gemeentes"]);
    // edit tier: all at distance 1, list order
    expect(closest("cat", ["cut", "cot", "cab"])).toEqual(["cut", "cot", "cab"]);
  });

  test("max is respected and defaults to 3", () => {
    const many = ["a1", "a2", "a3", "a4", "a5"];
    expect(closest("a0", many)).toEqual(["a1", "a2", "a3"]);
    expect(closest("a0", many, { max: 2 })).toEqual(["a1", "a2"]);
    expect(closest("a0", many, { max: 10 })).toEqual(many);
  });

  test("the edit limit grows with the input length", () => {
    expect(closest("abcd", ["abxy"])).toEqual([]); // ≤ 4 chars: 1 edit
    expect(closest("abcd", ["abcx"])).toEqual(["abcx"]);
    expect(closest("abcdefgh", ["abxdefxh"])).toEqual(["abxdefxh"]); // ≤ 8 chars: 2 edits
    expect(closest("abcdefgh", ["xbxdefxh"])).toEqual([]);
    expect(closest("abcdefghi", ["xbxdefxhi"])).toEqual(["xbxdefxhi"]); // above: 3 edits
    expect(closest("abcdefghi", ["xbxdxfxhi"])).toEqual([]);
  });

  test("a candidate that folds to nothing is never suggested", () => {
    expect(closest("a", ["-", "b"])).toEqual(["b"]);
  });

  test("20 000 candidates are each read once per call, and the match is found", () => {
    const candidates = Array.from({ length: 20_000 }, (_, i) => `K-${i.toString(36).padStart(5, "0")}`);
    const target = candidates[12_345]!;
    let reads = 0;
    const counted = new Proxy(candidates, {
      get(list, key, self) {
        if (typeof key === "string" && INDEX.test(key)) reads++;
        return Reflect.get(list, key, self);
      },
    });
    expect(closest(target.toLowerCase().replace("-", "/"), counted)[0]).toBe(target);
    expect(reads).toBe(candidates.length);
    expect(closest(`${target.slice(0, 4)}${target.slice(5)}`, counted, { max: 1 }).length).toBe(1);
    expect(reads).toBe(2 * candidates.length);
  });
});

describe("nearest", () => {
  test("only the best group, at most two", () => {
    expect(nearest("Gemeente", LEVELS)).toEqual(["gemeente"]);
    expect(nearest("cat", ["cut", "cot", "cab"])).toEqual(["cut", "cot"]);
  });

  test("a better tier hides the worse ones", () => {
    expect(nearest("wijk", ["wijl", "wijkagent", "Wijk"])).toEqual(["Wijk"]);
  });

  test("same tier, different distance: only the nearest", () => {
    expect(nearest("gem", ["gemeenten", "gemeente"])).toEqual(["gemeente"]);
  });

  test("nothing near", () => {
    expect(nearest("municipality", POLITIE_LEVELS)).toEqual([]);
  });
});
