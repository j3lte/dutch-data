import { describe, expect, test } from "bun:test";
import { inPeriod, localDay, periodMs, weekBlocks, DAY_MS, HOUR_MS, WEEK_MS } from "../../../src/sources/lucht/time.ts";

const NOW = Date.parse("2026-12-21T10:30:00Z");
const utc = (s: string) => Date.parse(s);

function fails(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    return JSON.stringify(e);
  }
  return "";
}

describe("periodMs", () => {
  test("default is the 24 hours up to now", () => {
    expect(periodMs(undefined, undefined, NOW)).toEqual([NOW - DAY_MS, NOW]);
  });

  test.each([
    ["a bare tot date is the end of that local day (winter)", "2026-12-18", "2026-12-19", utc("2026-12-17T23:00:00Z"), utc("2026-12-19T23:00:00Z")],
    ["a date-time tot is taken as given", "2026-12-18T08:00", "2026-12-18T12:30", utc("2026-12-18T07:00:00Z"), utc("2026-12-18T11:30:00Z")],
    ["summer offset", "2026-07-01", "2026-07-01", utc("2026-06-30T22:00:00Z"), utc("2026-07-01T22:00:00Z")],
    ["the same bare day twice is that day", "2026-12-20", "2026-12-20", utc("2026-12-19T23:00:00Z"), utc("2026-12-20T23:00:00Z")],
  ])("%s", (_n, van, tot, a, b) => {
    expect(periodMs(van, tot, NOW)).toEqual([a, b]);
  });

  test("van alone runs to now, tot alone starts 24 h before it", () => {
    expect(periodMs("2026-12-20", undefined, NOW)).toEqual([utc("2026-12-19T23:00:00Z"), NOW]);
    expect(periodMs(undefined, "2026-12-20T12:00", NOW)).toEqual([utc("2026-12-19T11:00:00Z"), utc("2026-12-20T11:00:00Z")]);
  });

  test("the day of the spring change is 23 hours, of the autumn change 25", () => {
    const [a, b] = periodMs("2026-03-29", "2026-03-29", NOW, 400);
    expect((b - a) / HOUR_MS).toBe(23);
    const [c, d] = periodMs("2026-10-25", "2026-10-25", NOW, 400);
    expect((d - c) / HOUR_MS).toBe(25);
  });

  test("errors carry a hint", () => {
    expect(fails(() => periodMs("2026-12-20", "2026-12-19", NOW))).toContain("tot is not after van");
    expect(fails(() => periodMs("2026-12-20T10:00", "2026-12-20T10:00", NOW))).toContain("tot is not after van");
    expect(fails(() => periodMs("2026-11-01", "2026-12-20", NOW))).toContain("at most 31 days");
    expect(fails(() => periodMs("2026-12-22", undefined, NOW))).toContain("in the future");
    expect(fails(() => periodMs("2026-02-30", undefined, NOW))).toContain("not a valid date");
    expect(fails(() => periodMs("2026-12-20", "20 dec", NOW))).toContain("YYYY-MM-DD");
  });

  test("maxDays is a parameter", () => {
    expect(fails(() => periodMs("2026-12-10", "2026-12-14", NOW, 3))).toContain("at most 3 days");
    expect(periodMs("2026-12-10", "2026-12-12", NOW, 3)).toHaveLength(2);
  });
});

describe("inPeriod", () => {
  test("a stamp is the end of its hour: (a, b]", () => {
    const a = utc("2026-12-20T00:00:00Z");
    const b = utc("2026-12-21T00:00:00Z");
    expect(inPeriod(a, a, b)).toBe(false);
    expect(inPeriod(a + HOUR_MS, a, b)).toBe(true);
    expect(inPeriod(b, a, b)).toBe(true);
    expect(inPeriod(b + HOUR_MS, a, b)).toBe(false);
  });
});

describe("weekBlocks", () => {
  const monday = utc("2026-12-14T00:00:00Z");

  test("1970-01-05 anchors on a Monday: 2026-12-14 is one", () => {
    expect(new Date(monday).getUTCDay()).toBe(1);
    expect(weekBlocks(monday - 1, monday + 1)[0]?.start).toBe(monday - WEEK_MS);
  });

  test.each([
    ["inside one block", utc("2026-12-15T00:00:00Z"), utc("2026-12-16T00:00:00Z"), [monday]],
    ["the first stamp of a block belongs to the block before", monday - WEEK_MS, monday, [monday - WEEK_MS]],
    ["a stamp just after a block start is in that block", monday, monday + HOUR_MS, [monday]],
    ["a period over a block edge", utc("2026-12-20T12:00:00Z"), utc("2026-12-21T12:00:00Z"), [monday, monday + WEEK_MS]],
    ["31 days", utc("2026-11-20T00:00:00Z"), utc("2026-12-21T00:00:00Z"), [utc("2026-11-16T00:00:00Z"), utc("2026-11-23T00:00:00Z"), utc("2026-11-30T00:00:00Z"), utc("2026-12-07T00:00:00Z"), monday]],
  ])("%s", (_n, a, b, starts) => {
    const blocks = weekBlocks(a, b);
    expect(blocks.map((x) => x.start)).toEqual(starts);
    for (const x of blocks) expect(x.end - x.start).toBe(WEEK_MS);
    // every stamp of the period lies in some block
    for (let t = a + HOUR_MS; t <= b; t += HOUR_MS) expect(blocks.some((x) => t >= x.start && t <= x.end)).toBe(true);
  });
});

describe("localDay", () => {
  test.each([
    ["winter midnight", "2026-12-20T23:00:00Z", "2026-12-21"],
    ["just before local midnight", "2026-12-20T22:00:00Z", "2026-12-20"],
    ["summer midnight", "2026-06-30T22:00:00Z", "2026-07-01"],
    ["spring change: 00:00 local", "2026-03-28T23:00:00Z", "2026-03-29"],
    ["spring change: last hour of the day", "2026-03-29T21:00:00Z", "2026-03-29"],
    ["autumn change: first hour", "2026-10-24T22:00:00Z", "2026-10-25"],
    ["autumn change: last hour", "2026-10-25T22:00:00Z", "2026-10-25"],
    ["autumn change: next day", "2026-10-25T23:00:00Z", "2026-10-26"],
  ])("localDay %s", (_n, start, day) => {
    expect(localDay(utc(start))).toBe(day);
  });

  test.each([
    ["2026-12-20", 24],
    ["2026-03-29", 23],
    ["2026-10-25", 25],
  ])("the hours that start in local day %s number %d", (day, expected) => {
    let n = 0;
      for (let s = utc("2026-03-27T00:00:00Z"); s < utc("2026-12-30T00:00:00Z"); s += HOUR_MS) if (localDay(s) === day) n++;
    expect(n).toBe(expected);
  });
});

describe("periodMs counts calendar days", () => {
  test("a full October, with its 25-hour day, is 31 days", () => {
    const now = Date.parse("2026-01-01T00:00:00Z");
    const [a, b] = periodMs("2025-10-01", "2025-10-31", now);
    expect(b - a).toBe(31 * DAY_MS + HOUR_MS);
    expect(() => periodMs("2025-09-30", "2025-10-31", now)).toThrow("at most 31 days");
  });
});
