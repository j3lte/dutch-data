import { describe, expect, test } from "bun:test";
import { localName } from "../../src/lib/xml-name.ts";

describe("localName", () => {
  for (const [name, want] of [["a", "a"], ["ows:Title", "Title"], ["a:b:c", "c"], ["a:", ""]] as const) {
    test(name, () => expect(localName(name)).toBe(want));
  }
});
