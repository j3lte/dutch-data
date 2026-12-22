/** Calendar-day helpers (src/lib/dates.ts). */
import { describe, expect, test } from "bun:test";
import { ToolInputError } from "../../src/core/errors.ts";
import { addDays, amsterdamFormatter, amsterdamIso, amsterdamOffsetMinutes, amsterdamStamp, compactDay, day, dayAt, daysBetween, daysInclusive, daysInMonth, isDay, isLeap, nlDate, today, unitBounds, utcToday, wallMs } from "../../src/lib/dates.ts";

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

describe("isDay", () => {
  test.each([
    ["2026-02-28", true],
    ["2024-02-29", true], // leap year
    ["2026-02-29", false],
    ["2026-02-30", false],
    ["2026-13-01", false],
    ["2026-04-31", false],
    ["2026-1-01", false],
    ["2026-01-01T00:00:00Z", false],
    ["", false],
  ])("%j → %j", (d, want) => {
    expect(isDay(d)).toBe(want);
  });
});

describe("addDays", () => {
  test.each([
    ["2026-12-31", 1, "2027-01-01"],
    ["2026-03-01", -1, "2026-02-28"],
    ["2024-02-28", 1, "2024-02-29"],
    ["2026-03-29", 1, "2026-03-30"], // across the DST switch: whole days
    ["2026-06-15", 0, "2026-06-15"],
  ])("%s + %d → %s", (d, n, want) => {
    expect(addDays(d, n)).toBe(want);
  });
  test("an impossible date is a ToolInputError", () => {
    expect(() => addDays("2026-02-30", 1)).toThrow(ToolInputError);
  });
});

describe("nlDate", () => {
  test.each([
    ["2026-01-15", "2026-01-15T00:00:00+01:00"], // CET
    ["2026-07-15", "2026-07-15T00:00:00+02:00"], // CEST
    // clock-change days: midnight is still on the old offset (the change happens at 01:00 UTC)
    ["2026-03-29", "2026-03-29T00:00:00+01:00"], // spring forward later that night
    ["2026-03-30", "2026-03-30T00:00:00+02:00"],
    ["2026-10-25", "2026-10-25T00:00:00+02:00"], // fall back later that night
    ["2026-10-26", "2026-10-26T00:00:00+01:00"],
    ["2026-07-15T10:00:00Z", "2026-07-15T10:00:00Z"], // not a bare day: passes through
  ])("%s → %s", (d, want) => {
    expect(nlDate(d)).toBe(want);
  });
  test("an impossible date is a ToolInputError", () => {
    expect(() => nlDate("2026-02-30")).toThrow(ToolInputError);
  });
});

describe("day", () => {
  test.each([
    ["2026-12-01T00:00:00+01:00", "2026-12-01"],
    ["2026-12-01T23:30:00Z", "2026-12-01"], // the date as written, no zone shift
    ["2026-12-01", "2026-12-01"],
    [null, null],
    [undefined, null],
    ["", null],
  ])("%j → %j", (s, want) => {
    expect(day(s)).toBe(want);
  });
});

describe("today", () => {
  test("Amsterdam and UTC days are real days at most one day apart", () => {
    const nl = today();
    const utc = utcToday();
    expect(nl).toMatch(ISO_DAY);
    expect(utc).toMatch(ISO_DAY);
    expect([utc, addDays(utc, 1)]).toContain(nl);
  });
});

describe("dayAt", () => {
  test("the Amsterdam calendar day of an instant", () => {
    // 23:30 UTC on 30 June is already 1 July in Amsterdam (CEST, +02:00)
    expect(dayAt(Date.UTC(2026, 5, 30, 23, 30))).toBe("2026-07-01");
    expect(dayAt(Date.UTC(2026, 11, 18, 10, 0))).toBe("2026-12-18");
  });
});

describe("amsterdamStamp", () => {
  test.each([
    ["2026-12-09T14:02:55", "2026-12-09T14:02:55+0100"], // winter
    ["2026-06-15T10:00:00", "2026-06-15T10:00:00+0200"], // summer
    ["2026-03-29T01:30:00", "2026-03-29T01:30:00+0100"], // before spring-forward (02:00 → 03:00)
    ["2026-03-29T03:30:00", "2026-03-29T03:30:00+0200"],
    ["2026-10-25T01:30:00", "2026-10-25T01:30:00+0200"], // before fall-back (03:00 → 02:00)
    ["2026-10-25T02:30:00", "2026-10-25T02:30:00+0200"], // ambiguous hour: first occurrence
    ["2026-10-25T04:00:00", "2026-10-25T04:00:00+0100"],
    ["2026-12-16T10:02:08+0100", "2026-12-16T10:02:08+0100"], // already has an offset: unchanged
    ["2026-12-09T14:02:55.123", "2026-12-09T14:02:55+0100"], // fractional seconds dropped
    ["2026-12-09T25:00:00", "2026-12-09T25:00:00"], // not a time: unchanged, no throw
  ])("%s → %s", (local, want) => {
    expect(amsterdamStamp(local)).toBe(want);
  });
});

/** The formatToParts reading amsterdamIso used before it memoised the offset per UTC hour. */
function referenceIso(ms: number): string {
  const fmt = new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Amsterdam", timeZoneName: "shortOffset" });
  const name = fmt.formatToParts(new Date(ms)).find((p) => p.type === "timeZoneName")?.value ?? "GMT";
  const off = name.replace("GMT", "") || "+0";
  const h = Number(off.slice(1).split(":")[0] ?? "0");
  const local = new Date(ms + (off[0] === "-" ? -h : h) * 3_600_000).toISOString().slice(0, 19);
  return `${local}${off[0] ?? "+"}${String(h).padStart(2, "0")}:00`;
}

describe("amsterdamOffsetMinutes", () => {
  // 2026: clocks go forward 03-29 at 01:00 UTC (02:00 → 03:00 local) and back 10-25 at 01:00 UTC (03:00 → 02:00)
  test.each([
    ["2026-03-29T00:59:59Z", 60], // 01:59:59 local, winter
    ["2026-03-29T01:00:00Z", 120], // 03:00:00 local, the 02:xx hour is skipped
    ["2026-10-25T00:59:59Z", 120], // 02:59:59 local, first (summer) 02:xx hour
    ["2026-10-25T01:00:00Z", 60], // 02:00:00 local again, winter
    ["2026-12-18T12:00:00Z", 60],
    ["2026-07-01T12:00:00Z", 120],
  ])("%s → %i", (utc, minutes) => {
    expect(amsterdamOffsetMinutes(Date.parse(utc))).toBe(minutes);
  });
});

describe("amsterdamFormatter", () => {
  test("equals the formatToParts reading for every 15 minutes across both 2026 change days", () => {
    const fmt = amsterdamFormatter();
    for (const start of ["2026-03-28T00:00:00Z", "2026-10-24T00:00:00Z"]) {
      for (let ms = Date.parse(start); ms < Date.parse(start) + 3 * 86_400_000; ms += 900_000) {
        expect(fmt(ms)).toBe(referenceIso(ms));
        expect(amsterdamIso(ms)).toBe(referenceIso(ms));
      }
    }
  });
  test("a point before 1900 (local mean time) is read as amsterdamIso reads it", () => {
    const ms = Date.parse("1885-06-01T12:00:00Z");
    expect(amsterdamFormatter()(ms)).toBe(amsterdamIso(ms));
    expect(amsterdamFormatter()(ms)).toBe(referenceIso(ms));
  });
});

describe("amsterdamIso", () => {
  test("the missing and the repeated hour", () => {
    expect(amsterdamIso(Date.parse("2026-03-29T01:00:00Z"))).toBe("2026-03-29T03:00:00+02:00");
    expect(amsterdamIso(Date.parse("2026-10-25T00:30:00Z"))).toBe("2026-10-25T02:30:00+02:00");
    expect(amsterdamIso(Date.parse("2026-10-25T01:30:00Z"))).toBe("2026-10-25T02:30:00+01:00");
  });
});

describe("compactDay", () => {
  test.each([
    ["20241203", "2024-12-03"],
    ["20180831150449", "2018-08-31"],
    ["20240229", "2024-02-29"],
    ["20250229", null], // not a leap year
    ["20261340", null],
    ["0", null],
    ["", null],
    ["2024-12-03", null],
    ["2024120", null],
    ["202412031504", null], // neither 8 nor 14 digits
  ])("%j → %j", (s, want) => {
    expect(compactDay(s)).toBe(want);
  });
});

describe("daysInMonth, isLeap, daysBetween, daysInclusive", () => {
  test.each([
    [2024, 2, 29],
    [2025, 2, 28],
    [1900, 2, 28],
    [2000, 2, 29],
    [2025, 4, 30],
    [2025, 12, 31],
  ])("daysInMonth(%i, %i) = %i", (y, m, n) => {
    expect(daysInMonth(y, m)).toBe(n);
  });
  test("isLeap: century rules", () => {
    expect([1900, 2000, 2023, 2024].map(isLeap)).toEqual([false, true, false, true]);
  });
  test("daysBetween is the difference, daysInclusive counts both ends, across DST and leap days", () => {
    expect(daysBetween("2025-03-29", "2025-03-31")).toBe(2);
    expect(daysBetween("2025-03-31", "2025-03-31")).toBe(0);
    expect(daysBetween("2025-03-31", "2025-03-29")).toBe(-2);
    expect(daysInclusive("2025-03-29", "2025-03-31")).toBe(3);
    expect(daysInclusive("2025-01-01", "2025-12-31")).toBe(365);
    expect(daysInclusive("2024-01-01", "2024-12-31")).toBe(366);
  });
});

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

describe("wallMs", () => {
  const DAY = 86_400_000;
  test.each<[string, string, string, number]>([
    ["the March change (a 23-hour day)", "2026-03-28T00:00:00+01:00", "2026-03-31T00:00:00+02:00", 3],
    ["the October change (a 25-hour day)", "2026-10-24T00:00:00+02:00", "2026-10-27T00:00:00+01:00", 3],
    ["a month over the October change", "2026-10-01T00:00:00+02:00", "2026-11-01T00:00:00+01:00", 31],
  ])("counts calendar days across %s", (_n, a, b, days) => {
    expect(wallMs(Date.parse(b)) - wallMs(Date.parse(a))).toBe(days * DAY);
  });

  test.each<[string, string]>([
    ["2026-03-29T00:59:59Z", "2026-03-29T01:59:59Z"],
    ["2026-03-29T01:00:00Z", "2026-03-29T03:00:00Z"],
    ["2026-10-25T00:30:00Z", "2026-10-25T02:30:00Z"],
    ["2026-10-25T01:30:00Z", "2026-10-25T02:30:00Z"],
  ])("%s reads as the Amsterdam clock %s", (instant, clock) => {
    expect(wallMs(Date.parse(instant))).toBe(Date.parse(clock));
  });
});
