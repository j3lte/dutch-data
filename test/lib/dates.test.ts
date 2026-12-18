/** Calendar-day helpers (src/lib/dates.ts). */
import { describe, expect, test } from "bun:test";
import { ToolInputError } from "../../src/core/errors.ts";
import { addDays, amsterdamStamp, day, dayAt, isDay, nlDate, today, utcToday } from "../../src/lib/dates.ts";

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
