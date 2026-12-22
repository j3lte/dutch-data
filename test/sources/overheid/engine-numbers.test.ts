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

function column(values: readonly string[]): Row[] {
  return values.map((v) => ({ g: "a", v }));
}

describe("thousands marks", () => {
  test.each([
    ["two dot groups are thousands", ["1.234.567", "1000"], 1235567, false],
    ["two comma groups are thousands", ["1,234,567", "2"], 1234569, false],
    ["1,234 beside 1,234.56 is English thousands", ["1,234", "1,234.56"], 2468.56, false],
    ["whatever the order", ["1,234.56", "1,234"], 2468.56, false],
    ["a lone 1.234 is read as a decimal, with a note", ["1.234", "12.345", "987"], 1000.579, true],
    ["a lone 1,234 too", ["1,234", "2"], 3.234, true],
    ["coordinates", ["52.123", "4.89"], 57.013, false],
  ] as const)("sum: %s", (_name, values, want, noted) => {
    const r = run(column(values), { agg: { fn: "sum", veld: "v" } });
    expect(r.rijen[0]!.sum_v).toBeCloseTo(want, 6);
    expect(r.let?.join(" ").includes("dubbelzinnig") ?? false).toBe(noted);
  });

  test("min and max of English thousands", () => {
    const rows = column(["1,234", "1,234.56", "2,000"]);
    expect(run(rows, { agg: { fn: "min", veld: "v" } }).rijen).toEqual([{ min_v: 1234 }]);
    expect(run(rows, { agg: { fn: "max", veld: "v" } }).rijen).toEqual([{ max_v: 2000 }]);
  });

  test.each([
    ["filter", {}, ["v>1000"], ["1.234.567", "5000"]],
    ["count", { count: true }, ["v>1000"], []],
    ["order", { order: { veld: "v", desc: true } }, [], ["1.234.567", "5000", "1.234"]],
    ["grouped order", { group: ["v"], order: { veld: "v", desc: true } }, [], ["1.234.567", "5000", "1.234"]],
  ] as const)("%s: thousands count, a lone 1.234 gets a note", (_name, s, filters, want) => {
    const r = run(column(["1.234.567", "1.234", "5000"]), s, [...filters]);
    expect(r.rijen.map((x) => x.v)).toEqual([...want]);
    expect(r.let?.join(" ")).toContain("dubbelzinnig");
  });

  test("a text filter on a lone value gets no note", () => {
    expect(run(column(["1.234"]), {}, ["g=a"]).let).toBeUndefined();
  });
});

describe("codes compare as text", () => {
  test.each([
    ["leading zero", ["0363", "363"], "v=363", ["363"]],
    ["leading zero in the value", ["0363", "363"], "v=0363", ["0363"]],
    ["leading zero, not equal", ["0363", "363"], "v!=363", ["0363"]],
    ["phone number", ["0612345678", "612345678"], "v=0612345678", ["0612345678"]],
    ["18 digits", ["123456789012345678", "123456789012345679"], "v=123456789012345678", ["123456789012345678"]],
    ["a list", ["1,2", "1,20"], "v=1,2", ["1,2"]],
    ["decimal comma against a dot", ["12,5", "12,50"], "v=12.5", ["12,5", "12,50"]],
    ["a dot value against a comma filter", ["12.5", "13"], "v=12,5", ["12.5"]],
    ["English against Dutch", ["1,234.5"], "v=1.234,5", ["1,234.5"]],
  ] as const)("%s", (_name, values, filter, want) => {
    expect(run(column(values), {}, [filter]).rijen.map((x) => x.v)).toEqual([...want]);
  });
});

describe("cells that are no number", () => {
  test.each(["<1000", "<=1000", ">1", ">=1"])("a cell without a digit never passes v%s", (op) => {
    expect(run(column(["onbekend", "n.v.t.", "-", "zzz"]), {}, [`v${op}`]).rijen).toEqual([]);
  });

  test("dates still compare", () => {
    expect(run(column(["2024-02-01", "2023-01-01"]), {}, ["v>=2024-01-01"]).rijen.map((x) => x.v)).toEqual(["2024-02-01"]);
  });

  test("a blank cell is not 0", () => {
    const r = run(column([" ", "\t", "5"]), { agg: { fn: "avg", veld: "v" } });
    expect(r.rijen).toEqual([{ avg_v: 5 }]);
    expect(r.let).toBeUndefined();
  });
});

describe("min and max of ISO dates", () => {
  const dates = column(["2024-01-02", "2023-01-02", "2025-03-01T10:00:00Z", ""]);

  test.each([
    ["min", "2023-01-02"],
    ["max", "2025-03-01T10:00:00Z"],
  ] as const)("%s", (fn, want) => {
    const r = run(dates, { agg: { fn, veld: "v" } });
    expect(r.rijen).toEqual([{ [`${fn}_v`]: want }]);
    expect(r.let).toBeUndefined();
  });

  test("dates mixed with numbers are reported", () => {
    const r = run(column(["2024-01-02", "7"]), { agg: { fn: "max", veld: "v" } });
    expect(r.rijen).toEqual([{ max_v: 7 }]);
    expect(r.let?.join(" ")).toContain("datums");
  });

  test("a sum does not add dates", () => {
    expect(run(dates, { agg: { fn: "sum", veld: "v" } }).rijen).toEqual([{ sum_v: null }]);
  });
});

describe("the decimal mark a column proves", () => {
  test.each([
    ["comma, by 1.234,56", ["1.234", "1.234,56"], 2468.56, false],
    ["comma, by 987,50", ["1.234", "987,50"], 2221.5, false],
    ["comma, by 1.234.567", ["1.234", "1.234.567"], 1235801, false],
    ["comma leaves 1,234 a decimal", ["1,234", "12,5"], 13.734, false],
    ["dot, by 4.89", ["1,234", "4.89"], 1238.89, false],
    ["dot, by 52.1234", ["1,234", "52.1234"], 1286.1234, false],
    ["dot, by 0.500", ["1,234", "0.500"], 1234.5, false],
    ["dot, by 1234.567", ["1,234", "1234.567"], 2468.567, false],
    ["dot, by 1,234,567", ["1,234", "1,234,567"], 1235801, false],
    ["both proven: decimal, noted", ["1.234", "4.89", "12,5"], 18.624, true],
    ["none proven: decimal, noted", ["1.234", "987"], 988.234, true],
  ] as const)("%s", (_name, values, want, noted) => {
    const r = run(column(values), { agg: { fn: "sum", veld: "v" } });
    expect(r.rijen[0]!.sum_v).toBeCloseTo(want, 6);
    expect(r.let?.join(" ").includes("dubbelzinnig") ?? false).toBe(noted);
  });

  test.each([
    ["the column confirms the decimal reading", ["1.234", "4.89"], false],
    ["the column says it is a thousand", ["1.234", "4,89"], true],
  ] as const)("in an order: %s", (_name, values, noted) => {
    const r = run(column(values), { order: { veld: "v", desc: false } });
    expect(r.let?.join(" ").includes("dubbelzinnig") ?? false).toBe(noted);
  });
});
