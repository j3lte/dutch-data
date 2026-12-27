import { describe, expect, test } from "bun:test";
import { encode } from "@toon-format/toon";
import { ToolInputError } from "../src/core/errors.ts";
import { formatResult, toPlain, type Format } from "../src/format.ts";
import { nested, SHAPES } from "./support/nested.ts";

describe("toPlain", () => {
  test.each<[string, unknown, unknown]>([
    ["strings, booleans and null pass", ["a", true, null], ["a", true, null]],
    ["non-finite numbers become null", [1.5, Number.POSITIVE_INFINITY, Number.NaN], [1.5, null, null]],
    ["a safe bigint becomes a number", 42n, 42],
    ["an unsafe bigint becomes a string", 2n ** 64n, "18446744073709551616"],
    ["undefined and functions in arrays become null", [undefined, () => 1, 2], [null, null, 2]],
    ["undefined, function and symbol values drop out of objects", { a: undefined, b: () => 1, c: Symbol("x"), d: 0 }, { d: 0 }],
    ["toJSON is applied, also nested", { when: new Date(0), x: { toJSON: () => ({ y: undefined, z: 1 }) } }, { when: "1970-01-01T00:00:00.000Z", x: { z: 1 } }],
    ["inherited keys drop out", Object.assign(Object.create({ inherited: 1 }) as object, { own: 2 }), { own: 2 }],
    ["nested arrays and objects", { rows: [{ a: [1, { b: undefined }] }] }, { rows: [{ a: [1, {}] }] }],
  ])("%s", (_, value, expected) => {
    expect(toPlain(value)).toEqual(expected);
  });

  test("top-level undefined and symbols pass through unchanged", () => {
    expect(toPlain(undefined)).toBeUndefined();
    const s = Symbol("s");
    expect(toPlain(s)).toBe(s);
  });
});

describe("formatResult", () => {
  test("TOON moves long multi-line texts below the structure", () => {
    const tekst = `Paragraaf 1\n${"x".repeat(250)}\nParagraaf 2`;
    const out = formatResult({ tabel: "85458NED", tekst, kort: "a\nb" }, "toon");
    expect(out).toBe(`tabel: 85458NED\ntekst: "<text below: tekst>"\nkort: "a\\nb"\n\n--- tekst ---\n${tekst}`);
  });

  test("ndjson writes one line per element", () => {
    expect(formatResult([{ a: 1 }, { a: 2 }], "ndjson")).toBe('{"a":1}\n{"a":2}');
  });
});

describe("formatResult TOON: unpaired surrogates", () => {
  const long = "x".repeat(250);

  test.each<[string, unknown, string]>([
    ["a lone high half in a value", { a: "x\ud83d" }, "a: x\ufffd"],
    ["a lone low half in a value", { a: "\ude00y" }, "a: \ufffdy"],
    ["a root string", "x\ud83d", "x\ufffd"],
    ["a real emoji in key and value stays", { "k\ud83d\ude00": "v\ud83d\ude00" }, '"k\ud83d\ude00": v\ud83d\ude00'],
    ["a broken key, order kept", { b: 1, "k\ud83d": 2, a: 3 }, 'b: 1\n"k\ufffd": 2\na: 3'],
    [
      "a broken cell and column name in a nested row table",
      { a: { rows: [{ "n\ud83d": "c\ude00", m: 1 }, { "n\ud83d": "d", m: 2 }] } },
      'a:\n  rows[2]{"n\ufffd",m}:\n    c\ufffd,1\n    d,2',
    ],
    ["a long text", { tekst: `${long}\n\ud83d` }, `tekst: "<text below: tekst>"\n\n--- tekst ---\n${long}\n\ufffd`],
    [
      "a long text below a broken key",
      { "a\ud83d": { t: `${long}\n\ude00` } },
      `"a\ufffd":\n  t: "<text below: a\ufffd.t>"\n\n--- a\ufffd.t ---\n${long}\n\ufffd`,
    ],
    [
      "clashing keys, also with a well-formed one that comes later",
      { b: 1, "k\ud83d": 2, "k\ude00": 3, "k\ufffd (2)": 4, a: 5 },
      'b: 1\n"k\ufffd": 2\n"k\ufffd (3)": 3\n"k\ufffd (2)": 4\na: 5',
    ],
    [
      "clashing keys are numbered per object",
      { "a\ud83d": 1, "a\ude00": 2, "b\ud83d": 3, "b\ude00": 4 },
      '"a\ufffd": 1\n"a\ufffd (2)": 2\n"b\ufffd": 3\n"b\ufffd (3)": 4',
    ],
    ["a well-formed key is never renamed", { "k\ud83d": 1, "k\ufffd": 2 }, '"k\ufffd (2)": 1\n"k\ufffd": 2'],
  ])("%s", (_, value, expected) => {
    expect(formatResult(value, "toon")).toBe(expected);
  });

  test("json, pretty and ndjson give what JSON.stringify gives", () => {
    const row = { "k\ud83d": "v\ude00" };
    expect(formatResult(row, "json")).toBe(JSON.stringify(row));
    expect(formatResult(row, "pretty")).toBe(JSON.stringify(row, null, 2));
    expect(formatResult([row, "\ud83d"], "ndjson")).toBe(`${JSON.stringify(row)}\n${JSON.stringify("\ud83d")}`);
  });
});

describe("formatResult: a key named __proto__", () => {
  // JSON.parse, because `{ __proto__: … }` as a literal sets the prototype
  test.each<[string, string, string]>([
    ["an object", '{"a":1,"__proto__":{"x":1},"b":2}', "a: 1\n__proto__:\n  x: 1\nb: 2"],
    ["an array", '{"a":1,"__proto__":[1,2],"b":2}', "a: 1\n__proto__[2]: 1,2\nb: 2"],
    ["a string", '{"a":1,"__proto__":"x","b":2}', "a: 1\n__proto__: x\nb: 2"],
    ["null", '{"a":1,"__proto__":null,"b":2}', "a: 1\n__proto__: null\nb: 2"],
    ["a table column", '{"rows":[{"id":1,"__proto__":"x"},{"id":2,"__proto__":"y"}]}', "rows[2]{id,__proto__}:\n  1,x\n  2,y"],
    ["next to a broken key", '{"__proto__":{"x":1},"k\\ud83d":2}', '__proto__:\n  x: 1\n"k\ufffd": 2'],
  ])("%s", (_, json, toon) => {
    const value = JSON.parse(json) as unknown;
    expect(formatResult(value, "toon")).toBe(toon);
    expect(formatResult(value, "json")).toBe(json);
    expect(formatResult(value, "pretty")).toBe(JSON.stringify(value, null, 2));
    expect(formatResult(value, "ndjson")).toBe(json);
    expect(formatResult([value], "ndjson")).toBe(json);
  });

  test("a long multi-line text under it moves below the structure", () => {
    const tekst = `Paragraaf 1\n${"x".repeat(250)}`;
    const value = JSON.parse(JSON.stringify({ a: 1 }).replace("}", `,"__proto__":${JSON.stringify(tekst)}}`)) as unknown;
    expect(formatResult(value, "toon")).toBe(`a: 1\n__proto__: "<text below: __proto__>"\n\n--- __proto__ ---\n${tekst}`);
  });

  test("toPlain keeps it as an own key of a plain object", () => {
    const out = toPlain(JSON.parse('{"a":1,"__proto__":{"x":1},"b":2}')) as object;
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.entries(out)).toEqual([
      ["a", 1],
      ["__proto__", { x: 1 }],
      ["b", 2],
    ]);
  });
});

describe("formatResult: depth limit", () => {
  const FORMATS: Format[] = ["toon", "json", "pretty", "ndjson"];
  const PLAIN: Record<Format, (v: unknown) => string> = {
    toon: (v) => encode(v),
    json: (v) => JSON.stringify(v),
    pretty: (v) => JSON.stringify(v, null, 2),
    ndjson: (v) => (Array.isArray(v) ? v.map((x) => JSON.stringify(x)).join("\n") : JSON.stringify(v)),
  };

  describe.each(SHAPES)("%s", (shape) => {
    test.each(FORMATS)("%s: 64 levels are unchanged, 65 are refused", (format) => {
      const ok = nested(shape, 64);
      expect(formatResult(ok, format)).toBe(PLAIN[format](ok));
      expect(() => formatResult(nested(shape, 65), format)).toThrow(ToolInputError);
    });

    test("a value nested far deeper gives the same error", () => {
      expect(() => formatResult(nested(shape, 2_000), "json")).toThrow("very deeply nested (over 64 levels)");
    });
  });

  test("a toJSON result counts at the level of the value it replaces", () => {
    const wrap = (inner: unknown) => ({ toJSON: () => inner });
    expect(toPlain(wrap(nested("arrays", 64)))).toEqual(nested("arrays", 64));
    expect(() => toPlain(wrap(nested("arrays", 65)))).toThrow(ToolInputError);
  });
});

/** `value` below `levels` objects. */
function below(value: unknown, levels: number): unknown {
  let v = value;
  for (let i = 0; i < levels; i++) v = { a: v };
  return v;
}

describe("formatResult: size of the layout", () => {
  const TOO_LARGE = "the result is too large to show";
  const list = Array.from({ length: 50_000 }, (_, i) => i % 10);
  const deep = below(list, 60);

  test.each<Format>(["toon", "pretty"])("%s: a wide list deep in objects is refused", (format) => {
    expect(() => formatResult(deep, format)).toThrow(ToolInputError);
    expect(() => formatResult(deep, format)).toThrow(TOO_LARGE);
  });

  test("json and ndjson write no layout and take it", () => {
    expect(formatResult(deep, "json")).toBe(JSON.stringify(deep));
    expect(formatResult(deep, "ndjson")).toBe(JSON.stringify(deep));
  });

  test("the same list at the root is unchanged", () => {
    expect(formatResult(list, "toon")).toBe(encode(list));
    expect(formatResult(list, "pretty")).toBe(JSON.stringify(list, null, 2));
  });

  test("toon: long texts below a long key count their paths", () => {
    const value = { ["k".repeat(2_000)]: Array.from({ length: 1_100 }, () => `a\n${"x".repeat(200)}`) };
    expect(() => formatResult(value, "toon")).toThrow(TOO_LARGE);
    expect(formatResult(value, "pretty")).toBe(JSON.stringify(value, null, 2));
  });

  test("toon: a path counts as the marker writes it, escaped", () => {
    // under the limit when the path counts twice as is, over it when the marker's escapes count too
    const value = { ['"'.repeat(1_000)]: Array.from({ length: 1_500 }, () => `a\n${"x".repeat(200)}`) };
    expect(() => formatResult(value, "toon")).toThrow(TOO_LARGE);
  });

  // a list of one-digit numbers at level L holds 5 characters an item and lays out 2 * L of them
  function digits(length: number, level: number): unknown {
    return below(Array.from({ length }, () => 7), level - 1);
  }

  test("pretty: over the floor, a layout under 8 times the data passes and one over it is refused", () => {
    const ok = digits(120_000, 19);
    expect(formatResult(ok, "pretty")).toBe(JSON.stringify(ok, null, 2));
    expect(() => formatResult(digits(120_000, 21), "pretty")).toThrow(TOO_LARGE);
  });

  test("pretty: a layout just under 4 million passes whatever its growth, just over it does not", () => {
    const ok = digits(49_900, 40);
    expect(formatResult(ok, "pretty")).toBe(JSON.stringify(ok, null, 2));
    expect(() => formatResult(digits(50_100, 40), "pretty")).toThrow(TOO_LARGE);
  });

  /** A search reply around GeoJSON, as a raw query gives it. */
  function reply(geometry: (polygons: unknown) => unknown): unknown {
    const ring = Array.from({ length: 1_000 }, (_, i) => [52.123456 + i / 1e6, 52.123456 - i / 1e6].map((n) => Number(n.toFixed(6))));
    const feature = { type: "Feature", geometry: geometry([[ring]]), properties: {} };
    const geojson = { type: "FeatureCollection", features: Array.from({ length: 60 }, () => feature) };
    return { response: { result: { records: [{ geojson }] } } };
  }
  const multi = (coordinates: unknown): unknown => ({ type: "MultiPolygon", coordinates });

  test.each<[string, unknown]>([
    ["a MultiPolygon", reply(multi)],
    ["a GeometryCollection", reply((c) => ({ type: "GeometryCollection", geometries: [multi(c)] }))],
  ])("GeoJSON inside a reply is unchanged: %s", (_, value) => {
    expect(formatResult(value, "toon")).toBe(encode(value));
    expect(formatResult(value, "pretty")).toBe(JSON.stringify(value, null, 2));
  });

  test("toPlain has no size limit", () => {
    expect(toPlain(deep)).toEqual(deep);
  });

  // below some objects, so the layout is over the floor and the growth rule decides
  const table = below({ rows: Array.from({ length: 30_000 }, (_, id) => ({ id, naam: "x".repeat(40) })) }, 20);
  const pairs = Array.from({ length: 1000 }, (_, i) => [4.5 + i / 1e5, 52 + i / 1e5]);
  const map = {
    type: "FeatureCollection",
    features: Array.from({ length: 100 }, () => ({ type: "Feature", geometry: { type: "MultiPolygon", coordinates: [[pairs]] }, properties: {} })),
  };

  test.each<[string, unknown]>([
    ["a large table below some objects", table],
    ["a large MultiPolygon FeatureCollection", map],
  ])("%s is unchanged", (_, value) => {
    expect(formatResult(value, "toon")).toBe(encode(value));
    expect(formatResult(value, "pretty")).toBe(JSON.stringify(value, null, 2));
  });
});
