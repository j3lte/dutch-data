import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { ToolInputError } from "../../../src/core/errors.ts";
import { runDriven, world } from "../../support/effect.ts";
import { callE, defaultCell, knmiRoute, notes, rows, type Cell } from "./fake.ts";

const HOURLY = "https://www.daggegevens.knmi.nl/klimatologie/uurgegevens";

function hourly(input: Record<string, unknown>, cell?: Cell, now?: number) {
  return runDriven(callE("knmi_hourly", input, now), { route: knmiRoute(cell) });
}

function tijden(r: Record<string, unknown>): string[] {
  return rows(r).map((x) => x.tijd as string);
}

describe("knmi_hourly default period and request", () => {
  test("a named active station lacking a measured group gets the unmeasured note", async () => {
    const r = await hourly({ stations: ["340"], van: "2026-12-18", tot: "2026-12-18", variabelen: ["SQ"] });
    expect(notes(r)).toMatch(/340 \S.* measures no zon/);
    expect(notes(r)).toContain("measures no zon: those fields are empty; use bij with variabelen to get the nearest station that measures them");
  });

  test("default: three days ago; UT days van-1 … tot, hours 01 to 00", async () => {
    const r = await hourly({ stations: ["260"] });
    expect(r.bron).toEqual([`${HOURLY}?stns=260&vars=T:RH:FH:FX&start=2026121701&end=2026121800`]);
    expect(rows(r)).toHaveLength(24);
    expect(rows(r)[0]).toMatchObject({ station: 260, tijd: "2026-12-18T01:00:00+01:00" });
    expect(Object.keys(rows(r)[0] ?? {})).toEqual(["station", "tijd", "T", "RH", "FH", "FX"]);
    expect(notes(r)).toContain("hour ending at tijd");
    expect(notes(r)).toContain("2 days behind");
  });

  test("a row belongs to the local date of the hour's start: the hour ending at 00:00 is the previous day's last", async () => {
    const r = await hourly({ stations: ["260"], van: "2026-12-18", tot: "2026-12-18" });
    const t = tijden(r);
    expect(t[0]).toBe("2026-12-18T01:00:00+01:00");
    expect(t.at(-1)).toBe("2026-12-19T00:00:00+01:00");
    expect(t).not.toContain("2026-12-18T00:00:00+01:00");
  });

  test("summer time: both midnight edges at +02:00", async () => {
    const r = await hourly({ stations: ["260"], van: "2026-07-12" });
    expect(rows(r)).toHaveLength(24);
    expect(tijden(r)[0]).toBe("2026-07-12T01:00:00+02:00");
    expect(tijden(r).at(-1)).toBe("2026-07-13T00:00:00+02:00");
  });

  test("spring DST day has 23 rows and skips 02:00", async () => {
    const r = await hourly({ stations: ["260"], van: "2026-03-29" });
    const t = tijden(r);
    expect(t).toHaveLength(23);
    expect(t[0]).toBe("2026-03-29T01:00:00+01:00");
    expect(t[1]).toBe("2026-03-29T03:00:00+02:00");
    expect(t.at(-1)).toBe("2026-03-30T00:00:00+02:00");
  });

  test("autumn DST day has 25 rows and repeats 02:00 once per offset", async () => {
    const r = await hourly({ stations: ["260"], van: "2026-10-25" });
    const t = tijden(r);
    expect(t).toHaveLength(25);
    expect(t.slice(1, 4)).toEqual(["2026-10-25T02:00:00+02:00", "2026-10-25T02:00:00+01:00", "2026-10-25T03:00:00+01:00"]);
    expect(t.at(-1)).toBe("2026-10-26T00:00:00+01:00");
  });

  test("several days are contiguous, nothing doubled at the seams", async () => {
    const r = await hourly({ stations: ["260"], van: "2026-12-16", tot: "2026-12-18" });
    expect(rows(r)).toHaveLength(72);
    expect(new Set(tijden(r)).size).toBe(72);
  });

  test("a period reaching past the latest data is clamped with a note", async () => {
    const r = await hourly({ stations: ["260"], van: "2026-12-19", tot: "2026-12-25", variabelen: ["T"] });
    expect(r.bron).toEqual([`${HOURLY}?stns=260&vars=T&start=2026121801&end=2026121900`]);
    expect(notes(r)).toContain("data tot 2026-12-19");
  });

  test("trace and the rain note", async () => {
    const cell: Cell = (s, d, h, c) => (c === "RH" ? -1 : defaultCell(s, d, h, c));
    const r = await hourly({ stations: ["260"], variabelen: ["RH"] }, cell);
    expect(rows(r).every((x) => x.RH === 0)).toBe(true);
    expect(notes(r)).toContain("-1");
    expect(notes(r)).toContain("knmi_rain has the");
  });

  test("the default period follows the clock", async () => {
    const r = await hourly({ stations: ["260"] }, undefined, Date.parse("2026-12-31T23:30:00Z"));
    expect(tijden(r)[0]).toBe("2026-12-29T01:00:00+01:00");
  });
});

describe("knmi_hourly caps", () => {
  async function failure(input: Record<string, unknown>): Promise<ToolInputError> {
    const e = await runDriven(Effect.flip(callE("knmi_hourly", input)), { route: knmiRoute() });
    expect(e).toBeInstanceOf(ToolInputError);
    return e as ToolInputError;
  }

  test("stations × hours over 1 500", async () => {
    const e = await failure({ stations: ["260", "380", "240"], van: "2026-11-01", tot: "2026-11-31".replace("31", "30") });
    expect(e.message).toContain("2160 rows");
    expect(e.hint).toContain("knmi_daily");
  });

  test("over 31 days", async () => {
    expect((await failure({ stations: ["260"], van: "2026-10-01", tot: "2026-11-05" })).hint).toContain("31 days");
  });

  test("hourly variable names are checked against the hourly table", async () => {
    expect((await failure({ stations: ["260"], variabelen: ["TG"] })).message).toContain("unknown hourly variable");
  });
});

describe("knmi_hourly byte estimate", () => {
  test("all variable groups for many station-hours are refused before any data request", async () => {
    const e = await runDriven(Effect.flip(callE("knmi_hourly", { stations: ["260"], van: "2026-11-01", tot: "2026-11-30", variabelen: ["temperatuur", "neerslag", "zon", "wind", "luchtdruk", "vocht", "bewolking", "weer"] })), { route: knmiRoute() });
    expect(e).toBeInstanceOf(ToolInputError);
    expect((e as ToolInputError).message).toContain("kB of rows");
    // the one request is the station list, for the link to KNMI's own CSV
    expect(world().calls).toHaveLength(1);
    expect(world().calls[0]?.url).toContain("stns=ALL&");
  });
});
