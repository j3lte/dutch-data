// Offline: tk's chunked lists cut on calendar months, so a call one day later reuses the settled months from the cache.
import { describe, expect, test } from "bun:test";
import { Clock } from "effect";
import { TestClock } from "effect/testing";
import { addDays, dayAt, nlDate } from "../../../src/lib/dates.ts";
import { and } from "../../../src/lib/odata.ts";
import { dateRange, listChunked, type Tk } from "../../../src/sources/tk/odata.ts";
import { json } from "../../support/effect.ts";
import { call, h, mock, run, useSession } from "./harness.ts";
import { entity, param } from "./tk-helpers.ts";

useSession();

interface Row {
  Nummer: string;
  Datum: string;
}

const days = (from: string, to: string): string[] => {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
};
/** One row a day, each at Amsterdam midnight, written the way the server stores it (offset from `nlDate`: +01:00 / +02:00). */
const rowsOf = (from: string, to: string): Row[] => days(from, to).map((d) => ({ Nummer: d, Datum: nlDate(d) }));

/** A fake gegevensmagazijn over `rows`: applies the `Datum ge/lt` bounds of the $filter, answers $count too. */
function serverOf(rows: Row[]): (url: URL) => Response | undefined {
  return (url) => {
    if (entity(url) !== "Zaak") return undefined;
    const f = param(url, "$filter");
    const ge = Date.parse(/Datum ge (\S+)/.exec(f)?.[1] ?? "");
    const lt = Date.parse(/Datum lt (\S+)/.exec(f)?.[1] ?? "");
    const hit = rows.filter((z) => Date.parse(z.Datum) >= ge && Date.parse(z.Datum) < lt);
    return param(url, "$top") === "0" ? json({ "@odata.count": hit.length, value: [] }) : json({ value: hit });
  };
}
const YEAR_2026 = serverOf(rowsOf("2026-01-01", "2026-12-31"));

/** The $filter of a chunk, built like the tools do (inclusive days through `dateRange`/`nlDate`). */
const filterFor = (a: string, b: string): string => and("Soort eq 'x'", ...dateRange("Datum", a, b));
const dateOf = (r: Row): string => r.Datum;
function chunked(since: string, until: string, o: { withDate?: boolean; halves?: boolean } = {}): Tk<Row[]> {
  return listChunked<Row>("Zaak", {}, filterFor, since, until, { cache: true, halves: o.halves, dateOf: o.withDate === false ? undefined : dateOf });
}
const numbers = (rows: Row[]): string[] => rows.map((r) => r.Nummer);

describe("listChunked on calendar months", () => {
  test("full-month edges: a call one day later makes no request at all", async () => {
    const calls = mock(YEAR_2026);
    expect(numbers(await run(chunked("2026-01-15", "2026-06-20")))).toEqual(days("2026-01-15", "2026-06-20"));
    expect(calls).toHaveLength(6);
    calls.length = 0;
    expect(numbers(await run(chunked("2026-01-16", "2026-06-21")))).toEqual(days("2026-01-16", "2026-06-21"));
    expect(calls).toHaveLength(0);
  });

  test("without a date field the edges use exact bounds and only the interior months are reused", async () => {
    const calls = mock(YEAR_2026);
    await run(chunked("2026-01-15", "2026-06-20", { withDate: false }));
    calls.length = 0;
    expect(numbers(await run(chunked("2026-01-16", "2026-06-21", { withDate: false })))).toEqual(days("2026-01-16", "2026-06-21"));
    expect(calls).toHaveLength(2);
  });

  test("DST change days and month edges: every row lands in exactly one chunk, with and without a date field", async () => {
    mock(YEAR_2026);
    expect(numbers(await run(chunked("2026-03-28", "2026-04-02")))).toEqual(days("2026-03-28", "2026-04-02"));
    expect(numbers(await run(chunked("2026-03-28", "2026-04-02", { withDate: false })))).toEqual(days("2026-03-28", "2026-04-02"));
    expect(numbers(await run(chunked("2026-10-24", "2026-11-01")))).toEqual(days("2026-10-24", "2026-11-01"));
    expect(numbers(await run(chunked("2026-10-24", "2026-11-01", { withDate: false })))).toEqual(days("2026-10-24", "2026-11-01"));
  });

  test("a row stored in UTC just before local midnight belongs to the Amsterdam day", async () => {
    // 2026-03-28T23:30Z is 2026-03-29 00:30 +01:00 (the day the clocks change)
    mock(serverOf([{ Nummer: "late", Datum: "2026-03-28T23:30:00Z" }]));
    expect(numbers(await run(chunked("2026-03-29", "2026-03-29")))).toEqual(["late"]);
    expect(numbers(await run(chunked("2026-03-28", "2026-03-28")))).toEqual([]);
  });

  test("one day, since after until, and an until in the future", async () => {
    const calls = mock(YEAR_2026);
    expect(numbers(await run(chunked("2026-05-31", "2026-05-31")))).toEqual(["2026-05-31"]);
    calls.length = 0;
    expect(await run(chunked("2026-05-31", "2026-05-01"))).toEqual([]);
    expect(calls).toHaveLength(0);
    // Dec, Jan and Feb: one full piece each; the fixture ends on 2026-12-31
    expect(numbers(await run(chunked("2026-12-20", "2027-02-10")))).toEqual(days("2026-12-20", "2026-12-31"));
    expect(calls).toHaveLength(3);
  });

  test("halves: a month is fetched in two fixed halves", async () => {
    const calls = mock(YEAR_2026);
    expect(numbers(await run(chunked("2026-05-10", "2026-05-20", { halves: true })))).toEqual(days("2026-05-10", "2026-05-20"));
    expect(calls).toHaveLength(2);
  });
});

const listFilters = (cs: { url: string }[]): string[] => cs.filter((c) => param(new URL(c.url), "$top") !== "0").map((c) => param(new URL(c.url), "$filter"));
/** The exclusive upper day of a chunk's $filter (`Datum lt <end + 1>`). */
const chunkEnd = (f: string): string => /Datum lt (\d{4}-\d{2}-\d{2})/.exec(f)?.[1] ?? "";
const clockDay = async (): Promise<string> => dayAt(await run(Clock.currentTimeMillis));

describe("a 364-day list on the clock", () => {
  test("a vote-style chunk list: a day later only the recent chunks are requested again (settled months live a week)", async () => {
    const start = await clockDay();
    const calls = mock(serverOf(rowsOf(addDays(start, -400), addDays(start, 10))));
    const range = (): Tk<Row[]> => listChunked<Row>("Zaak", {}, filterFor, addDays(start, -364), start, { cache: true, dateOf });
    await run(range());
    expect(listFilters(calls).length).toBeGreaterThanOrEqual(12);
    calls.length = 0;
    await h.session.run(TestClock.adjust("25 hours"));
    await run(range());
    const again = listFilters(calls);
    expect(again.length).toBeGreaterThan(0);
    expect(again.length).toBeLessThanOrEqual(3);
    // not settled: the last day is at most 31 days ago, so the exclusive upper day is at most 30 days ago
    const recent = addDays(start, -30);
    for (const f of again) expect(chunkEnd(f) >= recent).toBe(true);
  });

  // tk_questions groupBy without since: the year up to today (read from the clock), one chunk per month
  test("question chunks never settle: a past chunk lives a day, a recent one 15 minutes", async () => {
    const start = await clockDay();
    const calls = mock(serverOf(rowsOf(addDays(start, -400), addDays(start, 10))));
    await call("tk_questions", { groupBy: "fractie" });
    const cold = listFilters(calls).length;
    expect(cold).toBeGreaterThanOrEqual(12);
    calls.length = 0;
    await h.session.run(TestClock.adjust("1 hour"));
    await call("tk_questions", { groupBy: "fractie" });
    // within the day only chunks ending within two days of today (15 min TTL) are fetched again
    const soon = listFilters(calls);
    expect(soon.length).toBeLessThanOrEqual(3);
    for (const f of soon) expect(chunkEnd(f) > addDays(start, -3)).toBe(true);
    calls.length = 0;
    await h.session.run(TestClock.adjust("25 hours"));
    await call("tk_questions", { groupBy: "fractie" });
    // a chunk ending more than 31 days ago was fetched again too: it has the 24 h TTL, not 7 days
    const later = listFilters(calls);
    expect(later.length).toBeGreaterThanOrEqual(cold - 1);
    expect(later.some((f) => chunkEnd(f) <= addDays(start, -31))).toBe(true);
  });
});
