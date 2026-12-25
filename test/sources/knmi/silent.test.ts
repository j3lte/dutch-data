/** A KNMI answer without rows is a fault, not "no data" (#183): who should have rows, and how long an empty answer is kept. */
import { describe, expect, test } from "bun:test";
import { Effect, Ref } from "effect";
import { TestClock } from "effect/testing";
import { Breaker } from "../../../src/core/breaker.ts";
import { StaleNotes, type StaleNote } from "../../../src/core/cache/stale.ts";
import { Cache } from "../../../src/core/cache/cache.ts";
import { fetchDailyEach, fetchHourly, hourlyUrl } from "../../../src/sources/knmi/client.ts";
import { parseKnmiCsv, silentIn } from "../../../src/sources/knmi/csv.ts";
import type { RainStation } from "../../../src/sources/knmi/rain-stations.ts";
import { dueOf, gaugeDue } from "../../../src/sources/knmi/silent.ts";
import { buildStations, lackingGroups, type Station } from "../../../src/sources/knmi/stations.ts";
import type { Kind, ProfileGroup } from "../../../src/sources/knmi/vars.ts";
import { runDriven, text, world, type Route } from "../../support/effect.ts";
import { callE, knmiRoute, notes, NOW, rows, withoutRows } from "./fake.ts";
import { fixtureText } from "./helpers.ts";

const TODAY = "2026-12-21";
const DE_BILT: Station = { code: 260, naam: "De Bilt", lat: 52.1, lon: 5.18, hoogteM: 1.9, actief: true, meet: ["temperatuur"], sinds: 1901, tot: null, provincie: "Utrecht", profiel: "actueel" };
const CLOSED: Station = { ...DE_BILT, code: 210, actief: false, meet: [], sinds: 1951, tot: 2016 };
const T: ProfileGroup[] = ["temperatuur"];

describe("dueOf", () => {
  test.each<[string, Partial<Station>, Kind, ProfileGroup[], string, string, string]>([
    ["measures it", {}, "daily", T, "2025-01-01", "2025-01-02", "yes"],
    ["measures one of them", {}, "daily", ["zon", "temperatuur"], "2025-01-01", "2025-01-02", "yes"],
    ["measures none", {}, "daily", ["zon"], "2025-01-01", "2025-01-02", "no"],
    ["not in the history", { sinds: null }, "daily", T, "2025-01-01", "2025-01-02", "no"],
    ["codes without a group", {}, "daily", [], "2025-01-01", "2025-01-02", "unsure"],
    ["old station list", { profiel: "oud" }, "daily", ["zon"], "2025-01-01", "2025-01-02", "unsure"],
    ["empty station list", { profiel: "leeg", meet: [] }, "daily", T, "2025-01-01", "2025-01-02", "unsure"],
    ["today-4 should be there", {}, "daily", T, "2026-12-17", "2026-12-19", "yes"],
    ["today-3 may not be", {}, "daily", T, "2026-12-18", "2026-12-19", "no"],
    ["before 15 July of the first year", {}, "daily", T, "1901-01-01", "1901-07-14", "unsure"],
    ["before the first year", {}, "daily", T, "1900-01-01", "1900-12-31", "no"],
    ["from 15 July of the first year", {}, "daily", T, "1901-01-01", "1901-07-15", "yes"],
    ["hourly before 1951", {}, "hourly", T, "1945-01-01", "1950-12-31", "no"],
    ["hourly from 1951", {}, "hourly", T, "1950-12-31", "1951-01-01", "yes"],
  ])("%s", (_n, s, kind, groups, van, tot, due) => {
    expect(dueOf({ ...DE_BILT, ...s }, kind, groups, { van, tot }, TODAY)).toBe(due as "yes");
  });

  test.each<[string, Partial<Station>, string, string]>([
    ["closed, open in the period", {}, "2016-01-15", "yes"],
    ["closed, after 15 January of the last year", {}, "2016-01-16", "unsure"],
    ["closed, the last day of the last year", {}, "2016-12-31", "unsure"],
    ["after the last year", {}, "2017-01-01", "no"],
    ["no recent data, unknown why", { tot: null }, "2016-01-15", "unsure"],
  ])("%s", (_n, s, van, due) => {
    expect(dueOf({ ...CLOSED, ...s }, "daily", T, { van, tot: "2020-01-01" }, TODAY)).toBe(due as "yes");
  });
});

describe("gaugeDue", () => {
  const open: RainStation = { code: 1, naam: "G", lat: null, lon: null, provincie: null, first: "1990-05-01", last: null, sinds: 1990, tot: null, actief: true };
  const closed: RainStation = { ...open, last: "2000-03-31", tot: 2000, actief: false };

  // today-60 = 2026-10-22; the seed was checked on 2026-12-21
  test.each<[string, RainStation, string, string, string, string]>([
    ["before it opened", open, TODAY, "1990-01-01", "1990-04-30", "no"],
    ["its first day", open, TODAY, "1990-01-01", "1990-05-01", "yes"],
    ["after it closed", closed, TODAY, "2000-04-01", "2000-12-31", "no"],
    ["its last day", closed, TODAY, "2000-03-31", "2000-12-31", "yes"],
    ["the last settled day", open, TODAY, "2026-10-22", "2026-11-30", "yes"],
    ["only days that may still come", open, TODAY, "2026-10-23", "2026-11-30", "unsure"],
    ["after the seed date, long ago by now", open, "2028-01-01", "2027-01-01", "2027-01-31", "unsure"],
  ])("%s", (_n, s, today, van, tot, due) => {
    expect(gaugeDue(s, { van, tot }, today)).toBe(due as "yes");
  });
});

describe("silentIn", () => {
  const csv = "# STN,YYYYMMDD,TG\n  260,20250101,   10\n  380,20250101,     \n";
  test("a row, also with an empty cell, is an answer", () => {
    expect(silentIn(csv, [260, 380, 240])).toEqual({ any: false, stations: [240] });
    expect(silentIn(csv, "any")).toEqual({ any: false, stations: [] });
  });
  test("a header alone: nothing at all", () => {
    expect(silentIn("# STN,YYYYMMDD,TG\n", [260])).toEqual({ any: true, stations: [260] });
    expect(silentIn("# STN,YYYYMMDD,TG\r\n\r\n", "any").any).toBe(true);
  });
  test('"any" needs a value, not only a line', () => {
    expect(silentIn("# STN,YYYYMMDD,TG,RH\n  260,20250101,     ,     \r\n", "any").any).toBe(true);
    expect(silentIn("# STN,YYYYMMDD,TG,RH\n  260,20250101,     ,   -1\r\n", "any").any).toBe(false);
  });
});

describe("the station list", () => {
  const fixture = () => parseKnmiCsv(fixtureText("all-daily.csv"));
  const bilt = (today: string, blank = false) => {
    const csv = fixture();
    if (blank) for (const r of csv.rows) r.v = r.v.map(() => null);
    return buildStations(csv, today).find((s) => s.code === 260)!;
  };

  test("current up to a newest value of today-12, else old", () => {
    expect(bilt("2026-12-22").profiel).toBe("actueel");
    expect(bilt("2026-12-23").profiel).toBe("oud");
  });
  test("no value at all: what is measured is unknown, not lacking", () => {
    const s = bilt(TODAY, true);
    expect(s).toMatchObject({ profiel: "leeg", actief: true, meet: [] });
    expect(lackingGroups(s, ["zon"])).toEqual([]);
  });
});

/** `knmiRoute`, answering the header alone while `down()` holds. */
function flaky(down: () => boolean): Route {
  return withoutRows(knmiRoute(), () => (down() ? "all" : []));
}

const at = (ms: number) => TestClock.setTime(NOW + ms);
const MIN = 60_000;
const DAY = 86_400_000;
const hourly = (expectStns: readonly number[] = [260], ttl: { ttlSeconds?: number } = {}) =>
  Effect.map(fetchHourly([260], ["T"], "2025-01-01", "2025-01-01", { expect: expectStns, ...ttl }), (csv) => csv.rows.length);
const calls = () => world().calls.length;

describe("an answer without rows is kept briefly", () => {
  test("5 minutes, then one request; a good answer is kept long", async () => {
    let down = true;
    const got = await runDriven(
      Effect.gen(function* () {
        yield* at(0);
        const first = [yield* hourly(), calls()];
        yield* at(4 * MIN);
        const second = [yield* hourly(), calls()];
        down = false;
        yield* at(6 * MIN);
        const third = [yield* hourly(), calls()];
        yield* at(DAY);
        const fourth = [yield* hourly(), calls()];
        return [first, second, third, fourth];
      }),
      { route: flaky(() => down) },
    );
    expect(got).toEqual([[0, 1], [0, 1], [24, 2], [24, 2]]);
  });

  test("nobody expected: cached as any answer", async () => {
    const got = await runDriven(
      Effect.gen(function* () {
        yield* at(0);
        yield* hourly([]);
        yield* at(DAY);
        yield* hourly([]);
        return calls();
      }),
      { route: flaky(() => true) },
    );
    expect(got).toBe(1);
  });

  test("a header-only row stored for 30 days before the fix is not used", async () => {
    const url = hourlyUrl([260], ["T"], "2025-01-01", "2025-01-01");
    const got = await runDriven(
      Effect.gen(function* () {
        yield* at(0);
        const cache = yield* Cache;
        yield* cache.cached({ source: "knmi", key: url, ttlSeconds: 30 * 86_400 }, Effect.succeed("# STN,YYYYMMDD,HH,    T\n"));
        yield* at(MIN);
        return [yield* hourly(), calls()];
      }),
      { route: flaky(() => false) },
    );
    expect(got).toEqual([24, 1]);
  });

  test("an expired good answer stands in, with a stale note; the breaker stays closed", async () => {
    let down = false;
    const got = await runDriven(
      Effect.gen(function* () {
        yield* at(0);
        // a short TTL: an expired answer stands in only for as long as its TTL class allows
        const short = { ttlSeconds: 3 * 3_600 };
        yield* hourly([260], short);
        down = true;
        const notes = yield* Ref.make<StaleNote[]>([]);
        const rows: number[] = [];
        for (let i = 0; i < 6; i++) {
          yield* at(DAY / 6 + i * 6 * MIN);
          rows.push(yield* hourly([260], short).pipe(Effect.provideService(StaleNotes, notes)));
        }
        const state = yield* Breaker.use((b) => b.state("knmi"));
        return { rows, calls: calls(), state: state._tag, reason: (yield* Ref.get(notes))[0]?.reason };
      }),
      { route: flaky(() => down) },
    );
    expect(got).toEqual({ rows: [24, 24, 24, 24, 24, 24], calls: 7, state: "closed", reason: "KNMI returned no rows, probably a temporary fault at KNMI" });
  });

  test("after the 5 minutes the empty answer does not stand in for a real failure", async () => {
    let status = 200;
    const empty = flaky(() => true);
    const got = await runDriven(
      Effect.gen(function* () {
        yield* at(0);
        yield* hourly();
        status = 503;
        yield* at(6 * MIN);
        return (yield* Effect.flip(hourly()))._tag;
      }),
      { route: (u, c) => (status === 200 ? empty(u, c) : text("down", status)) },
    );
    expect(got).toBe("UpstreamError");
  });

  test("per station: the one without rows is asked again after 5 minutes, the other is not", async () => {
    let down = true;
    const only380 = withoutRows(knmiRoute(), () => (down ? [380] : []));
    const each = Effect.gen(function* () {
      const n: [number, number][] = [];
      yield* fetchDailyEach([260, 380], ["TG"], "2025-01-01", "2025-01-02", { ttlSeconds: 30 * 86_400, expect: [260, 380] }, (stn, csv) => n.push([stn, csv.rows.length]));
      return n;
    });
    const got = await runDriven(
      Effect.gen(function* () {
        yield* at(0);
        const first = [yield* each, calls()];
        yield* at(MIN);
        const second = [yield* each, calls()];
        down = false;
        yield* at(6 * MIN);
        const third = [yield* each, world().calls.at(-1)?.url.includes("stns=380&")];
        return [first, second, third];
      }),
      { route: only380 },
    );
    expect(got).toEqual([
      [[[260, 2], [380, 0]], 1],
      [[[260, 2], [380, 0]], 1],
      [[[260, 2], [380, 2]], true],
    ]);
  });
});

const UNKNOWN = "What the stations measure is unknown now: KNMI returned no recent values";
const stationList = (ms: number) => callE("knmi_stations", { zoek: "260" }, NOW + ms);
const meetOf = (r: Record<string, unknown>) => (r.stations as { meet: string; actief: boolean }[])[0]!;

describe("callers that expect differently", () => {
  test("a caller that expects nothing may join a flight that does: it gets the answer, not a failure", async () => {
    const got = await runDriven(Effect.all([hourly([260]), hourly([])], { concurrency: "unbounded" }), { route: flaky(() => true) });
    expect(got).toEqual([0, 0]);
    expect(calls()).toBe(1);
  });

  test("a remembered empty station is not asked again with a new one", async () => {
    const route = withoutRows(knmiRoute(), () => [380]);
    const each = (stns: number[]) => fetchDailyEach(stns, ["TG"], "2025-01-01", "2025-01-02", { ttlSeconds: 30 * 86_400, expect: stns }, () => {});
    await runDriven(Effect.andThen(each([380]), each([380, 240])), { route });
    expect(world().calls.map((c) => new URL(c.url).searchParams.get("stns"))).toEqual(["380", "240"]);
  });
});

describe("a station list without a station table", () => {
  test("says KNMI returned no list, not that the station is unknown", async () => {
    const full = knmiRoute();
    const e = await runDriven(Effect.flip(callE("knmi_daily", { stations: ["260"], van: "2025-01-01" })), {
      route: (u, c) => (u.searchParams.get("stns") === "ALL" ? text("# STN,YYYYMMDD,   TG\n") : full(u, c)),
    });
    expect(e).toMatchObject({ _tag: "UpstreamError", message: "KNMI returned no station list: probably a temporary fault at KNMI. Try again after 5 minutes." });
  });
});

describe("a station list without values", () => {
  test("says so, is kept 5 minutes and then a good one for a day", async () => {
    let down = true;
    const got = await runDriven(
      Effect.gen(function* () {
        const first = yield* stationList(0);
        const second = yield* stationList(4 * MIN);
        const afterSecond = calls();
        down = false;
        const third = yield* stationList(6 * MIN);
        yield* stationList(12 * 3_600_000);
        return { first, second, afterSecond, third, calls: calls() };
      }),
      { route: flaky(() => down) },
    );
    expect(meetOf(got.first)).toMatchObject({ meet: "", actief: true });
    expect(meetOf(got.first)).not.toHaveProperty("profiel");
    expect(notes(got.first)).toContain(UNKNOWN);
    expect(notes(got.second)).toContain(UNKNOWN);
    expect(got.afterSecond).toBe(1);
    expect(meetOf(got.third).meet).toContain("temperatuur");
    expect(notes(got.third)).not.toContain(UNKNOWN);
    expect(got.calls).toBe(2);
  });

  test("a stored list stands in", async () => {
    let down = false;
    const got = await runDriven(
      Effect.gen(function* () {
        yield* stationList(0);
        down = true;
        return yield* stationList(DAY + MIN);
      }),
      { route: flaky(() => down) },
    );
    expect(meetOf(got).meet).toContain("temperatuur");
  });

  test("without one no fault is claimed, and hourly values still answer", async () => {
    const full = knmiRoute();
    const empty = flaky(() => true);
    const got = await runDriven(callE("knmi_hourly", { stations: ["260"], van: "2025-01-01" }), { route: (u, c) => (u.searchParams.get("stns") === "ALL" ? empty(u, c) : full(u, c)) });
    expect(rows(got)).toHaveLength(24);
  });
});
