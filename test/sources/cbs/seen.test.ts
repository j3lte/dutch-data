/** `seenRows`: which rows of a file are written already, by their codes of the varying dimensions. */
import { describe, expect, test } from "bun:test";
import { seenRows } from "../../../src/sources/cbs/seen.ts";

type Codes = string[];

/** Every combination of the listed codes, in the order of the dimensions. */
function combinations(dims: readonly Codes[]): Codes[] {
  let out: Codes[] = [[]];
  for (const codes of dims) out = out.flatMap((row) => codes.map((c) => [...row, c]));
  return out;
}

const CASES: [string, Codes[]][] = [
  ["one dimension", [["a", "b", "c"]]],
  ["two dimensions", [["a", "b", "c"], ["x", "y"]]],
  ["three dimensions, more rows than bits in a byte", [["a", "b", "c"], ["x", "y", "z"], ["1", "2", "3", "4"]]],
  ["a code twice in a list", [["a", "a", "b"], ["x", "y"]]],
];

describe.each(CASES)("%s", (_name, dims) => {
  const keys = combinations(dims.map((d) => [...new Set(d)]));

  test("every combination once, and each of them a second time", () => {
    const add = seenRows(dims);
    expect(keys.map((k) => add(k))).toEqual(keys.map(() => true));
    expect(keys.map((k) => add(k))).toEqual(keys.map(() => false));
  });

  test("a code that is not in the list, twice", () => {
    const add = seenRows(dims);
    for (let i = 0; i < dims.length; i++) {
      const unknown = (keys[0] as Codes).with(i, "new");
      expect([add(unknown), add(unknown)]).toEqual([true, false]);
    }
    // it took no place of a listed combination
    expect(keys.every((k) => add(k))).toBe(true);
  });
});

test("no varying dimension: one row", () => {
  const add = seenRows([]);
  expect([add([]), add([])]).toEqual([true, false]);
});
