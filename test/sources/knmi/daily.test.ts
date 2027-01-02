import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { ToolInputError } from "../../../src/core/errors.ts";
import { runDriven, world } from "../../support/effect.ts";
import { pdok } from "../pdok/helpers.ts";
import { defaultCell, callE, knmiRoute, notes, rows, withoutSun, type Cell } from "./fake.ts";

const DAILY = "https://www.daggegevens.knmi.nl/klimatologie/daggegevens";
const route = knmiRoute();

function daily(input: Record<string, unknown>, cell?: Cell, extra = false) {
  const r = knmiRoute(cell);
  return runDriven(callE("knmi_daily", input), { route: extra ? (u, c) => pdok(u, c) ?? r(u, c) : r });
}

async function failure(input: Record<string, unknown>, tool = "knmi_daily"): Promise<ToolInputError> {
  const e = await runDriven(Effect.flip(callE(tool, input)), { route });
  expect(e).toBeInstanceOf(ToolInputError);
  return e as ToolInputError;
}

/** A refusal with a link asks for the station list and nothing else. */
function expectListOnly(): void {
  expect(world().calls).toHaveLength(1);
  expect(world().calls[0]?.url).toContain("stns=ALL&");
}

describe("knmi_daily output", () => {
  test("default period: the 31 days ending two days ago, one request, uniform converted rows", async () => {
    const r = await daily({ stations: ["260", "De Bilt"] });
    expect(r.stations).toEqual([{ code: 260, naam: "De Bilt" }]);
    expect(r.bron).toEqual([`${DAILY}?stns=260&vars=TG:TN:TX:RH:SQ&start=20261119&end=20261219`]);
    expect(rows(r)).toHaveLength(31);
    expect(rows(r)[0]).toEqual({ station: 260, datum: "2026-11-19", TG: 12.1, TN: 12.1, TX: 12.1, RH: 12.1, SQ: 12.1 });
    expect(rows(r).at(-1)?.datum).toBe("2026-12-19");
    expect(Object.keys(r.variabelen as object)).toEqual(["TG", "TN", "TX", "RH", "SQ"]);
    expect(world().calls.filter((c) => c.url.includes("daggegevens?"))).toHaveLength(2);
  });

  test("the period end behind the latest data day is clamped with a note, never an error", async () => {
    const r = await daily({ stations: ["260"], van: "2026-12-15", tot: "2026-12-25", variabelen: ["TG"] });
    expect(r.bron).toEqual([`${DAILY}?stns=260&vars=TG&start=20261215&end=20261219`]);
    expect(rows(r)).toHaveLength(5);
    expect(notes(r)).toContain("data tot 2026-12-19");
  });

  test("a period wholly after the latest day: no data request, empty rows, a reason", async () => {
    const r = await daily({ stations: ["260"], van: "2026-12-20", tot: "2026-12-21" });
    expect(rows(r)).toEqual([]);
    expect(r.bron).toEqual([]);
    expect(notes(r)).toContain("data tot 2026-12-19");
    expect(world().calls).toHaveLength(1);
  });

  test("YYYY-MM covers the month; groups expand to codes", async () => {
    const r = await daily({ stations: ["260", "380"], van: "2025-12", variabelen: ["wind"] });
    expect(r.bron).toEqual([`${DAILY}?stns=260:380&vars=FG:FHX:FXX:DDVEC&start=20251201&end=20251231`]);
    expect(rows(r)).toHaveLength(62);
    expect(rows(r).map((x) => x.station)).toEqual([...Array(31).fill(260), ...Array(31).fill(380)]);
  });

  test("trace -1 shows 0 with a note; a missing value stays null", async () => {
    const cell: Cell = (s, d, h, c) => (c === "RH" ? (d === "2025-12-02" ? -1 : d === "2025-12-03" ? null : 5) : defaultCell(s, d, h, c));
    const r = await daily({ stations: ["260"], van: "2025-12-01", tot: "2025-12-03", variabelen: ["TG", "RH"] }, cell);
    expect(rows(r).map((x) => x.RH)).toEqual([0.5, 0, null]);
    expect(notes(r)).toContain("-1");
  });

  test("notes only when relevant: rain note with neerslag, none without", async () => {
    const withRain = await daily({ stations: ["260"], van: "2025-12-01", tot: "2025-12-03" });
    expect(notes(withRain)).toContain("knmi_rain has the");
    expect(notes(withRain)).not.toContain("-1 (");
    const without = await daily({ stations: ["260"], van: "2025-12-01", tot: "2025-12-03", variabelen: ["TG"] });
    expect(without.notities).toBeUndefined();
  });

  test("the non-homogenised warning only for periods over a year", async () => {
    const long = await daily({ stations: ["260"], van: "2025-12-19", tot: "2026-12-19", variabelen: ["TG"] });
    expect(rows(long)).toHaveLength(366);
    expect(notes(long)).toContain("not homogenised");
  });

  test("a closed station resolves with a note pointing at bij", async () => {
    const r = await daily({ stations: ["Valkenburg"], van: "2010-01-01", tot: "2010-01-02", variabelen: ["TG"] });
    expect(r.stations).toEqual([{ code: 210, naam: "VALKENBURG VK" }]);
    expect(notes(r)).toContain("bij");
  });

  test("a named active station lacking a measured group gets the unmeasured note", async () => {
    const r = await daily({ stations: ["340"], van: "2025-12-01", tot: "2025-12-02", variabelen: ["SQ"] });
    expect(notes(r)).toMatch(/340 \S.* measures no zon/);
    expect(notes(r)).toContain("measures no zon: those fields are empty; use bij with variabelen to get the nearest station that measures them");
    expect(notes(await daily({ stations: ["260"], van: "2025-12-01", tot: "2025-12-02", variabelen: ["SQ"] }))).not.toContain("measures no");
  });

  test("a station without the variables: rows left out, a reason", async () => {
    const cell: Cell = (s, d, h, c) => (s === 225 ? null : defaultCell(s, d, h, c));
    const r = await daily({ stations: ["225"], van: "2025-12-01", tot: "2025-12-02", variabelen: ["TG"] }, cell);
    expect(rows(r)).toEqual([]);
    expect(r.variabelen).toBeUndefined();
    expect(notes(r)).toContain("2 rows without any value left out");
    expect(notes(r)).toContain("knmi_stations");
  });
});

describe("knmi_daily input errors", () => {
  test("exactly one of stations and bij", async () => {
    expect((await failure({})).message).toContain("stations or bij");
    expect((await failure({ stations: ["260"], bij: "Utrecht" })).message).toContain("stations or bij");
  });

  test("too many rows: the hint names knmi_summary and splitting", async () => {
    const e = await failure({ stations: ["260", "380", "240"], van: "2025-01-01", tot: "2025-12-31" });
    expect(e.message).toContain("1095 rows");
    expect(e.hint).toContain("knmi_summary");
    expect(e.hint).toContain("split");
    expectListOnly();
  });

  test("variables are priced in bytes before any data request: all codes for many station-days are refused", async () => {
    const e = await failure({ stations: ["260", "380", "240"], van: "2025-01-01", tot: "2025-10-01", variabelen: ["temperatuur", "neerslag", "zon", "wind", "luchtdruk", "vocht", "bewolking", "verdamping"] });
    expect(e.message).toContain("kB of rows");
    expect(e.hint).toContain("variabelen");
    expectListOnly();
  });

  test("a period over 366 days, a bad variable, an unknown station", async () => {
    expect((await failure({ stations: ["260"], van: "2020", tot: "2021" })).hint).toContain("knmi_summary");
    expect((await failure({ stations: ["260"], variabelen: ["tempratuur"] })).hint).toContain("temperatuur");
    expect((await failure({ stations: ["Atlantis"] })).hint).toContain("knmi_stations");
  });
});

describe("knmi_daily with bij", () => {
  const DAM = "Dam 1, Amsterdam";

  test("a period inside the profile window: the profile decides, one data request for one station", async () => {
    const r = await daily({ bij: DAM, van: "2026-12-10", tot: "2026-12-15", variabelen: ["TG"] }, undefined, true);
    const st = (r.stations as { code: number; afstandKm: number; dekking: number }[])[0];
    expect(st?.afstandKm).toBeGreaterThan(0);
    expect(st?.dekking).toBe(1);
    expect(r.plaats).toContain("Dam");
    const data = world().calls.filter((c) => c.url.includes("daggegevens?") && !c.url.includes("stns=ALL"));
    expect(data).toHaveLength(1);
    expect(data[0]?.url).toContain(`stns=${st?.code}&`);
    expect(rows(r)).toHaveLength(6);
  });

  test("default variabelen need only the temperature: the nearest station without zon is still picked; asking for zon skips it", async () => {
    const r = withoutSun(knmiRoute(), [240]);
    const run = (input: Record<string, unknown>) => runDriven(callE("knmi_daily", input), { route: (u, c) => pdok(u, c) ?? r(u, c) });
    const dflt = await run({ bij: DAM, van: "2026-12-10", tot: "2026-12-12" });
    expect((dflt.stations as { code: number }[])[0]?.code).toBe(240);
    expect(notes(dflt)).toContain("240 Schiphol Airport measures no zon: those fields are empty; name variabelen to get the nearest station that measures them");
    const explicit = await run({ bij: DAM, van: "2026-12-10", tot: "2026-12-12", variabelen: ["TG", "SQ"] });
    expect((explicit.stations as { code: number }[])[0]?.code).toBe(257);
    expect(notes(explicit)).not.toContain("measures no zon: those fields");
    expect(notes(explicit)).toContain("nearer stations not used: 240 Schiphol Airport (9.4 km, measures no zon)");
  });

  test("an older period: the candidates are fetched together, the one with data wins, the skipped one is named", async () => {
    const first = await daily({ bij: DAM, van: "2025-01-01", tot: "2025-01-05", variabelen: ["TG"] }, undefined, true);
    const nearest = (first.stations as { code: number }[])[0]?.code ?? 0;
    const cell: Cell = (s, d, h, c) => (s === nearest ? null : defaultCell(s, d, h, c));
    const r = await daily({ bij: DAM, van: "2025-01-01", tot: "2025-01-05", variabelen: ["TG"] }, cell, true);
    const st = (r.stations as { code: number; dekking: number }[])[0];
    expect(st?.code).not.toBe(nearest);
    expect(st?.dekking).toBe(1);
    expect((r.bron as string[])[0]).toContain(":");
    expect(notes(r)).toContain("nearer stations skipped");
    expect(notes(r)).toContain(`${nearest} `);
    expect(rows(r).every((x) => x.station === st?.code)).toBe(true);
  });

  test("no candidate has values: an input error naming the stations tried", async () => {
    const e = await runDriven(Effect.flip(callE("knmi_daily", { bij: DAM, van: "2025-01-01", tot: "2025-01-05", variabelen: ["TG"] })), { route: (u, c) => pdok(u, c) ?? knmiRoute(() => null)(u, c) });
    expect(e).toBeInstanceOf(ToolInputError);
    expect((e as ToolInputError).message).toContain("none of the nearest");
    expect((e as ToolInputError).hint).toContain("Tried:");
  });
});
