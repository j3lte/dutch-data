/** Number helpers (src/lib/numbers.ts). */
import { describe, expect, test } from "bun:test";
import { num, pct, pctChange, round, share } from "../../src/lib/numbers.ts";

describe("numbers", () => {
  test("num: finite numbers only", () => {
    expect(num(3)).toBe(3);
    expect(num(0)).toBe(0);
    expect(num(null)).toBeNull();
    expect(num(undefined)).toBeNull();
    expect(num("3")).toBeNull();
    expect(num(Number.NaN)).toBeNull();
    expect(num(Number.POSITIVE_INFINITY)).toBeNull();
  });
  test("pct: share in %, 2 decimals", () => {
    expect(pct(1, 3)).toBe(33.33);
    expect(pct(50, 200)).toBe(25);
  });
  test.each([
    [1, 3, 0, 33],
    [1, 3, 1, 33.3],
    [2, 3, 3, 66.667],
  ])("pct(%d, %d, %d decimals) → %d", (a, b, d, want) => {
    expect(pct(a, b, d)).toBe(want);
  });
  test.each([
    [1, 3, 33.3],
    [3, 3, 100],
    [0, 5, 0],
    [1, 0, null],
    [0, 0, null],
  ])("share(%d, %d) → %j (1 decimal, null for a zero total)", (a, b, want) => {
    expect(share(a, b)).toBe(want);
  });
  test("round", () => {
    expect(round(1.2345, 2)).toBe(1.23);
    expect(round(25.875, 1)).toBe(25.9);
    expect(round(7, 0)).toBe(7);
  });
  test("pctChange: 1 decimal, null when a side is missing or the base is 0", () => {
    expect(pctChange(110, 100)).toBe(10);
    expect(pctChange(1, 3)).toBe(-66.7);
    expect(pctChange(5, 0)).toBeNull();
    expect(pctChange(null, 5)).toBeNull();
    expect(pctChange(5, undefined)).toBeNull();
  });
});
