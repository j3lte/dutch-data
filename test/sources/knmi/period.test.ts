import { describe, expect, test } from "bun:test";
import { ToolInputError } from "../../../src/core/errors.ts";
import { daysInclusive } from "../../../src/lib/dates.ts";
import { clampPeriod, compact, decadeChunks, expand, inProfileWindow, latestDay, resolvePeriod, unitBounds } from "../../../src/sources/knmi/period.ts";

const TODAY = "2026-12-21";

describe("unitBounds", () => {
  test.each([
    ["2025", "2025-01-01", "2025-12-31"],
    ["2025-12", "2025-12-01", "2025-12-31"],
    ["2024-02", "2024-02-01", "2024-02-29"],
    ["2025-02", "2025-02-01", "2025-02-28"],
    ["1900-02", "1900-02-01", "1900-02-28"],
    ["2000-02", "2000-02-01", "2000-02-29"],
    ["2025-04", "2025-04-01", "2025-04-30"],
    ["2025-12-31", "2025-12-31", "2025-12-31"],
  ])("%s", (s, van, tot) => {
    expect(unitBounds(s, "van")).toEqual({ van, tot });
  });

  test.each(["2025-13", "2025-00", "2025-02-30", "25", "2025-1", "december", "2025-12-1", ""])("rejects %p", (s) => {
    expect(() => unitBounds(s, "van")).toThrow(ToolInputError);
  });
});

describe("resolvePeriod", () => {
  test.each([
    ["daily default: 31 days ending two days ago", "daily", undefined, undefined, "2026-11-19", "2026-12-19"],
    ["hourly default: three days ago", "hourly", undefined, undefined, "2026-12-18", "2026-12-18"],
    ["tot defaults to the end of van's unit (month)", "daily", "2025-12", undefined, "2025-12-01", "2025-12-31"],
    ["tot defaults to the end of van's unit (year)", "daily", "2025", undefined, "2025-01-01", "2025-12-31"],
    ["a day alone is one day", "hourly", "2025-03-30", undefined, "2025-03-30", "2025-03-30"],
    ["tot is inclusive and a unit", "daily", "2025-11", "2025-12", "2025-11-01", "2025-12-31"],
    ["tot day", "daily", "2025-12-01", "2025-12-03", "2025-12-01", "2025-12-03"],
    ["summary any span", "summary", "1901", "2026", "1901-01-01", "2026-12-31"],
  ] as const)("%s", (_n, kind, van, tot, a, b) => {
    expect(resolvePeriod(kind, van, tot, TODAY)).toEqual({ van: a, tot: b });
  });

  test.each([
    ["daily 366 days ok", "daily", "2024", undefined, true],
    ["daily 367 days", "daily", "2024-01-01", "2025-01-01", false],
    ["daily 2 years", "daily", "2023", "2024", false],
    ["hourly 31 days ok", "hourly", "2025-12", undefined, true],
    ["hourly 32 days", "hourly", "2025-12-01", "2026-01-01", false],
    ["summary has no cap", "summary", "1901", "2026", true],
  ] as const)("cap: %s", (_n, kind, van, tot, ok) => {
    const run = () => resolvePeriod(kind, van, tot, TODAY);
    if (ok) expect(run).not.toThrow();
    else expect(run).toThrow(ToolInputError);
  });

  test.each([
    ["van after tot", "daily", "2025-12", "2025-01"],
    ["tot without van", "daily", undefined, "2025-01"],
    ["summary without van", "summary", undefined, undefined],
    ["invalid date", "daily", "2025-02-30", undefined],
  ] as const)("error: %s", (_n, kind, van, tot) => {
    expect(() => resolvePeriod(kind, van, tot, TODAY)).toThrow(ToolInputError);
  });

  test("the cap error says what to do", () => {
    try {
      resolvePeriod("daily", "2020", "2022", TODAY);
    } catch (e) {
      expect((e as ToolInputError).hint).toContain("knmi_summary");
    }
  });
});

describe("clamping", () => {
  test("latest day is today minus two", () => {
    expect(latestDay(TODAY)).toBe("2026-12-19");
  });
  test.each([
    ["inside", { van: "2026-12-01", tot: "2026-12-10" }, { van: "2026-12-01", tot: "2026-12-10" }, false],
    ["end in the lag", { van: "2026-12-01", tot: "2026-12-31" }, { van: "2026-12-01", tot: "2026-12-19" }, true],
    ["all after", { van: "2026-12-20", tot: "2026-12-31" }, null, true],
  ] as const)("%s", (_n, p, period, clamped) => {
    expect(clampPeriod(p, "2026-12-19")).toEqual({ period, clamped, latest: "2026-12-19" });
  });
  test("profile window", () => {
    expect(inProfileWindow({ van: "2026-12-09", tot: "2026-12-19" }, TODAY)).toBe(true);
    expect(inProfileWindow({ van: "2026-12-08", tot: "2026-12-19" }, TODAY)).toBe(false);
    expect(inProfileWindow({ van: "2026-12-10", tot: "2026-12-20" }, TODAY)).toBe(false);
  });
});

describe("dates", () => {
  test("daysInclusive counts both ends", () => {
    expect(daysInclusive("2025-03-29", "2025-03-31")).toBe(3);
    expect(daysInclusive("2025-01-01", "2025-12-31")).toBe(365);
  });
  test("compact and expand", () => {
    expect(compact("2025-12-01")).toBe("20251201");
    expect(expand("20251201")).toBe("2025-12-01");
  });
});

describe("decadeChunks", () => {
  test("calendar decades clipped to the period", () => {
    const c = decadeChunks({ van: "1995-06-01", tot: "2012-03-15" }, TODAY);
    expect(c.map((x) => [x.van, x.tot])).toEqual([
      ["1995-06-01", "2000-12-31"],
      ["2001-01-01", "2010-12-31"],
      ["2011-01-01", "2012-03-15"],
    ]);
  });
  test("whole record: 1901-1910 first, 13 chunks to 2026", () => {
    const c = decadeChunks({ van: "1901-01-01", tot: "2026-12-31" }, TODAY);
    expect(c).toHaveLength(13);
    expect(c[0]).toEqual({ van: "1901-01-01", tot: "1910-12-31", closed: true });
    expect(c.at(-1)).toEqual({ van: "2021-01-01", tot: "2026-12-31", closed: false });
  });
  test("a single decade boundary", () => {
    expect(decadeChunks({ van: "1910-12-31", tot: "1911-01-01" }, TODAY).map((x) => [x.van, x.tot])).toEqual([
      ["1910-12-31", "1910-12-31"],
      ["1911-01-01", "1911-01-01"],
    ]);
  });
  test("before 1901 is clipped away", () => {
    expect(decadeChunks({ van: "1850-01-01", tot: "1905-01-01" }, TODAY).map((x) => [x.van, x.tot])).toEqual([["1901-01-01", "1905-01-01"]]);
    expect(decadeChunks({ van: "1850-01-01", tot: "1900-12-31" }, TODAY)).toEqual([]);
  });
  test.each([
    ["ended 31 days ago", "2026-11-20", true],
    ["ended 30 days ago", "2026-11-21", false],
    ["holds today", "2026-12-19", false],
  ])("closed flag: %s", (_n, tot, closed) => {
    expect(decadeChunks({ van: "2026-11-01", tot }, TODAY)[0]?.closed).toBe(closed);
  });
});
