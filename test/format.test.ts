import { describe, expect, test } from "bun:test";
import { formatResult, toPlain } from "../src/format.ts";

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
