/** knmi_rain when KNMI answers without rows of a gauge that should have them, or without any at all (#183). */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { UpstreamError } from "../../../src/core/errors.ts";
import { RAIN_STATIONS } from "../../../src/sources/knmi/rain-stations.ts";
import { runDriven, type Route } from "../../support/effect.ts";
import { pdok } from "../pdok/helpers.ts";
import { callE, NOW, notes, rows, withoutRows } from "./fake.ts";
import { rainRoute } from "./rain-fake.ts";

const DAM = "Dam 1, Amsterdam";
const OPEN = "although it was open then: probably a temporary fault at KNMI, not an absence of data.";
const NETWORK = "KNMI returned no gauge data for the last 60 days";

/** A route without the rows of these gauges; the network-wide request (`stns=ALL`) lacks them only when `end` is false. */
function without(stations: readonly number[] | "all", end = true): Route {
  const r = withoutRows(rainRoute(), (u) => (u.searchParams.get("stns") === "ALL" && end ? [] : stations));
  return (u, c) => pdok(u, c) ?? r(u, c);
}
const call = (input: Record<string, unknown>, route: Route) => runDriven(callE("knmi_rain", input), { route });
const failure = (input: Record<string, unknown>, route: Route) => runDriven(Effect.flip(callE("knmi_rain", input)), { route }) as Promise<UpstreamError>;
const codes = (r: Record<string, unknown>) => (r.stations as { code: number }[]).map((s) => s.code);
const MONTH = { stations: ["550"], van: "2025-07", per: "dag" };

describe("a gauge without rows", () => {
  test("is a failure, and after 5 minutes the rows are there", async () => {
    let down = true;
    const route = withoutRows(rainRoute(), () => (down ? "all" : []));
    const got = await runDriven(
      Effect.gen(function* () {
        const e = yield* Effect.flip(callE("knmi_rain", MONTH));
        down = false;
        return { e: e as UpstreamError, r: yield* callE("knmi_rain", MONTH, NOW + 6 * 60_000) };
      }),
      { route },
    );
    expect(got.e).toBeInstanceOf(UpstreamError);
    expect(got.e.message).toBe(`KNMI returned no rows for 550 De Bilt (2025-07-01/2025-07-31), ${OPEN} Try again after 5 minutes; if it stays empty for hours, KNMI may have a gap here.`);
    expect(rows(got.r)).toHaveLength(31);
  });

  test.each(["dag", "maand"])("per %s: the other gauge answers, the note names the silent one", async (per) => {
    const r = await call({ stations: ["550", "666"], van: "2025-07", per }, without([550]));
    expect(new Set(rows(r).map((x) => x.station))).toEqual(new Set([666]));
    expect(notes(r)).toContain("KNMI returned no rows for 550 De Bilt (2025-07-01/2025-07-31)");
    expect(notes(r)).not.toContain("have no value");
    expect(notes(r)).not.toContain("without data left out");
    expect(notes(r)).not.toContain("No values:");
  });

  test("a long period in two requests: the years of a silent one are left out", async () => {
    const r = withoutRows(rainRoute(), (u) => (u.searchParams.get("end")?.startsWith("2025") ? "all" : []));
    const got = await call({ stations: ["550"], van: "1900", tot: "2025", per: "jaar" }, r);
    const years = rows(got).map((x) => x.periode as string);
    expect(years[0]).toBe("1900");
    expect(years.at(-1)! < "2025").toBe(true);
    expect(notes(got)).toContain("Its rows that touch these dates are left out.");
  });

  test("no first or last data day is named next to a missing span", async () => {
    const late = rainRoute((_s, d) => (d < "1910" ? undefined : 5));
    const route = withoutRows(late, (u) => (u.searchParams.get("end")?.startsWith("2025") ? "all" : []));
    const got = await call({ stations: ["550"], van: "1900", tot: "2025", per: "jaar" }, route);
    expect(notes(got)).toContain("without data left out");
    expect(notes(got)).not.toContain("(data ");
  });

  test("a closed gauge after its closure: no fault", async () => {
    const closed = RAIN_STATIONS.find((s) => s.last !== null && s.last < "2000-01-01")!;
    const r = await call({ stations: [String(closed.code)], van: "2025-07", per: "dag" }, without("all"));
    expect(rows(r)).toEqual([]);
    expect(notes(r)).toContain("No values:");
  });

  test("bij: the nearest is silent, another is chosen and the note says why", async () => {
    const input = { bij: DAM, van: "2025-07", per: "maand" };
    const nearest = codes(await call(input, without([])))[0]!;
    const r = await call(input, without([nearest]));
    expect(codes(r)[0]).not.toBe(nearest);
    expect(rows(r)).toHaveLength(1);
    expect(notes(r)).toContain(`KNMI returned no rows for ${nearest} `);
    // passed over, so not in the result, and explained once
    expect(notes(r)).not.toContain("left out");
    expect(notes(r)).not.toContain("too little data");
  });

  test("bij: a nearer gauge silent in one part only, with too few values, gets both notes", async () => {
    const input = { bij: DAM, van: "1900", tot: "2025", per: "jaar" };
    const nearest = codes(await call(input, without([])))[0]!;
    const late = rainRoute((s, d) => (s === nearest && d < "1970" ? undefined : 10));
    const second = withoutRows(late, (u) => (u.searchParams.get("end")?.startsWith("2025") ? [nearest] : []));
    const r = await call(input, (u, c) => pdok(u, c) ?? second(u, c));
    expect(codes(r)[0]).not.toBe(nearest);
    expect(notes(r)).toContain(`KNMI returned no rows for ${nearest} `);
    expect(notes(r)).toMatch(new RegExp(`too little data in this period: [^|]*\\b${nearest} `));
  });

  test("bij: a silent candidate farther than the chosen one is not noted", async () => {
    const input = { bij: DAM, van: "2025-07", per: "maand" };
    const full = await call(input, without([]));
    const others = new URL((full.bron as string[])[0]!).searchParams.get("stns")!.split(":").map(Number).filter((c) => c !== codes(full)[0]);
    expect(others.length).toBeGreaterThan(0);
    const r = await call(input, without(others));
    expect(codes(r)).toEqual(codes(full));
    expect(notes(r)).not.toContain("KNMI returned no rows");
  });

  test("a gauge in the result says its rows are left out", async () => {
    const r = await call({ stations: ["550", "666"], van: "2025-07", per: "dag" }, without([550]));
    expect(notes(r)).toContain("Its rows that touch these dates are left out.");
  });

  test("days that may still come: unsure, and no 'No values'", async () => {
    const r = await call({ stations: ["550"], van: "2026-11", per: "dag" }, without([550]));
    expect(rows(r)).toEqual([]);
    expect(notes(r)).toContain("this can be a temporary fault at KNMI, or the gauge has no data for these days.");
    expect(notes(r)).not.toContain("No values:");
  });

  test("bij: every candidate silent is a fault, not a gauge to replace", async () => {
    const e = await failure({ bij: DAM, van: "2025-07", per: "maand" }, without("all"));
    expect(e).toBeInstanceOf(UpstreamError);
    expect(e.message).toContain("although they were open then");
  });
});

describe("the whole network without rows", () => {
  test("a period that starts after the settled days: a failure", async () => {
    const e = await failure({ stations: ["666"], van: "2026-12-01", per: "dag" }, without("all", false));
    expect(e).toBeInstanceOf(UpstreamError);
    expect(e.message).toBe(`${NETWORK}: probably a temporary fault at KNMI, not an absence of data. Try again after 5 minutes.`);
  });

  test("an older start: rows up to the settled day, with the note", async () => {
    const route = withoutRows(rainRoute(), (u) => (u.searchParams.get("stns") === "ALL" ? "all" : []));
    const r = await call({ stations: ["666"], van: "2026", per: "jaar" }, route);
    expect(rows(r)).toHaveLength(1);
    expect(notes(r)).toContain(`data tot 2026-10-22: ${NETWORK}, probably a temporary fault at KNMI`);
  });
});

describe("the newest day of the network", () => {
  test("an empty answer is asked again after 5 minutes", async () => {
    let down = true;
    const route = withoutRows(rainRoute(), (u) => (down && u.searchParams.get("stns") === "ALL" ? "all" : []));
    const input = { stations: ["666"], van: "2026-11", per: "dag" };
    const got = await runDriven(
      Effect.gen(function* () {
        const e = yield* Effect.flip(callE("knmi_rain", { ...input, van: "2026-12-01", tot: "2026-12-02" }));
        down = false;
        return { e, r: yield* callE("knmi_rain", input, NOW + 6 * 60_000) };
      }),
      { route },
    );
    expect(got.e).toBeInstanceOf(UpstreamError);
    expect(rows(got.r)).toHaveLength(30);
    expect(notes(got.r)).not.toContain(NETWORK);
  });
});
