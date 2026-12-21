import { describe, expect, test } from "bun:test";
import { cacheKey, canonicalJson } from "../../src/lib/cache-key.ts";

describe("canonicalJson", () => {
  test("keys are sorted at every level; arrays keep their order", () => {
    expect(canonicalJson({ b: 1, a: { d: [3, 1], c: null } })).toBe('{"a":{"c":null,"d":[3,1]},"b":1}');
  });
  test("the same value in another key order gives the same cache key", () => {
    expect(cacheKey("q", canonicalJson({ page: 1, limit: 2, x: { b: 1, a: 2 } }))).toBe(cacheKey("q", canonicalJson({ x: { a: 2, b: 1 }, limit: 2, page: 1 })));
  });
  test("different values give different keys", () => {
    expect(canonicalJson({ a: 1 })).not.toBe(canonicalJson({ a: 2 }));
  });
});
