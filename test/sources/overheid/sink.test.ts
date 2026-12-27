import { describe, expect, test } from "bun:test";
import { createSink, parseCond, project, sortRows, type Row, type Spec } from "../../../src/sources/overheid/spec.ts";

function spec(x: Partial<Spec>): Spec {
  return { filters: [], limit: 25, ...x };
}

function run(rows: readonly Row[], s: Spec, filters: string[] = []): { rijen: Row[]; totaal: number } {
  const sink = createSink(s, filters.map((f) => parseCond(f)));
  for (const r of rows) sink.add(r);
  return sink.result();
}

const rows: Row[] = [
  { id: "a", n: "5", land: "Zweden", jaar: "2025" },
  { id: "b", n: "9", land: "Aruba", jaar: "2025" },
  { id: "c", n: "5", land: "Ierland", jaar: "2024" },
  { id: "d", n: "10", land: "Aruba", jaar: "2025" },
  { id: "e", n: "5", land: "Zweden", jaar: "2025" },
  { id: "f", n: "9", land: "Ärland", jaar: "2025" },
  { id: "g", n: "", land: "Aruba", jaar: "2025" },
];
const ids = (r: { rijen: Row[] }): unknown[] => r.rijen.map((x) => x.id);

describe("sink characterisation (today's output)", () => {
  test("count matches", () => {
    expect(run(rows, spec({ count: true }), ["jaar=2025"]).totaal).toBe(6);
  });
  test("order asc / desc with ties keep input order", () => {
    expect(ids(run(rows, spec({ order: { veld: "n", desc: false } })))).toEqual(["g", "a", "c", "e", "b", "f", "d"]);
    expect(ids(run(rows, spec({ order: { veld: "n", desc: true } })))).toEqual(["d", "b", "f", "a", "c", "e", "g"]);
  });
  test("order with offset and limit", () => {
    expect(ids(run(rows, spec({ order: { veld: "n", desc: false }, offset: 2, limit: 3 })))).toEqual(["c", "e", "b"]);
    expect(ids(run(rows, spec({ order: { veld: "n", desc: true }, offset: 1, limit: 2 })))).toEqual(["b", "f"]);
  });
  test("order by text uses the Dutch collator", () => {
    expect(ids(run(rows, spec({ order: { veld: "land", desc: false }, limit: 7 })))).toEqual(["f", "b", "d", "g", "c", "a", "e"]);
  });
  test("order + select projects after ordering on a column select drops", () => {
    const r = run(rows, spec({ order: { veld: "n", desc: true }, select: ["id", "land"], offset: 1, limit: 2 }));
    expect(r.rijen).toEqual([
      { id: "b", land: "Aruba" },
      { id: "f", land: "Ärland" },
    ]);
    expect(r.totaal).toBe(7);
  });
  test("no order, select, offset", () => {
    expect(run(rows, spec({ select: ["id", "n"], offset: 1, limit: 2 })).rijen).toEqual([
      { id: "b", n: "9" },
      { id: "c", n: "5" },
    ]);
  });
});

describe("sink keeps only what the answer needs", () => {
  test("count keeps no rows", () => {
    const sink = createSink(spec({ count: true }), []);
    for (const r of rows) sink.add(r);
    expect(sink.retained()).toBe(0);
    expect(sink.result().totaal).toBe(7);
  });
  test("order keeps at most offset + limit rows", () => {
    const big = Array.from({ length: 1000 }, (_, i) => ({ id: i, n: String((i * 7919) % 101) }));
    const sink = createSink(spec({ order: { veld: "n", desc: false }, offset: 3, limit: 4 }), []);
    let peak = 0;
    for (const r of big) {
      sink.add(r);
      peak = Math.max(peak, sink.retained());
    }
    expect(peak).toBeLessThanOrEqual(7);
    expect(sink.result().totaal).toBe(1000);
    expect(sink.result().rijen).toHaveLength(4);
  });
  test("order keeps projected rows only", () => {
    const wide = [{ id: 1, n: "2", pad: "x" }, { id: 2, n: "1", pad: "y" }];
    const r = run(wide, spec({ order: { veld: "n", desc: false }, select: ["id"] }));
    expect(r.rijen).toEqual([{ id: 2 }, { id: 1 }]);
    expect(Object.keys(r.rijen[0] as Row)).toEqual(["id"]);
  });
  test("ties: same rows in the same order as a full stable sort, for random data", () => {
    let seed = 12345;
    const rnd = (): number => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const words = ["aap", "Aap", "ärger", "beer", "Zebra", "zebra", "ijs", "IJs"];
    for (let round = 0; round < 60; round++) {
      const data = Array.from({ length: 40 + Math.floor(rnd() * 80) }, (_, i) => ({
        id: i,
        n: String(Math.floor(rnd() * 6)),
        t: words[Math.floor(rnd() * words.length)],
      }));
      const veld = round % 2 ? "n" : "t";
      const desc = round % 3 === 0;
      const offset = Math.floor(rnd() * 10);
      const limit = 1 + Math.floor(rnd() * 15);
      const want = sortRows(data, { veld, desc }).slice(offset, offset + limit);
      const got = run(data, spec({ order: { veld, desc }, offset, limit }));
      expect(got.rijen).toEqual(want);
      const sel = run(data, spec({ order: { veld, desc }, offset, limit, select: ["id"] }));
      expect(sel.rijen).toEqual(want.map((r) => project(r, ["id"])));
    }
  });
  test("group + count and group + order are unchanged", () => {
    expect(run(rows, spec({ group: ["land"], count: true })).rijen).toEqual([
      { land: "Aruba", aantal: 3 },
      { land: "Zweden", aantal: 2 },
      { land: "Ierland", aantal: 1 },
      { land: "Ärland", aantal: 1 },
    ]);
    expect(run(rows, spec({ group: ["jaar"], agg: { fn: "sum", veld: "n" }, order: { veld: "jaar", desc: false } })).rijen).toEqual([
      { jaar: "2024", sum_n: 5 },
      { jaar: "2025", sum_n: 38 },
    ]);
  });
});

describe("a column named __proto__", () => {
  // JSON.parse, because `{ __proto__: … }` as a literal sets the prototype
  const parse = (json: string): Row[] => JSON.parse(json) as Row[];
  const data = parse('[{"__proto__":{"x":1},"id":"a"},{"__proto__":{"x":1},"id":"b"},{"id":"c"}]');

  test("project keeps it, null when a row lacks it", () => {
    expect(JSON.stringify(data.map((r) => project(r, ["__proto__", "constructor"])))).toBe(
      '[{"__proto__":{"x":1},"constructor":null},{"__proto__":{"x":1},"constructor":null},{"__proto__":null,"constructor":null}]',
    );
  });

  test("grouping by it", () => {
    expect(JSON.stringify(run(data, spec({ group: ["__proto__"] })).rijen)).toBe('[{"__proto__":{"x":1},"aantal":2},{"__proto__":null,"aantal":1}]');
  });

  test("grouping by `constructor`, which a later row lacks", () => {
    expect(JSON.stringify(run(parse('[{"constructor":"a"},{}]'), spec({ group: ["constructor"] })).rijen)).toBe('[{"constructor":"a","aantal":1},{"constructor":null,"aantal":1}]');
  });

  // OGC API and WFS leave an empty field out of a feature
  const features = parse('[{"n":1,"constructor":"Bouw A","__proto__":"x"},{"n":2},{"n":3,"constructor":"Alfa","__proto__":"zz"}]');
  const ns = (s: Partial<Spec>, filters: string[] = []): unknown[] => run(features, spec(s), filters).rijen.map((r) => r.n);

  test.each<[string, number[]]>([
    ["constructor~object", []],
    ["constructor>c", []],
    ["constructor!=", [1, 3]],
    ["constructor=", [2]],
    ["__proto__~{", []],
    ["__proto__=", [2]],
    ["__proto__=zz", [3]],
  ])("filter %s on a feature without the field", (filter, expected) => {
    expect(ns({}, [filter])).toEqual(expected);
  });

  test("ordering puts a feature without the field first", () => {
    expect(ns({ order: { veld: "constructor", desc: false } })).toEqual([2, 3, 1]);
    expect(ns({ order: { veld: "__proto__", desc: false } })).toEqual([2, 1, 3]);
  });

  test("an aggregate skips a feature without the field", () => {
    const r = run(parse('[{"constructor":4},{},{"constructor":2}]'), spec({ group: [], agg: { fn: "sum", veld: "constructor" } }));
    expect(r).toEqual({ rijen: [{ sum_constructor: 6 }], totaal: 3 });
  });
});
