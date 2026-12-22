import { describe, expect, test } from "bun:test";
import { add, addExam, cell, emptyCount, emptyExam, passRate, show } from "../../../src/sources/duo/cells.ts";

function total(...values: unknown[]) {
  const c = emptyCount();
  for (const v of values) add(c, cell(v));
  return show(c);
}

function rate(...cells: [unknown, unknown, number?][]) {
  const e = emptyExam();
  for (const [c, p, perc] of cells) addExam(e, cell(c), cell(p), perc);
  return passRate(e);
}

describe("small cells", () => {
  test("-1 and <5 are 1 to 4 people, never a number", () => {
    expect(cell(-1)).toBe("<5");
    expect(cell("<5")).toBe("<5");
    expect(cell(null)).toBe(0);
    expect(total(-1)).toBe("<5");
    expect(total(10, -1)).toBe("11-14");
    expect(total(-1, "<5")).toBe("2-8");
    expect(total(10, 7)).toBe(17);
  });

  test("pass rates come from candidates and passes, not from averaged percentages", () => {
    // 1 of 1 is 100%, 50 of 100 is 50%: the average of the two would be 75
    expect(rate([100, 50], [10, 10])).toBe(54.5);
    expect(rate([0, 0])).toBeNull();
  });

  test("a hidden cell makes the rate a range", () => {
    expect(rate(["<5", "<5"])).toBe("25-100");
    expect(rate([20, 12], ["<5", "<5"])).toBe("54.2-66.7");
    // exact candidates, hidden passes: 1 to 4 of 10
    expect(rate([10, "<5"])).toBe("10-40");
    expect(rate([2, "<5"])).toBe("50-100");
    expect(rate(["<5", 0])).toBe(0);
  });

  test("DUO's published percentage limits what a hidden cell can hold", () => {
    expect(rate(["<5", "<5", 50])).toBe(50);
    expect(rate(["<5", "<5", 100])).toBe(100);
    expect(rate(["5", "<5", 60])).toBe(60);
    // 12 of 20, plus 1 to 4 who all passed: 13/21 up to 16/24
    expect(rate([20, 12, 60], ["<5", "<5", 100])).toBe("61.9-66.7");
    // exact bounds of a sum of independent cells, not the sum of the lowest passes over the sum of the lowest candidates
    expect(rate(["<5", "<5", 50], ["<5", "<5", 100])).toBe("60-83.3");
  });

  test("a percentage that fits no pair is not used to narrow", () => {
    expect(rate(["<5", "<5", 7])).toBe("25-100");
  });
});
