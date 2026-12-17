/** Map-of-lists helper (src/lib/multimap.ts). */
import { describe, expect, test } from "bun:test";
import { pushTo } from "../../src/lib/multimap.ts";

describe("pushTo", () => {
  test("groups values per key, keys and values in insertion order", () => {
    const m = new Map<string, number[]>();
    const input: [string, number][] = [
      ["b", 1],
      ["a", 2],
      ["b", 3],
    ];
    for (const [k, v] of input) pushTo(m, k, v);
    expect([...m]).toEqual([
      ["b", [1, 3]],
      ["a", [2]],
    ]);
  });

  test("appends to an existing list in place", () => {
    const list = [0];
    const m = new Map([["x", list]]);
    pushTo(m, "x", 1);
    expect(m.get("x")).toBe(list);
    expect(list).toEqual([0, 1]);
  });

  test("keys are compared like Map keys: 1 and '1' differ, prototype names are plain keys", () => {
    const m = new Map<number | string, string[]>();
    pushTo(m, 1, "number");
    pushTo(m, "1", "string");
    pushTo(m, "constructor", "c");
    pushTo(m, "__proto__", "p");
    expect(m.get(1)).toEqual(["number"]);
    expect(m.get("1")).toEqual(["string"]);
    expect(m.get("constructor")).toEqual(["c"]);
    expect(m.get("__proto__")).toEqual(["p"]);
    expect(m.size).toBe(4);
  });
});
