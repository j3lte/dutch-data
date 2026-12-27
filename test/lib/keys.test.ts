/** Keys copied from a source (src/lib/keys.ts): `__proto__` is a key like any other. */
import { describe, expect, test } from "bun:test";
import { ownKey, setKey } from "../../src/lib/keys.ts";

describe("setKey", () => {
  test.each(["a", "constructor", "__proto__"])("%s becomes a plain own property", (k) => {
    const out: Record<string, unknown> = {};
    setKey(out, k, { x: 1 });
    expect(Object.getOwnPropertyDescriptor(out, k)).toEqual({ value: { x: 1 }, enumerable: true, writable: true, configurable: true });
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    setKey(out, k, 2);
    expect(Object.entries(out)).toEqual([[k, 2]]);
  });
});

describe("ownKey", () => {
  test.each<[string, string, unknown]>([
    ['{"a":1}', "a", 1],
    ['{"__proto__":"x"}', "__proto__", "x"],
    ['{"a":1}', "__proto__", undefined],
    ['{"a":1}', "constructor", undefined],
  ])("%s, %s", (json, k, want) => {
    expect(ownKey(JSON.parse(json) as object, k)).toBe(want);
  });
});
