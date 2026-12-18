import { describe, expect, test } from "bun:test";
import { roadKey } from "../../src/lib/roads.ts";

describe("roadKey", () => {
  test.each([
    ["a12", "A12"],
    ["A012", "A12"],
    [" A 12 ", "A12"],
    ["a-2", "A2"],
    ["N-201", "N201"],
    ["n201", "N201"],
    ["s100", "S100"],
    ["E19", "E19"],
    ["RW2", "RW2"],
    ["ringweg", "RINGWEG"],
  ])("%p → %p", (input, out) => {
    expect(roadKey(input)).toBe(out);
  });
});
