import { describe, expect, test } from "bun:test";
import { drive, json, runDriven, testSession, world, type Route } from "../../support/effect.ts";
import { inputJsonSchema } from "../../../src/core/schema.ts";
import { blockKey, chooseStoffen, expectedPerDay, hourEnds, parseStoffen, planTasks, seriesTool, statOf } from "../../../src/sources/lucht/series.ts";
import { DAY_MS, weekBlocks } from "../../../src/sources/lucht/time.ts";
import { loadStations } from "../../../src/sources/lucht/stations.ts";
import { locatieserver } from "../pdok/helpers.ts";
import { atNow, callE, type Gen, HOUR, luchtRoute, NOW, type Obj, viaRunner } from "./call.ts";

// NL49014 Amsterdam-Vondelpark measures NO2, PM10, PM25, O3 (and more); NL49016 Westerpark PM10, PM25, SO2; NL49002 NO, NO2
const VONDEL = "NL49014";
const CORE_GEN: Gen = { formulas: ["NO2", "PM10", "PM25", "O3"], value: (f, e) => (e / HOUR) % 24 + (f === "NO2" ? 0 : 100) };

const route = (g: Gen = CORE_GEN, other?: Route) => luchtRoute(g, other);
const run = (input: Obj, g: Gen = CORE_GEN, now = NOW) => runDriven(atNow(callE(seriesTool, input), now), { route: route(g) });
const calls = (path: string) => world().calls.filter((c) => new URL(c.url).pathname === `/open_api/${path}`).map((c) => new URL(c.url).searchParams);
const rows = (r: Obj, key = "uren") => r[key] as Obj[];
const utc = (s: string) => Date.parse(s);

describe("lucht_series: schema", () => {
  test("accepts the documented examples", async () => {
    const examples: Obj[] = [
      { station: "NL49014" },
      { station: "Vondelpark", stoffen: ["NO2", "PM2.5"], van: "2026-12-01", tot: "2026-12-07" },
      { bij: "Dam 1, Amsterdam", stoffen: ["ozon"], van: "2026-12-10T08:00", tot: "2026-12-10T20:00", samenvatting: true },
      { station: "NL49014", stoffen: ["NO2"], boven: 25 },
    ];
    for (const input of examples) expect(await run(input).then((r) => r.station)).toBeDefined();
  });

  test("rejects a badly written date, 7 stoffen and unknown properties", async () => {
    const bad: Obj[] = [{ station: VONDEL, van: "2026-12-1" }, { station: VONDEL, stoffen: ["NO2", "PM10", "PM25", "O3", "NO", "CO", "SO2"] }, { station: VONDEL, tot: "gisteren" }];
    for (const input of bad) await expect(run(input)).rejects.toBeDefined();
  });

  test("every parameter is described and the description stays short", () => {
    const props = (inputJsonSchema(seriesTool.parameters) as { properties: Record<string, { description?: string }>; required?: string[] }).properties;
    for (const [k, p] of Object.entries(props)) expect([k, Boolean(p.description)]).toEqual([k, true]);
    expect(seriesTool.description.length).toBeLessThan(480);
    expect(seriesTool.description).toContain("lucht_now");
  });
});

describe("blocks and cache keys", () => {
  test("blocks are fixed UTC Mondays; the key does not depend on the period", () => {
    const a = utc("2026-12-09T05:00:00Z");
    const b = utc("2026-12-16T12:00:00Z");
    const blocks = weekBlocks(a, b);
    expect(blocks.map((x) => new Date(x.start).toISOString())).toEqual(["2026-12-07T00:00:00.000Z", "2026-12-14T00:00:00.000Z"]);
    expect(weekBlocks(utc("2026-12-07T00:00:01Z"), utc("2026-12-08T00:00:00Z"))[0]).toEqual(blocks[0]);
    const all = { stoffen: ["NO2", "PM10"], formulas: ["NO2", "PM10"], lki: false, missing: [] };
    const [t1] = planTasks(blocks, all);
    const [t2] = planTasks(weekBlocks(a + DAY_MS, b), all);
    expect(blockKey(VONDEL, t1 as never)).toBe(blockKey(VONDEL, t2 as never));
    expect(blockKey(VONDEL, t1 as never)).toBe(`series:${VONDEL}:${blocks[0]?.start}:all`);
  });

  test("one formula is its own key and request; LKI is a task of its own", () => {
    const blocks = weekBlocks(utc("2026-12-09T05:00:00Z"), utc("2026-12-10T05:00:00Z"));
    expect(planTasks(blocks, { stoffen: ["NO2", "LKI"], formulas: ["NO2"], lki: true, missing: [] }).map((t) => blockKey("X", t))).toEqual([`series:X:${blocks[0]?.start}:NO2`, `series:X:${blocks[0]?.start}:lki`]);
  });

  test("a second call with another van in the same block makes no new request", async () => {
    const s = testSession({ route: route(), clock: "test" });
    try {
      const first = await s.run(drive(atNow(callE(seriesTool, { station: VONDEL, van: "2026-12-08", tot: "2026-12-09" }))));
      const n = world().calls.length;
      const second = await s.run(drive(atNow(callE(seriesTool, { station: VONDEL, van: "2026-12-08T05:00", tot: "2026-12-09T12:00" }))));
      expect(world().calls).toHaveLength(n);
      expect(rows(first)).toHaveLength(48);
      expect(rows(second)).toHaveLength(31);
    } finally {
      await s.dispose();
    }
  });
});

describe("lucht_series: hourly", () => {
  test("default: the last 24 hours, the station's four core stoffen, one row per hour", async () => {
    const r = await run({ station: "Vondelpark" });
    expect(r.station).toMatchObject({ nummer: VONDEL, naam: "Amsterdam-Vondelpark", gemeente: "Amsterdam", lat: expect.any(Number), lon: expect.any(Number) });
    expect(r.periode).toEqual({ van: "2099-12-20T11:30:00+01:00", tot: "2099-12-21T11:30:00+01:00" });
    expect(r.eenheden).toEqual({ NO2: "µg/m³", PM10: "µg/m³", PM25: "µg/m³", O3: "µg/m³" });
    const u = rows(r);
    expect(u).toHaveLength(24);
    expect(u[0]).toEqual({ tijd: "2099-12-20T12:00:00+01:00", NO2: 11, PM10: 111, PM25: 111, O3: 111 });
    expect(u[23]).toEqual({ tijd: "2099-12-21T11:00:00+01:00", NO2: 10, PM10: 110, PM25: 110, O3: 110 });
    expect(r.ongevalideerd).toContain("https://data.rivm.nl/data/luchtmeetnet/");
    expect(r.bronvermelding).toBe("bron: www.luchtmeetnet.nl");
    expect(r.bron).toBe(`https://api.luchtmeetnet.nl/open_api/stations/${VONDEL}`);
    expect(r.lkiNotitie).toBeUndefined();
    expect(r.samenvatting).toBeUndefined();
  });

  test("the current block is fetched up to now; several stoffen are one unfiltered request per block", async () => {
    await run({ station: VONDEL });
    const m = calls("measurements");
    expect(m.length).toBeGreaterThanOrEqual(1);
    for (const p of m) {
      expect(p.has("formula")).toBe(false);
      expect(p.get("station_number")).toBe(VONDEL);
      expect(Date.parse(p.get("end") ?? "")).toBeLessThanOrEqual(NOW);
    }
    expect(m.at(-1)?.get("end")).toBe("2099-12-21T10:30:00Z");
  });

  test("one stof asks with formula=, in the documented parameter order", async () => {
    await run({ station: VONDEL, stoffen: ["pm2.5"] });
    const [first] = calls("measurements");
    expect([...(first?.keys() ?? [])]).toEqual(["station_number", "formula", "start", "end", "page"]);
    expect([first?.get("formula"), first?.get("start")]).toEqual(["PM25", "2099-12-14T00:00:00Z"]);
  });

  test("half-open period: a bare tot day includes its local midnight, van excludes its own", async () => {
    const r = await run({ station: VONDEL, stoffen: ["NO2"], van: "2026-12-10", tot: "2026-12-10" });
    const u = rows(r);
    expect(u).toHaveLength(24);
    expect(u[0]?.tijd).toBe("2026-12-10T01:00:00+01:00");
    expect(u[23]?.tijd).toBe("2026-12-11T00:00:00+01:00");
    expect(r.periode).toEqual({ van: "2026-12-10T00:00:00+01:00", tot: "2026-12-11T00:00:00+01:00" });
  });

  test("a date-time period of 2 hours: two rows, gaps stay as null rows", async () => {
    const g: Gen = { formulas: ["NO2"], value: (_f, e) => (e === utc("2026-12-10T09:00:00Z") ? null : 7) };
    const r = await run({ station: VONDEL, stoffen: ["NO2"], van: "2026-12-10T09:00", tot: "2026-12-10T11:00" }, g);
    expect(rows(r)).toEqual([{ tijd: "2026-12-10T10:00:00+01:00", NO2: null }, { tijd: "2026-12-10T11:00:00+01:00", NO2: 7 }]);
  });

  test("a station without a stof: a note, not an error; nothing at all measured is an error naming what it measures", async () => {
    const r = await run({ station: "NL49016", stoffen: ["PM10", "NO2"] });
    expect(r.eenheden).toEqual({ PM10: "µg/m³" });
    expect(r.notities).toContain("not measured at this station: NO2");
    const out = await runDriven(atNow(viaRunner(seriesTool, { station: "NL49002", stoffen: ["PM10"] })), { route: route() });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("does not measure PM10");
    expect(out.text).toContain("NO, NO2");
  });

  test("default stoffen of a station that measures only some of the core four", async () => {
    const r = await run({ station: "NL49016" });
    expect(Object.keys(r.eenheden as Obj)).toEqual(["PM10", "PM25"]);
  });
});

describe("lucht_series: daily", () => {
  test.each([
    ["spring forward", "2026-03-28", "2026-03-30", [24, 23, 24]],
    ["fall back", "2026-10-24", "2026-10-26", [24, 25, 24]],
  ] as const)("%s: expected hours per local day follow the clock", async (_n, van, tot, expected) => {
    const g: Gen = { formulas: ["NO2"], value: () => 10 };
    const r = await run({ station: VONDEL, stoffen: ["NO2"], van, tot }, g);
    const d = rows(r, "dagen");
    expect(d.map((x) => x.verwacht)).toEqual([...expected]);
    expect(d.map((x) => x.n)).toEqual([...expected]);
    expect(r.uren).toBeUndefined();
    expect(d[0]).toEqual({ stof: "NO2", dag: van, min: 10, gem: 10, max: 10, n: expected[0], verwacht: expected[0] });
  });

  test("a day belongs to the local day its hour STARTED in: the hour ending at local midnight is the earlier day", async () => {
    const g: Gen = { formulas: ["NO2"], value: (_f, e) => (e === utc("2026-12-02T23:00:00Z") ? 99 : 1) };
    const r = await run({ station: VONDEL, stoffen: ["NO2"], van: "2026-12-01", tot: "2026-12-03" }, g);
    const d = rows(r, "dagen");
    expect(d.map((x) => [x.dag, x.max])).toEqual([["2026-12-01", 1], ["2026-12-02", 99], ["2026-12-03", 1]]);
  });

  test("long form with min, gem (1 decimal), max, n per stof and day; 31 days × 5 stoffen is 155 uniform rows", async () => {
    const g: Gen = { formulas: ["NO2", "PM10", "PM25", "O3"], value: (f, e) => (f === "LKI" ? 4 : ((e / HOUR) % 24) / 3) };
    const r = await run({ station: VONDEL, stoffen: ["NO2", "PM10", "PM25", "O3", "LKI"], van: "2099-11-20", tot: "2099-12-20" }, g);
    const d = rows(r, "dagen");
    expect(d).toHaveLength(31 * 5);
    expect(d.find((x) => x.stof === "NO2" && x.dag === "2099-12-01")).toEqual({ stof: "NO2", dag: "2099-12-01", min: 0, gem: 3.8, max: 7.666666666666667, n: 24, verwacht: 24 });
    expect(d.find((x) => x.stof === "LKI")).toMatchObject({ min: 4, gem: 4, max: 4 });
    expect(new Set(d.map((x) => Object.keys(x).join()))).toEqual(new Set(["stof,dag,min,gem,max,n,verwacht"]));
  });

  test("more than 31 days is refused with a pointer to the RIVM data", async () => {
    const out = await runDriven(atNow(viaRunner(seriesTool, { station: VONDEL, van: "2099-11-01", tot: "2099-12-20" })), { route: route() });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("at most 31 days");
    expect(out.text).toContain("data.rivm.nl");
  });
});

describe("lucht_series: requests", () => {
  test("31 days: every request spans at most 7 days; the count per block follows the paging", async () => {
    const g: Gen = { formulas: ["NO2", "PM10", "PM25", "O3", "NO", "CO"], value: () => 5 };
    await run({ station: VONDEL, stoffen: ["NO2", "PM10", "PM25", "O3", "NO", "CO", "LKI"].slice(0, 6), van: "2099-11-20", tot: "2099-12-20" }, g);
    const all = world().calls.map((c) => new URL(c.url)).filter((u) => u.pathname.endsWith("/measurements") || u.pathname.endsWith("/lki"));
    expect(all.length).toBeGreaterThan(0);
    for (const u of all) {
      const span = Date.parse(u.searchParams.get("end") ?? "") - Date.parse(u.searchParams.get("start") ?? "");
      expect(span).toBeLessThanOrEqual(7 * DAY_MS);
      expect(span).toBeGreaterThan(0);
    }
    const starts = new Set(all.map((u) => u.searchParams.get("start")));
    expect(starts.size).toBe(weekBlocks(utc("2099-11-19T23:00:00Z"), utc("2099-12-20T23:00:00Z")).length);
    // 6 stoffen × 168 hours = 1008 rows a block: two pages each
    expect(calls("measurements").filter((p) => p.get("page") === "2")).toHaveLength(starts.size);
  });

  test("a single stof over 31 days: one page a block", async () => {
    await run({ station: VONDEL, stoffen: ["NO2"], van: "2099-11-20", tot: "2099-12-20" });
    const n = world().calls.filter((c) => new URL(c.url).pathname.endsWith("/measurements")).length;
    expect(n).toBe(weekBlocks(utc("2099-11-19T23:00:00Z"), utc("2099-12-20T23:00:00Z")).length);
  });

  test("blocks in the past are cached for a day, so a repeated call costs nothing", async () => {
    const s = testSession({ route: route(), clock: "test" });
    try {
      await s.run(drive(atNow(callE(seriesTool, { station: VONDEL, van: "2026-11-01", tot: "2026-11-20" }))));
      const n = world().calls.length;
      await s.run(drive(atNow(callE(seriesTool, { station: VONDEL, van: "2026-11-01", tot: "2026-11-20" }))));
      expect(world().calls).toHaveLength(n);
    } finally {
      await s.dispose();
    }
  });

  test("an empty current block is not stored; a filled one is", async () => {
    const empty = testSession({ route: route({ formulas: ["NO2"], value: () => null }), clock: "test" });
    try {
      await empty.run(drive(atNow(callE(seriesTool, { station: VONDEL, stoffen: ["NO2"] }))));
      const n = world().calls.length;
      const r = await empty.run(drive(atNow(callE(seriesTool, { station: VONDEL, stoffen: ["NO2"] }))));
      expect(world().calls.length).toBeGreaterThan(n);
      expect(((r.notities ?? []) as string[]).some((x) => x.includes("no values"))).toBe(true);
    } finally {
      await empty.dispose();
    }
    const full = testSession({ route: route(), clock: "test" });
    try {
      await full.run(drive(atNow(callE(seriesTool, { station: VONDEL, stoffen: ["NO2"] }))));
      const n = world().calls.length;
      await full.run(drive(atNow(callE(seriesTool, { station: VONDEL, stoffen: ["NO2"] }))));
      expect(world().calls).toHaveLength(n);
    } finally {
      await full.dispose();
    }
  });

  test("an upstream error is an isError result naming the source", async () => {
    const down: Route = (u, c) => (u.pathname.endsWith("/measurements") ? json({}, 500) : luchtRoute({ formulas: [], value: () => null })(u, c));
    const out = await runDriven(atNow(viaRunner(seriesTool, { station: VONDEL })), { route: down });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("lucht upstream error");
  });
});

describe("lucht_series: summary", () => {
  const g: Gen = {
    formulas: ["NO2"],
    // UTC hour of the day: 5 → -1.5 (negative values stay), 7 → missing, else the hour
    value: (_f, e) => {
      const h = (e / HOUR) % 24;
      return h === 5 ? -1.5 : h === 7 ? null : h;
    },
  };

  test("min and max with their hour, mean, n, ontbrekend and uurBoven", async () => {
    const r = await run({ station: VONDEL, stoffen: ["NO2"], van: "2026-12-10", tot: "2026-12-10", boven: 20 }, g);
    expect(r.samenvatting).toEqual([
      { stof: "NO2", min: -1.5, minTijd: "2026-12-10T06:00:00+01:00", max: 23, maxTijd: "2026-12-11T00:00:00+01:00", gem: 11.4, n: 23, ontbrekend: 1, uurBoven: 3 },
    ]);
    expect(rows(r)).toHaveLength(24);
  });

  test("samenvatting alone has no uurBoven; it also comes with daily rows", async () => {
    const r = await run({ station: VONDEL, stoffen: ["NO2"], van: "2026-12-08", tot: "2026-12-10", samenvatting: true }, g);
    const s = rows(r, "samenvatting");
    expect(s).toHaveLength(1);
    expect(s[0]).not.toHaveProperty("uurBoven");
    expect(s[0]).toMatchObject({ n: 69, ontbrekend: 3, min: -1.5 });
    expect(rows(r, "dagen")).toHaveLength(3);
  });

  test("boven with more than one stof is refused: one threshold has one unit", async () => {
    for (const stoffen of [["NO2", "PM10"], undefined]) {
      const out = await runDriven(atNow(viaRunner(seriesTool, { station: VONDEL, boven: 20, ...(stoffen ? { stoffen } : {}) })), { route: route() });
      expect(out.isError).toBe(true);
      expect(out.text).toContain("ask one stof per call when using boven");
    }
    expect(inputJsonSchema(seriesTool.parameters)).toMatchObject({ properties: { boven: { description: expect.stringContaining("in the stof's unit") } } });
  });

  test("a period that reaches now does not count the not yet published newest hour as missing", async () => {
    // NOW is 10:30 UTC: the hour ending at 10:00 is not published yet (about an hour of lag); everything up to 09:00 is
    const late: Gen = { formulas: ["NO2"], value: (_f, e) => (e > utc("2099-12-21T09:00:00Z") ? null : 5) };
    const r = await run({ station: VONDEL, stoffen: ["NO2"], samenvatting: true }, late);
    expect(rows(r, "samenvatting")[0]).toMatchObject({ n: 23, ontbrekend: 0 });
    expect(rows(r)).toHaveLength(24);
    // a period that ended in the past is complete: the newest hour counts
    const past = await run({ station: VONDEL, stoffen: ["NO2"], samenvatting: true, van: "2099-12-20", tot: "2099-12-20" }, { formulas: ["NO2"], value: () => null });
    expect(rows(past, "samenvatting")[0]).toMatchObject({ n: 0, ontbrekend: 24 });
  });

  test("tot inside the last hour: the hour ending at the last full hour is not counted as missing", async () => {
    // NOW 10:30, tot 10:15: the hour ending 10:00 is unpublished; 09:00 is the last expected
    const late: Gen = { formulas: ["NO2"], value: (_f, e) => (e > utc("2099-12-21T09:00:00Z") ? null : 5) };
    const r = await run({ station: VONDEL, stoffen: ["NO2"], samenvatting: true, van: "2099-12-21T08:00", tot: "2099-12-21T11:15" }, late);
    expect(rows(r, "samenvatting")[0]).toMatchObject({ n: 2, ontbrekend: 0 });
  });

  test("an already published newest hour does not hide a missing hour", async () => {
    // 09:00 is missing while the newest hour (10:00) is there: n 23, ontbrekend 1 of 23 expected
    const g: Gen = { formulas: ["NO2"], value: (_f, e) => (e === utc("2099-12-21T09:00:00Z") ? null : 5) };
    const r = await run({ station: VONDEL, stoffen: ["NO2"], samenvatting: true }, g);
    expect(rows(r, "samenvatting")[0]).toMatchObject({ n: 23, ontbrekend: 1 });
  });

  test("daily: a new local day whose only hour is the newest published one still gets a row", async () => {
    // now 01:30 local (00:30Z) on 2099-12-22: the hour ending 01:00 local (00:00Z) started on the new day
    const now = utc("2099-12-22T00:30:00Z");
    const g: Gen = { formulas: ["NO2"], value: () => 7 };
    const r = await run({ station: VONDEL, stoffen: ["NO2"], van: "2099-12-20" }, g, now);
    const d = rows(r, "dagen");
    expect(d.map((x) => x.dag)).toEqual(["2099-12-20", "2099-12-21", "2099-12-22"]);
    expect(d[2]).toMatchObject({ dag: "2099-12-22", n: 1, verwacht: 0 });
    const none = await run({ station: VONDEL, stoffen: ["NO2"], van: "2099-12-20" }, { formulas: ["NO2"], value: (_f, e) => (e >= utc("2099-12-22T00:00:00Z") ? null : 7) }, now);
    expect(rows(none, "dagen").map((x) => x.dag)).toEqual(["2099-12-20", "2099-12-21"]);
  });

  test("equal extremes keep the earliest hour", () => {
    const s = statOf([[1, 5], [2, 5], [3, 9], [4, 9]]);
    expect([s.minTijd, s.maxTijd]).toEqual([1, 3]);
  });
});

describe("lucht_series: LKI", () => {
  const g: Gen = { formulas: ["NO2"], value: (f, e) => (f === "LKI" ? 3 + ((e / HOUR) % 3) : 20) };

  test("LKI alone comes from /lki, with whole numbers, the unit 'index' and the LKI note", async () => {
    const r = await run({ station: VONDEL, stoffen: ["lki"], van: "2026-12-10T08:00", tot: "2026-12-10T11:00", samenvatting: true }, g);
    expect(calls("measurements")).toHaveLength(0);
    // one block of 169 stamps: 100 rows a page, two pages
    const l = calls("lki");
    expect(l.map((p) => p.get("page"))).toEqual(["1", "2"]);
    expect([...(l[0]?.keys() ?? [])]).toEqual(["station_number", "start", "end", "page"]);
    expect(r.eenheden).toEqual({ LKI: "index" });
    expect(rows(r)).toEqual([{ tijd: "2026-12-10T09:00:00+01:00", LKI: 3 + (8 % 3) }, { tijd: "2026-12-10T10:00:00+01:00", LKI: 3 + (9 % 3) }, { tijd: "2026-12-10T11:00:00+01:00", LKI: 3 + (10 % 3) }]);
    expect(rows(r, "samenvatting")[0]).toMatchObject({ stof: "LKI", min: 3, max: 5, gem: 4, n: 3 });
    expect(r.lkiNotitie).toContain("luchtkwaliteitsindex");
  });

  test("LKI next to NO2: NO2 with formula=, LKI separately, both columns", async () => {
    const r = await run({ station: VONDEL, stoffen: ["NO2", "LKI"], van: "2026-12-10T08:00", tot: "2026-12-10T10:00" }, g);
    expect(calls("measurements")[0]?.get("formula")).toBe("NO2");
    expect(calls("lki").filter((p) => p.get("page") === "1")).toHaveLength(1);
    expect(rows(r)[0]).toEqual({ tijd: "2026-12-10T09:00:00+01:00", NO2: 20, LKI: 5 });
  });
});

describe("lucht_series: station choice", () => {
  test("exactly one of station and bij", async () => {
    for (const input of [{}, { station: VONDEL, bij: "Dam 1, Amsterdam" }]) {
      const out = await runDriven(atNow(viaRunner(seriesTool, input)), { route: route() });
      expect(out.isError).toBe(true);
      expect(out.text).toContain("exactly one of station and bij");
    }
  });

  test("bij: the nearest station that measures the first stof, with its distance", async () => {
    const r = await runDriven(atNow(callE(seriesTool, { bij: "Dam 1, Amsterdam", stoffen: ["O3"] })), { route: route(CORE_GEN, locatieserver) });
    expect(r.bij).toMatchObject({ naam: expect.any(String) });
    const st = r.station as Obj;
    expect(st.gemeente).toBe("Amsterdam");
    expect(typeof st.afstandKm).toBe("number");
    const index = await runDriven(loadStations(), { route: route() });
    expect(index.byNumber.get(st.nummer as string)?.stoffen).toContain("O3");
  });

  test("an unknown or ambiguous station and an unknown stof come with a hint", async () => {
    const msg = async (input: Obj) => (await runDriven(atNow(viaRunner(seriesTool, input)), { route: route() })).text;
    expect(await msg({ station: "Vondelpork" })).toContain("Did you mean");
    expect(await msg({ station: "Amsterdam" })).toContain("matches");
    const stof = await msg({ station: VONDEL, stoffen: ["radon"] });
    expect(stof).toContain('unknown stof "radon"');
    expect(stof).toContain("NO2, NO, O3");
  });

  test("stoffen spellings and duplicates collapse", () => {
    expect(parseStoffen(["no2", "NO2", "PM2.5", "Ozon", "lki"])).toEqual(["NO2", "PM25", "O3", "LKI"]);
    expect(parseStoffen(undefined)).toBeUndefined();
  });

  test("chooseStoffen keeps the asked order and LKI", () => {
    const s = { nummer: "X", naam: "x", gemeente: null, type: "overig" as const, organisatie: null, lat: 1, lon: 1, stoffen: ["NO2", "O3"] };
    expect(chooseStoffen(s, ["LKI", "O3", "PM10"])).toMatchObject({ stoffen: ["LKI", "O3"], missing: ["PM10"], lki: true });
    expect(chooseStoffen({ ...s, stoffen: [] }, ["PM10"]).formulas).toEqual(["PM10"]);
  });
});

describe("output shape", () => {
  test("hourly rows and the summary render as tabular TOON", async () => {
    const out = await runDriven(atNow(viaRunner(seriesTool, { station: VONDEL, stoffen: ["NO2", "PM10"], samenvatting: true }, "toon")), { route: route() });
    expect(out.isError).toBe(false);
    expect(out.text).toContain("uren[24]{tijd,NO2,PM10}:");
    expect(out.text).toContain("samenvatting[2]{stof,min,minTijd,max,maxTijd,gem,n,ontbrekend}:");
  });

  test("daily rows render as one table", async () => {
    const out = await runDriven(atNow(viaRunner(seriesTool, { station: VONDEL, stoffen: ["NO2", "PM10"], van: "2099-12-10", tot: "2099-12-14" }, "toon")), { route: route() });
    expect(out.text).toContain("dagen[10]{stof,dag,min,gem,max,n,verwacht}:");
  });
});

describe("pure helpers", () => {
  test("hourEnds and expectedPerDay", () => {
    expect(hourEnds(utc("2026-12-10T09:30:00Z"), utc("2026-12-10T12:00:00Z")).map((e) => new Date(e).toISOString().slice(11, 16))).toEqual(["10:00", "11:00", "12:00"]);
    expect(hourEnds(utc("2026-12-10T12:00:00Z"), utc("2026-12-10T12:30:00Z"))).toEqual([]);
    const e = expectedPerDay(hourEnds(utc("2026-12-09T23:00:00Z"), utc("2026-12-11T01:00:00Z")));
    expect([...e]).toEqual([["2026-12-10", 24], ["2026-12-11", 2]]);
  });
});
