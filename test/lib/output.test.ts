/** Output shaping (src/lib/output.ts): uniform rows for TOON, byte caps with a record of what was cut. */
import { describe, expect, test } from "bun:test";
import { ToolInputError } from "../../src/core/errors.ts";
import { nested, SHAPES } from "../support/nested.ts";
import { boundJson, boundRows, boundText, fittingRows, jsonSize, MAX_OUTPUT_BYTES, textWindow, uniformRows, type Cut } from "../../src/lib/output.ts";

describe("jsonSize", () => {
  test.each([
    [{ a: 1 }, 7],
    ["é", 3],
    [null, 4],
    [undefined, 4],
    [[1, 2], 5],
  ])("%j → %d", (v, want) => {
    expect(jsonSize(v)).toBe(want);
  });
});

describe("uniformRows", () => {
  test.each([
    {
      name: "missing keys → null, first-seen column order",
      rows: [{ a: 1 }, { b: 2 }],
      want: [
        { a: 1, b: null },
        { a: null, b: 2 },
      ],
    },
    {
      name: "present-but-undefined values → null",
      rows: [{ a: 1, b: undefined }, { a: 2, b: 3 }],
      want: [
        { a: 1, b: null },
        { a: 2, b: 3 },
      ],
    },
    { name: "empty", rows: [], want: [] },
  ])("$name", ({ rows, want }) => {
    const out = uniformRows(rows);
    expect(out).toEqual([...want]);
    for (const r of out) expect(Object.keys(r)).toEqual(Object.keys(want[0] ?? {}));
  });
  test("uniform rows come back as the same array; the input is never mutated", () => {
    const same = [{ a: 1 }, { a: 2 }];
    expect(uniformRows(same)).toBe(same);
    const rows: Record<string, unknown>[] = [{ a: 1 }, { b: 2 }];
    uniformRows(rows);
    expect(rows).toEqual([{ a: 1 }, { b: 2 }]);
  });

  /** 1000 rows over `width` different fields, each row holding `held` of them; an empty cell takes `size` characters of JSON. */
  const table = (width: number, held: number, size = 20): Record<string, number>[] =>
    Array.from({ length: 1000 }, (_, i) => Object.fromEntries(Array.from({ length: held }, (_, j) => [`k${(i * held + j) % width}`.padEnd(size - 8, "_"), i])));

  test.each([
    { name: "4 million characters", rows: table(200, 1), width: 200 },
    { name: "4 million characters, few fields with long names", rows: table(2, 1, 2000), width: 2 },
    { name: "a larger table with just a quarter of its cells filled", rows: table(400, 100), width: 400 },
  ])("$name: every row gets every field", ({ rows, width }) => {
    const out = uniformRows(rows);
    expect(out).not.toBe(rows);
    expect(out.every((r) => Object.keys(r).length === width)).toBe(true);
  });

  test.each([
    { name: "one field more than 4 million characters allow", rows: table(201, 1) },
    { name: "five fields with long names, a fifth of the cells filled", rows: table(5, 1, 2000) },
    { name: "a larger table with fewer cells filled", rows: table(400, 80) },
    { name: "names that JSON writes with escapes", rows: Array.from({ length: 1000 }, (_, i) => (i < 2 ? { [`${i}${'"'.repeat(1500)}`]: i } : {})) },
  ])("$name: the rows stay as they are", ({ rows }) => {
    expect(uniformRows(rows)).toBe(rows);
  });

  test("rows with very many different fields are not read to the end", () => {
    let reads = 0;
    const rows = Array.from({ length: 1000 }, (_, i) =>
      Object.defineProperty({}, `k${i}`, {
        enumerable: true,
        get: () => {
          reads++;
          return i;
        },
      }),
    );
    expect(uniformRows(rows)).toBe(rows as Record<string, unknown>[]);
    expect(reads).toBeLessThan(500);
  });
});

describe("fittingRows / boundRows", () => {
  const big = Array.from({ length: 100 }, (_, i) => ({ i, pad: "x".repeat(100) }));
  const cases: { name: string; rows: unknown[]; max: number; n: number }[] = [
    { name: "all fit", rows: [{ a: 1 }, { a: 2 }], max: 1000, n: 2 },
    { name: "cut", rows: big, max: 1000, n: 8 },
    { name: "at least one row", rows: big, max: 10, n: 1 },
    { name: "no rows", rows: [], max: 10, n: 0 },
  ];
  test.each(cases)("$name", ({ rows, max, n }) => {
    expect(fittingRows(rows, max)).toBe(n);
    const b = boundRows(rows, max);
    expect(b.rows.length).toBe(n);
    expect(b.truncated).toBe(n < rows.length);
    if (n === rows.length) expect(b.rows).toBe(rows);
  });
});

describe("boundText", () => {
  test.each([
    ["abcdef", 3, "abc", true],
    ["abc", 3, "abc", false],
    ["", 0, "", false],
  ])("%j cut at %d", (s, max, text, truncated) => {
    expect(boundText(s, max)).toEqual({ text, truncated });
  });
});

describe("boundJson", () => {
  test("small values come back unchanged", () => {
    const small = { a: [1, 2, 3] };
    const cuts: Cut[] = [];
    expect(boundJson(small, 1000, cuts)).toBe(small);
    expect(cuts).toEqual([]);
  });
  test("a long string is shortened and reported", () => {
    const cuts: Cut[] = [];
    expect(boundJson("x".repeat(100), 20, cuts, "tekst")).toBe(`${"x".repeat(12)}…`);
    expect(cuts).toEqual([{ pad: "tekst", getoond: 12, totaal: 100 }]);
  });
  test("an array is cut from the end; one oversized element is shrunk instead of dropped", () => {
    const cuts: Cut[] = [];
    const out = boundJson(["a".repeat(50), "b".repeat(50), "c".repeat(50)], 120, cuts) as string[];
    expect(out).toEqual(["a".repeat(50), "b".repeat(50)]);
    expect(cuts).toEqual([{ pad: "result", getoond: 2, totaal: 3 }]);
    const c2: Cut[] = [];
    const one = boundJson([{ list: Array.from({ length: 100 }, (_, i) => i) }], 200, c2) as { list: number[] }[];
    expect(one.length).toBe(1);
    expect(jsonSize(one)).toBeLessThanOrEqual(200);
    expect(c2.map((c) => c.pad)).toEqual(["result[0].list"]); // the array itself kept its one element
  });
  test("an object keeps its small members whole and shrinks the large ones", () => {
    const names = Array.from({ length: 2000 }, (_, i) => `dataset-${i}`);
    const cuts: Cut[] = [];
    const b = boundJson({ count: 2000, sort: "score desc", results: names }, 5000, cuts) as { count: number; sort: string; results: string[] };
    expect(jsonSize(b)).toBeLessThanOrEqual(5000);
    expect(b.count).toBe(2000);
    expect(b.sort).toBe("score desc");
    expect(b.results.length).toBeGreaterThan(100);
    expect(cuts).toEqual([{ pad: "result.results", getoond: b.results.length, totaal: 2000 }]);
  });
  test("the default cap is ~250 KB", () => {
    expect(MAX_OUTPUT_BYTES).toBe(250_000);
  });
});

describe("textWindow", () => {
  test.each([
    { name: "cuts and reports the next offset", text: "abcdef", max: 4, offset: 0, want: { tekens: 6, afgekapt: true, volgende: 4, tekst: "abcd" } },
    { name: "from an offset to the end", text: "abcdef", max: 4, offset: 4, want: { tekens: 6, vanaf: 4, afgekapt: false, tekst: "ef" } },
    { name: "fits exactly", text: "abcd", max: 4, offset: 0, want: { tekens: 4, afgekapt: false, tekst: "abcd" } },
  ])("$name", ({ text, max, offset, want }) => {
    expect(textWindow(text, max, offset)).toEqual(want);
  });
});

describe("a key named __proto__", () => {
  // JSON.parse, because `{ __proto__: … }` as a literal sets the prototype
  const parse = (json: string): Record<string, unknown>[] => JSON.parse(json) as Record<string, unknown>[];

  test("uniformRows keeps the column; a row without it, or without `constructor`, gets null", () => {
    const out = uniformRows(parse('[{"__proto__":{"x":1},"constructor":"c"},{"a":2}]'));
    expect(JSON.stringify(out)).toBe('[{"__proto__":{"x":1},"constructor":"c","a":null},{"__proto__":null,"constructor":null,"a":2}]');
    for (const r of out) expect(Object.getPrototypeOf(r)).toBe(Object.prototype);
  });

  test("boundJson keeps it when the object around it is cut", () => {
    const cuts: Cut[] = [];
    const out = boundJson(JSON.parse(`{"__proto__":{"x":1},"lang":"${"y".repeat(1000)}"}`), 200, cuts);
    expect(JSON.stringify(out)).toBe(`{"__proto__":{"x":1},"lang":"${"y".repeat(162)}…"}`);
    expect(cuts).toEqual([{ pad: "result.lang", getoond: 162, totaal: 1000 }]);
  });
});

describe("boundJson: depth limit", () => {
  test.each(SHAPES)("%s: 64 levels pass, deeper is refused", (shape) => {
    const ok = nested(shape, 64);
    expect(boundJson(ok, MAX_OUTPUT_BYTES, [])).toBe(ok);
    expect(() => boundJson(nested(shape, 65), MAX_OUTPUT_BYTES, [])).toThrow(ToolInputError);
    expect(() => boundJson(nested(shape, 20_000), MAX_OUTPUT_BYTES, [])).toThrow("very deeply nested (over 64 levels)");
  });
});
