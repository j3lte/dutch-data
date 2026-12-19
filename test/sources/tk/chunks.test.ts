// Offline: tk's chunked lists cut on calendar months, so a call one day later reuses the settled months from the cache.
import { describe, expect, test } from "bun:test";
import { listChunked, type Tk } from "../../../src/sources/tk/odata.ts";
import { json } from "../../support/effect.ts";
import { mock, run, useSession } from "./harness.ts";
import { entity, param } from "./tk-helpers.ts";

useSession();

interface Row {
  Nummer: string;
  GestartOp: string;
}

const days = (from: string, to: string): string[] => {
  const out: string[] = [];
  for (let t = Date.parse(from); t <= Date.parse(to); t += 864e5) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
};
/** One row a day on 2026-01-01..2026-12-31, at Amsterdam midnight (+01:00 / +02:00 as the server stores it). */
const ALL: Row[] = days("2026-01-01", "2026-12-31").map((d) => ({
  Nummer: d,
  GestartOp: `${d}T00:00:00${d >= "2026-03-29" && d < "2026-10-25" ? "+02:00" : "+01:00"}`,
}));

/** A fake gegevensmagazijn that applies the `GestartOp ge/lt` bounds of the $filter. */
function route(url: URL): Response | undefined {
  if (entity(url) !== "Zaak") return undefined;
  const f = param(url, "$filter");
  const ge = Date.parse(/GestartOp ge (\S+)/.exec(f)?.[1] ?? "");
  const lt = Date.parse(/GestartOp lt (\S+)/.exec(f)?.[1] ?? "");
  return json({ value: ALL.filter((z) => Date.parse(z.GestartOp) >= ge && Date.parse(z.GestartOp) < lt) });
}

function ranged(a: string, b: string): string {
  return `Soort eq 'x' and GestartOp ge ${nl(a)} and GestartOp lt ${nl(next(b))}`;
}
const next = (d: string): string => new Date(Date.parse(d) + 864e5).toISOString().slice(0, 10);
const nl = (d: string): string => `${d}T00:00:00${d >= "2026-03-29" && d < "2026-10-25" ? "+02:00" : "+01:00"}`;

const dateOf = (r: Row): string => r.GestartOp.slice(0, 10);
function lc(since: string, until: string, withDate: boolean): Tk<Row[]> {
  return listChunked<Row>("Zaak", {}, ranged, since, until, 6, true, withDate ? dateOf : undefined);
}

describe("listChunked on calendar months", () => {
  test("a call one day later reuses the settled months: only the edge chunks hit the server", async () => {
    const calls = mock(route);
    const first = await run(lc("2026-01-15", "2026-06-20", true));
    expect(first.map((r) => r.Nummer)).toEqual(days("2026-01-15", "2026-06-20"));
    expect(calls).toHaveLength(6);
    calls.length = 0;
    const second = await run(lc("2026-01-16", "2026-06-21", true));
    expect(second.map((r) => r.Nummer)).toEqual(days("2026-01-16", "2026-06-21"));
    expect(calls).toHaveLength(0);
  });

  test("without a date field the edges use exact bounds and only the interior months are reused", async () => {
    const calls = mock(route);
    await run(lc("2026-01-15", "2026-06-20", false));
    calls.length = 0;
    const second = await run(lc("2026-01-16", "2026-06-21", false));
    expect(second.map((r) => r.Nummer)).toEqual(days("2026-01-16", "2026-06-21"));
    expect(calls).toHaveLength(2);
  });

  test("DST: rows on the change days and month edges land in exactly one chunk", async () => {
    mock(route);
    const rows = await run(lc("2026-03-28", "2026-04-02", true));
    expect(rows.map((r) => r.Nummer)).toEqual(days("2026-03-28", "2026-04-02"));
    const rows2 = await run(lc("2026-10-24", "2026-11-01", false));
    expect(rows2.map((r) => r.Nummer)).toEqual(days("2026-10-24", "2026-11-01"));
  });

  test("one day, since after until, and an until in the future", async () => {
    const calls = mock(route);
    expect((await run(lc("2026-05-31", "2026-05-31", true))).map((r) => r.Nummer)).toEqual(["2026-05-31"]);
    calls.length = 0;
    expect(await run(lc("2026-05-31", "2026-05-01", true))).toEqual([]);
    expect(calls).toHaveLength(0);
    // the current month's end lies in the future: still one request, short TTL
    expect((await run(lc("2026-12-20", "2027-02-10", true))).map((r) => r.Nummer)).toEqual(days("2026-12-20", "2026-12-31"));
  });

  test("halves: a month is fetched in two fixed halves", async () => {
    const calls = mock(route);
    const rows = await run(listChunked<Row>("Zaak", {}, ranged, "2026-05-10", "2026-05-20", 6, true, dateOf, true));
    expect(rows.map((r) => r.Nummer)).toEqual(days("2026-05-10", "2026-05-20"));
    expect(calls).toHaveLength(2);
  });
});
