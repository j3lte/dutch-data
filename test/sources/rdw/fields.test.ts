import { describe, expect, test } from "bun:test";
import { inList, kentekenOf, selectOf, shape, textOrNull, toNum, type Field } from "../../../src/sources/rdw/fields.ts";

describe("toNum", () => {
  test.each([
    ["1598", 1598],
    ["117.60", 117.6],
    [" 5 ", 5],
    ["0", 0],
    ["", null],
    ["  ", null],
    ["abc", null],
    ["Infinity", null],
    [42, 42],
    [Number.NaN, null],
    [null, null],
    [undefined, null],
  ])("%j → %j", (v, want) => {
    expect(toNum(v)).toBe(want);
  });
});

describe("textOrNull", () => {
  test.each([
    ["GROEN", "GROEN"],
    [" ZWART ", "ZWART"],
    ["Niet geregistreerd", null],
    ["N.v.t.", null],
    ["", null],
    [5, null],
    [undefined, null],
  ])("%j → %j", (v, want) => {
    expect(textOrNull(v)).toBe(want);
  });
});

describe("shape, selectOf, inList", () => {
  const fields: Field[] = [
    { key: "a", col: "col_a", kind: "s" },
    { key: "b", col: "col_b", kind: "n" },
    { key: "c", col: "col_c", kind: "d" },
  ];
  test("every key is present, missing and junk values are null", () => {
    expect(shape({ col_a: "x", col_b: "7", col_c: "20241203" }, fields)).toEqual({ a: "x", b: 7, c: "2024-12-03" });
    expect(shape({}, fields)).toEqual({ a: null, b: null, c: null });
    expect(shape({ col_c: "29991231" }, fields)).toEqual({ a: null, b: null, c: null });
  });
  test("selectOf lists the join columns first", () => {
    expect(selectOf(fields, "kenteken")).toBe("kenteken,col_a,col_b,col_c");
  });
  test("inList quotes every value, a quote stays plain text", () => {
    expect(inList("kenteken", ["A1", "B'2"])).toBe("kenteken in ('A1','B''2')");
  });
  test("kentekenOf", () => {
    expect(kentekenOf({ kenteken: "AB12CD" })).toBe("AB12CD");
    expect(kentekenOf({})).toBe("");
  });
});
