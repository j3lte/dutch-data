import { describe, expect, test } from "bun:test";
import { ToolInputError } from "../../../src/core/errors.ts";
import { rdwDate, toRdwDate } from "../../../src/sources/rdw/dates.ts";

describe("rdwDate", () => {
  test.each([
    ["20241203", "2024-12-03"],
    ["20180831150449", "2018-08-31"],
    ["29991231", null], // RDW's "no end date"
    ["29991231000000", null],
    ["20991231", "2099-12-31"],
    ["0", null],
    ["", null],
    ["junk", null],
    ["20241340", null],
    [20241203, null], // values arrive as strings
    [null, null],
    [undefined, null],
  ])("%j → %j", (v, want) => {
    expect(rdwDate(v)).toBe(want);
  });
});

describe("toRdwDate", () => {
  test.each([
    ["2024", "20240101"],
    ["2024-03-01", "20240301"],
    ["2024-02-29", "20240229"],
  ])("%j → %j", (v, want) => {
    expect(toRdwDate(v)).toBe(want);
  });

  test.each(["2025-02-29", "24", "2024-3-1", "20240301", "", "2024-13-01", "x"])("%j is refused", (v) => {
    expect(() => toRdwDate(v)).toThrow(ToolInputError);
  });
});
