// The client-side engine on Dutch numbers: decimal comma, empty values, values that are not numbers.
import { describe, expect, test } from "bun:test";
import { localQuery, parseCond, type Row, type Spec } from "../../../src/sources/overheid/spec.ts";

function run(rows: readonly Row[], s: Partial<Spec>, filters: string[] = []): ReturnType<typeof localQuery> {
  const spec: Spec = { filters: [], limit: 25, ...s };
  return localQuery(rows, spec, filters.map(parseCond));
}

const rows: Row[] = [
  { g: "a", v: "12,5", w: "10" },
  { g: "a", v: "7", w: "20" },
  { g: "b", v: "1.234,56", w: "" },
  { g: "b", v: "1,234.56", w: "150" },
];

describe("aggregates read decimal commas", () => {
  test.each([
    ["sum", 19.5, 2469.12],
    ["avg", 9.75, 1234.56],
    ["min", 7, 1234.56],
    ["max", 12.5, 1234.56],
  ] as const)("%s", (fn, a, b) => {
    const r = run(rows, { group: ["g"], agg: { fn, veld: "v" }, order: { veld: "g", desc: false } });
    expect(r.rijen).toEqual([
      { g: "a", [`${fn}_v`]: a },
      { g: "b", [`${fn}_v`]: b },
    ]);
    expect(r.let).toBeUndefined();
  });

  test("'1,234' is 1.234 and '1.234' is 1.234; a column with both forms is called ambiguous", () => {
    const r = run([{ g: "a", v: "1,234" }, { g: "a", v: "1.234" }], { group: ["g"], agg: { fn: "sum", veld: "v" } });
    expect(r.rijen).toEqual([{ g: "a", sum_v: 2.468 }]);
    expect(r.let?.join(" ")).toContain("dubbelzinnig");
    expect(run([{ g: "a", v: "1.234" }], { group: ["g"], agg: { fn: "sum", veld: "v" } }).let).toBeUndefined();
  });

  test("values with a unit or a euro sign are reported, not guessed; empty values are not", () => {
    const r = run([{ g: "a", v: "€ 12" }, { g: "a", v: "3 km" }, { g: "a", v: "" }, { g: "a", v: null }, { g: "a", v: "4" }], {
      group: ["g"],
      agg: { fn: "sum", veld: "v" },
    });
    expect(r.rijen).toEqual([{ g: "a", sum_v: 4 }]);
    expect(r.let).toEqual(["2 waarden van v zijn geen getal en niet meegeteld (bv. '€ 12')"]);
  });

  test.each(["sum", "avg", "min", "max"] as const)("%s of a group without a number is null", (fn) => {
    const r = run([{ g: "a", v: "" }], { group: ["g"], agg: { fn, veld: "v" } });
    expect(r.rijen).toEqual([{ g: "a", [`${fn}_v`]: null }]);
  });
});

describe("comparisons", () => {
  const ws = (r: { rijen: Row[] }): unknown[] => r.rijen.map((x) => x.v);

  test.each(["<100", "<=100", ">0", ">=0"])("an empty or missing value never passes w%s", (op) => {
    expect(run([{ v: "e", w: "" }, { v: "n", w: null }, { v: "s", w: " " }], {}, [`w${op}`]).rijen).toEqual([]);
  });

  test("decimal-comma values compare as numbers", () => {
    expect(ws(run(rows, {}, ["v<100"]))).toEqual(["12,5", "7"]);
    expect(ws(run(rows, {}, ["v>100"]))).toEqual(["1.234,56", "1,234.56"]);
    expect(ws(run(rows, {}, ["v=12.5"]))).toEqual(["12,5"]);
  });

  test("order sorts decimal-comma values by number", () => {
    expect(ws(run(rows, { order: { veld: "v", desc: false } }))).toEqual(["7", "12,5", "1.234,56", "1,234.56"]);
  });

  test("dates and codes keep comparing as text", () => {
    expect(ws(run([{ v: "2024-02-01" }, { v: "2023-12-31" }], {}, ["v>=2024-01-01"]))).toEqual(["2024-02-01"]);
    expect(ws(run([{ v: "12E3" }], {}, ["v=12000"]))).toEqual([]);
  });
});
