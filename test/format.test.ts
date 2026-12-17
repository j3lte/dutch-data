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
