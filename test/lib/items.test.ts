import { describe, expect, test } from "bun:test";
import { items } from "../../src/lib/items.ts";

describe("items", () => {
  test("keeps the objects of an array", () => {
    expect(items<object>([{ a: 1 }, null, "x", 2, [3]])).toEqual([{ a: 1 }, [3]]);
  });

  test.each([undefined, null, "x", { length: 1 }])("%j gives none", (v) => {
    expect(items<object>(v)).toEqual([]);
  });
});
