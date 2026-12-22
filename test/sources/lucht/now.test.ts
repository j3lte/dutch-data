import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { nowLookup, type NowResult } from "../../../src/sources/lucht/now.ts";
import { runDriven, runDrivenExit, world, json } from "../../support/effect.ts";
import { END10, END11, measurementsBody, NOW, nowRoute, SEED } from "./helpers.ts";

const call = (input: { stations?: string[]; bij?: string; aantal?: number }) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    return yield* nowLookup({ aantal: 3, ...input }, SEED);
  });

const paths = () => world().calls.map((c) => new URL(c.url));

describe("lucht_now", () => {
  test("rows: tijd = newest hour, values at tijd, older ones null with a lag note, lki at that hour, negatives kept", async () => {
    const { route } = nowRoute();
    const r = await runDriven(call({ stations: ["NL01493", "NL10636"] }), { route });
    expect(r.stations).toEqual([
      { nummer: "NL01493", naam: "Rotterdam-Zwartewaalstraat", afstandKm: null, tijd: "2026-12-20T12:00:00+01:00", lki: 4, klasse: "matig", NO2: 31.5, PM10: -0.4, PM25: 8, O3: null },
      { nummer: "NL10636", naam: "Amsterdam-Vondelpark", afstandKm: null, tijd: "2026-12-20T11:00:00+01:00", lki: 2, klasse: "goed", NO2: 20, PM10: null, PM25: null, O3: 30 },
    ]);
    expect(r.achterstand).toEqual(["NL01493 O3: last 2026-12-20T11:00:00+01:00", "NL10636 PM10: no value in the window", "NL10636 PM25: no value in the window"]);
    expect(r.eenheid).toBe("µg/m³ (lki: index 1–11)");
    expect(r.tijdNotitie).toContain("end of the hour");
    expect(r.ongevalideerd).toContain("data.rivm.nl/data/luchtmeetnet/");
    expect(r.lkiNotitie).toContain("LKI");
    expect(r.bron).toBe("https://api.luchtmeetnet.nl/open_api/stations/<nummer>");
    expect(r.bronvermelding).toBe("bron: www.luchtmeetnet.nl");
  });

  test("two nationwide requests with the window starts and the stored rows are trimmed", async () => {
    const { route, hits } = nowRoute();
    await runDriven(call({ stations: ["NL01493"] }), { route });
    expect(hits()).toEqual({ measurements: 1, lki: 1 });
    const m = paths().find((u) => u.pathname.endsWith("/measurements"));
    const l = paths().find((u) => u.pathname.endsWith("/lki"));
    expect(m?.searchParams.get("start")).toBe("2026-12-20T08:00:00Z");
    expect(m?.searchParams.get("end")?.startsWith("2026-12-20T11:20:")).toBe(true);
    expect(l?.searchParams.get("start")).toBe("2026-12-20T09:00:00Z");
    expect(m?.searchParams.has("station_number")).toBe(false);
  });

  test("a second call reads the cache: no new window requests", async () => {
    const { route, hits } = nowRoute();
    await runDriven(Effect.andThen(call({ stations: ["NL01493"] }), call({ stations: ["NL10636"] })), { route });
    expect(hits()).toEqual({ measurements: 1, lki: 1 });
  });

  test("an empty window is answered (tijd null, note) and not stored: the next call asks again", async () => {
    let empty = true;
    const base = nowRoute({});
    const route = (u: URL, c: never) => (u.pathname === "/open_api/measurements" && empty ? json(measurementsBody([])) : base.route(u, c));
    const r = await runDriven(call({ stations: ["NL01493"] }), { route: route as never });
    expect(r.stations[0]).toMatchObject({ nummer: "NL01493", tijd: null, lki: null, klasse: null, NO2: null });
    expect(r.notities?.some((n) => n.includes("no value in the last 3 hours"))).toBe(true);
    empty = false;
    const again = await runDriven(call({ stations: ["NL01493"] }), { route: route as never });
    expect(again.stations[0]?.tijd).not.toBeNull();
  });

  test("an outage within the hour serves the stale window", async () => {
    let down = false;
    const { route } = nowRoute({ fail: () => down });
    const r = await runDriven(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        yield* nowLookup({ aantal: 3, stations: ["NL01493"] }, SEED);
        yield* TestClock.adjust("11 minutes");
        down = true;
        return yield* nowLookup({ aantal: 3, stations: ["NL01493"] }, SEED);
      }),
      { route },
    );
    expect(r.stations[0]).toMatchObject({ NO2: 31.5, tijd: "2026-12-20T12:00:00+01:00" });
  });

  test("an outage just after the hour changes is answered from the stale window of the hour before", async () => {
    let down = false;
    const { route } = nowRoute({ fail: () => down });
    const r = await runDriven(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-20T11:55:00Z"));
        yield* nowLookup({ aantal: 3, stations: ["NL01493"] }, SEED);
        // 12:05: the hour key of the first call is gone, the 10 minute TTL has run out
        yield* TestClock.setTime(Date.parse("2026-12-20T12:05:00Z"));
        down = true;
        return yield* nowLookup({ aantal: 3, stations: ["NL01493"] }, SEED);
      }),
      { route },
    );
    expect(r.stations[0]).toMatchObject({ NO2: 31.5, tijd: "2026-12-20T12:00:00+01:00" });
  });

  test("an upstream error with nothing cached fails", async () => {
    const { route } = nowRoute({ fail: () => true });
    const exit = await runDrivenExit(call({ stations: ["NL01493"] }), { route });
    expect(exit._tag).toBe("Failure");
  });

  test("bij: the nearest stations that have data, nearest first, with afstandKm; aantal limits", async () => {
    // Rotterdam: NL01491 (Overschie, no data), NL01493 (data), then Amsterdam NL10636 (data)
    const { route } = nowRoute({ pdok: [51.9392, 4.4357] });
    const r = await runDriven(call({ bij: "Overschie", aantal: 2 }), { route });
    expect(r.bij).toMatchObject({ naam: expect.any(String) });
    expect(r.stations.map((s) => s.nummer)).toEqual(["NL01493", "NL10636"]);
    expect(r.stations[0]?.afstandKm).toBeGreaterThan(0);
    expect(r.stations[0]?.afstandKm).toBeLessThan(r.stations[1]?.afstandKm ?? 0);
    const one = await runDriven(call({ bij: "Overschie", aantal: 1 }), { route });
    expect(one.stations).toHaveLength(1);
  });

  test("bij with no data anywhere lists the nearest with a note", async () => {
    const { route } = nowRoute({ m: [["NL99998", "NO2", 1, "2026-12-20T10:00:00+00:00"]] });
    const r = await runDriven(call({ bij: "Rotterdam", aantal: 1 }), { route });
    expect(r.stations[0]?.tijd).toBeNull();
    expect(r.notities?.join(" ")).toContain("nearest are listed without values");
  });

  test("an ambiguous name lists the numbers and makes no window request", async () => {
    const { route, hits } = nowRoute();
    const exit = await runDrivenExit(call({ stations: ["Rotterdam"] }), { route });
    expect(JSON.stringify(exit)).toContain("NL01491");
    expect(JSON.stringify(exit)).toContain("NL01493");
    expect(hits()).toEqual({ measurements: 0, lki: 0 });
  });

  test("exactly one of stations and bij", async () => {
    const { route } = nowRoute();
    expect(JSON.stringify(await runDrivenExit(call({}), { route }))).toContain("give stations or bij");
    expect(JSON.stringify(await runDrivenExit(call({ stations: ["NL01493"], bij: "Rotterdam" }), { route }))).toContain("not both");
  });

  test("a station without a value at the newest lki hour falls back to its newest lki", async () => {
    const { route } = nowRoute({ l: [["NL10636", 6, "2026-12-20T09:00:00+00:00"]] });
    const r: NowResult = await runDriven(call({ stations: ["NL10636"] }), { route });
    expect(r.stations[0]).toMatchObject({ lki: 6, klasse: "matig" });
    expect(r.achterstand).toContain("NL10636 LKI: last 2026-12-20T10:00:00+01:00");
  });

  test("the LKI rounds up and no lag is noted when the LKI is of the hour of tijd", async () => {
    const { route } = nowRoute({ l: [["NL01493", 3.2, END11], ["NL10636", 2.2, END10]] });
    const r: NowResult = await runDriven(call({ stations: ["NL01493", "NL10636"] }), { route });
    expect(r.stations.map((x) => x.lki)).toEqual([4, 3]);
    expect(r.achterstand?.some((a) => a.includes("LKI"))).toBeFalsy();
  });
});

