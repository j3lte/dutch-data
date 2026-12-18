import { describe, expect, test } from "bun:test";
import { argLengthError, codePoints, DEFAULT_MAX_ARG_LENGTH, findOverlong } from "../../src/core/arg-length.ts";

const MAX = DEFAULT_MAX_ARG_LENGTH;
const long = (n: number, c = "a") => c.repeat(n);

describe("codePoints", () => {
  test.each([
    ["", 0],
    ["abc", 3],
    ["héé", 3],
    ["😀", 1], // one code point, two UTF-16 units
    ["a😀b😀", 4],
    ["\ud800", 1], // a lone surrogate counts once
  ])("%p has %p code points", (s, n) => {
    expect(codePoints(s)).toBe(n);
  });
});

describe("findOverlong", () => {
  test("the default limit is 2000", () => {
    expect(MAX).toBe(2000);
  });

  test("strings at the limit pass, one over fails with the argument, its length and the limit", () => {
    expect(findOverlong({ query: long(MAX) })).toBeUndefined();
    expect(findOverlong({ query: long(MAX + 1) })).toEqual({ path: "query", length: MAX + 1, max: MAX, key: false });
  });

  test("non-strings and empty input pass", () => {
    expect(findOverlong({})).toBeUndefined();
    expect(findOverlong(undefined)).toBeUndefined();
    expect(findOverlong(null)).toBeUndefined();
    expect(findOverlong({ n: 1, b: true, x: null, list: [1, 2] })).toBeUndefined();
  });

  test("length counts code points, not UTF-16 units", () => {
    expect(findOverlong({ q: long(MAX, "😀") })).toBeUndefined();
    expect(findOverlong({ q: long(MAX + 1, "😀") })).toEqual({ path: "q", length: MAX + 1, max: MAX, key: false });
  });

  test("strings inside arrays: the path names the index", () => {
    expect(findOverlong({ ecli: ["ECLI:NL:HR:2024:1", long(MAX + 5)] })).toEqual({ path: "ecli.1", length: MAX + 5, max: MAX, key: false });
  });

  test("strings inside nested objects and arrays", () => {
    const input = { params: { a: [{ b: "ok" }, { c: ["x", long(MAX + 1)] }] } };
    expect(findOverlong(input)).toEqual({ path: "params.a.1.c.1", length: MAX + 1, max: MAX, key: false });
  });

  test("object keys are checked too, nested and at the top", () => {
    expect(findOverlong({ filters: { [long(MAX + 1)]: "3000" } })).toEqual({ path: "filters", length: MAX + 1, max: MAX, key: true });
    expect(findOverlong({ [long(MAX + 2)]: 1 })).toEqual({ path: "input", length: MAX + 2, max: MAX, key: true });
  });

  test("a per-argument limit applies to every string under that argument, values and keys", () => {
    const limits = { filter: 4000, params: 6000 };
    expect(findOverlong({ filter: long(4000) }, limits)).toBeUndefined();
    expect(findOverlong({ filter: long(4001) }, limits)).toEqual({ path: "filter", length: 4001, max: 4000, key: false });
    expect(findOverlong({ params: { $filter: long(6000) } }, limits)).toBeUndefined();
    expect(findOverlong({ params: { [long(6001)]: "x" } }, limits)).toEqual({ path: "params", length: 6001, max: 6000, key: true });
    // other arguments keep the default
    expect(findOverlong({ filter: "x", select: long(MAX + 1) }, limits)).toEqual({ path: "select", length: MAX + 1, max: MAX, key: false });
  });

  test("argument names that are Object.prototype members get the default cap, not an inherited value", () => {
    for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      const input = JSON.parse(`{"${name}": "${long(MAX + 1)}"}`) as unknown;
      expect(findOverlong(input)).toEqual({ path: name, length: MAX + 1, max: MAX, key: false });
    }
  });

  test("long keys on the way are shortened in the path, so the message stays small", () => {
    const k = long(1500, "k");
    const found = findOverlong({ params: { [k]: { [k]: long(MAX + 1) } } });
    expect(found?.path).toBe(`params.${long(40, "k")}….${long(40, "k")}…`);
  });

  test("the first overlong string in order wins", () => {
    expect(findOverlong({ a: "ok", b: long(MAX + 1), c: long(MAX + 2) })?.path).toBe("b");
  });

  test("deep nesting does not overflow the stack", () => {
    let deep: unknown = long(MAX + 1);
    for (let i = 0; i < 100_000; i++) deep = [deep];
    const found = findOverlong({ x: deep });
    expect(found?.length).toBe(MAX + 1);
    expect(found?.path.startsWith("x.0.0.")).toBe(true);
  });
});

describe("argLengthError", () => {
  test("undefined when nothing is too long", () => {
    expect(argLengthError({ q: "x" })).toBeUndefined();
  });

  test("a value: the runner's invalid-input format, naming the argument and the limit, with a hint", () => {
    const e = argLengthError({ query: long(2345) });
    expect(e?._tag).toBe("ToolInputError");
    expect(e?.message).toBe("invalid input:\n  query: too long: 2345 characters, at most 2000");
    expect(e?.hint).toBe("Shorten it: narrow the query, or split it over several calls.");
  });

  test("a key: says it is a key", () => {
    const e = argLengthError({ filters: { [long(2001)]: "x" } });
    expect(e?.message).toBe("invalid input:\n  filters: a key is too long: 2001 characters, at most 2000");
  });

  test("per-argument limits are used", () => {
    expect(argLengthError({ filter: long(3000) }, { filter: 4000 })).toBeUndefined();
    expect(argLengthError({ filter: long(4001) }, { filter: 4000 })?.message).toBe("invalid input:\n  filter: too long: 4001 characters, at most 4000");
  });
});

describe("raised limits in the registry", () => {
  test("every raised limit names a real argument, is above the default, and is in this table (evidence in the tool)", async () => {
    const { sources } = await import("../../src/app/registry.ts");
    const raised: Record<string, Record<string, number | undefined>> = {};
    for (const s of sources)
      for (const t of s.tools) {
        if (!t.argLimits) continue;
        for (const [arg, max] of Object.entries(t.argLimits)) {
          expect(Object.keys(t.parameters.fields)).toContain(arg);
          expect(max).toBeGreaterThan(MAX);
        }
        raised[t.name] = { ...t.argLimits };
      }
    expect(raised).toEqual({
      cbs_raw: { path: 8000, params: 8000 },
      politie_raw: { params: 6000 },
      tk_count: { filter: 4000 },
      tk_group_by: { filter: 4000 },
      tk_raw: { filter: 4000, expand: 4000, apply: 4000, compute: 4000 },
      wetten_raw: { query: 4000 },
      overheid_query: { where: 8000 },
      overheid_get: { url: 8000, body: 16000 },
      overheid_ckan: { params: 3000 },
    });
  });
});
