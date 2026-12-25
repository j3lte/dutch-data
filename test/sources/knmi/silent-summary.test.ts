/** knmi_summary when KNMI answers a decade chunk without rows (#183): never a sum over the days that did come. */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { UpstreamError } from "../../../src/core/errors.ts";
import { runDriven, type Route } from "../../support/effect.ts";
import { pdok } from "../pdok/helpers.ts";
import { callE, knmiRoute, NOW, notes, rows, withoutRows } from "./fake.ts";

/** A route that lacks the rows of `stations` in the requests for the decade starting in `year`. */
function hole(year: string | null, stations: readonly number[] | "all" = "all"): Route {
  return withoutRows(knmiRoute(), (u) => (year !== null && u.searchParams.get("start")?.startsWith(year) ? stations : []));
}

const call = (input: Record<string, unknown>, route: Route) => runDriven(callE("knmi_summary", input), { route });
const failure = (input: Record<string, unknown>, route: Route) => runDriven(Effect.flip(callE("knmi_summary", input)), { route }) as Promise<UpstreamError>;
const periods = (r: Record<string, unknown>) => rows(r).map((x) => x.periode);
const THREE = { stations: ["260"], van: "1991", tot: "2020", variabelen: ["neerslag"] };
const HOLE = "KNMI returned no rows for 260 De Bilt (2001-01-01/2010-12-31), although";
const LEFT_OUT = "Its rows that touch these dates are left out.";

describe("a silent decade", () => {
  test("periode: no row and no low sum, but a failure", async () => {
    const e = await failure({ ...THREE, per: "periode" }, hole("2001"));
    expect(e).toBeInstanceOf(UpstreamError);
    expect(e.message).toContain(HOLE);
  });

  test("jaar: the other years stay, the note names station and span", async () => {
    const r = await call({ ...THREE, per: "jaar" }, hole("2001"));
    expect(periods(r)).toHaveLength(20);
    expect(periods(r)).not.toContain("2005");
    expect(notes(r)).toContain(HOLE);
    expect(notes(r)).toContain(LEFT_OUT);
    expect(notes(r)).not.toContain("without data left out");
    expect(notes(r)).not.toContain("No values:");
  });

  test("a winter over the decade edge is left out whole", async () => {
    const r = await call({ stations: ["260"], van: "2000", tot: "2002", per: "seizoen", variabelen: ["neerslag"] }, hole("2001"));
    expect(periods(r)).toContain("herfst 2000");
    expect(periods(r)).not.toContain("winter 2000/01");
  });

  test("kalendermaand: the calendar months the span holds are left out", async () => {
    const r = await call({ stations: ["260"], van: "2000-03", tot: "2001-02", per: "kalendermaand", variabelen: ["neerslag"] }, hole("2001"));
    expect(periods(r)).toEqual(["03", "04", "05", "06", "07", "08", "09", "10", "11", "12"]);
  });

  test("two stations: the other keeps its row", async () => {
    const r = await call({ ...THREE, stations: ["260", "380"], per: "periode" }, hole("2001", [380]));
    expect(rows(r).map((x) => x.station)).toEqual([260]);
    expect(notes(r)).toContain("KNMI returned no rows for 380 Maastricht Airport (2001-01-01/2010-12-31)");
  });

  test("a silent last chunk does not end the data at the chunk before it", async () => {
    const r = await call({ stations: ["260"], van: "2019", tot: "2026-12-15", per: "jaar", variabelen: ["neerslag"] }, hole("2021"));
    expect(periods(r)).toEqual(["2019", "2020"]);
    // the clamp of the asked end, not the newest day of the older chunk
    expect(notes(r)).toContain("data tot 2026-12-19");
    expect(notes(r)).not.toContain("data tot 2020");
  });

  test("after 5 minutes the rows are there", async () => {
    let down = true;
    const route = withoutRows(knmiRoute(), () => (down ? "all" : []));
    const input = { ...THREE, per: "periode" };
    const got = await runDriven(
      Effect.gen(function* () {
        yield* Effect.flip(callE("knmi_summary", input));
        down = false;
        return yield* callE("knmi_summary", input, NOW + 6 * 60_000);
      }),
      { route: (u, c) => (u.searchParams.get("stns") === "ALL" ? knmiRoute()(u, c) : route(u, c)) },
    );
    expect(rows(got)).toHaveLength(1);
    expect(rows(got)[0]).toMatchObject({ compleet: true });
  });
});

describe("a missing decade that is not the last one asked", () => {
  // 210 closed in 2016: the decade of 2021 is never asked
  const closed = { stations: ["210"], van: "2001", tot: "2026", variabelen: ["neerslag"] };

  test.each(["periode", "kalendermaand"])("per %s: no short row, a failure", async (per) => {
    const e = await failure({ ...closed, per }, hole("2011"));
    expect(e).toBeInstanceOf(UpstreamError);
    expect(e.message).toContain("210 VALKENBURG VK (2011-01-01/2020-12-31), although the station list says it was open then: probably");
  });

  test("per jaar: the older rows stay, and the data does not end with them", async () => {
    const r = await call({ ...closed, per: "jaar" }, hole("2011"));
    expect(rows(r)).toHaveLength(10);
    expect(notes(r)).not.toContain("data tot 2010");
    expect((r.stations as { dekking: number }[])[0]!.dekking).toBeLessThan(1);
  });
});

describe("what the summary says about a silent decade", () => {
  const profile = (route: Route): Route => (u, c) => (u.searchParams.get("stns") === "ALL" ? knmiRoute()(u, c) : route(u, c));

  test("a group the station does not measure is not claimed", async () => {
    const r = await call({ stations: ["260", "225"], van: "2001", tot: "2010", per: "jaar", variabelen: ["temperatuur"] }, profile(hole("2001", [225])));
    expect(notes(r)).toContain("225 IJmuiden (2001-01-01/2010-12-31): this can be a temporary fault at KNMI, or the station has no data for these days.");
    expect(notes(r)).not.toContain("measures this");
  });

  test("an error leaves out what is unsure", async () => {
    const e = await failure({ stations: ["260", "225"], van: "2001", tot: "2010", per: "jaar", variabelen: ["temperatuur"] }, profile(hole("2001")));
    expect(e.message).toContain("260 De Bilt (2001-01-01/2010-12-31)");
    expect(e.message).not.toContain("225");
  });

  test("each station has its own span", async () => {
    const route = withoutRows(knmiRoute(), (u) => (u.searchParams.get("start")?.startsWith("1991") ? [260] : u.searchParams.get("start")?.startsWith("2001") ? [380] : []));
    const e = await failure({ stations: ["260", "380"], van: "1991", tot: "2010", per: "periode", variabelen: ["neerslag"] }, route);
    expect(e.message).toContain("260 De Bilt (1991-01-01/2000-12-31), 380 Maastricht Airport (2001-01-01/2010-12-31), although");
  });

  test("adjacent decades are one span", async () => {
    const route = withoutRows(knmiRoute(), (u) => (/^(2001|2011)/.test(u.searchParams.get("start") ?? "") ? "all" : []));
    const r = await call({ ...THREE, per: "jaar" }, profile(route));
    expect(notes(r)).toContain("260 De Bilt (2001-01-01/2020-12-31)");
  });

  test("no first or last data day is named next to a missing span", async () => {
    const late: Route = withoutRows(
      knmiRoute((_s, d) => (d < "1995" ? null : 10)),
      (u) => (u.searchParams.get("start")?.startsWith("2001") ? "all" : []),
    );
    const r = await call({ ...THREE, per: "jaar" }, profile(late));
    expect(notes(r)).toContain("without data left out");
    expect(notes(r)).not.toContain("first data");
  });

  test("an unsure result says no 'No values'", async () => {
    const r = await call({ stations: ["225"], van: "2001", tot: "2010", per: "jaar", variabelen: ["temperatuur"] }, profile(hole("2001")));
    expect(rows(r)).toEqual([]);
    expect(notes(r)).toContain("this can be a temporary fault");
    expect(notes(r)).not.toContain("No values:");
  });

  test("bij says when what the stations measure is unknown", async () => {
    const blank = withoutRows(knmiRoute(), () => "all");
    const r = await call({ bij: "Dam 1, Amsterdam", van: "2001", tot: "2002", per: "jaar" }, (u, c) => pdok(u, c) ?? (u.searchParams.get("stns") === "ALL" ? blank(u, c) : knmiRoute()(u, c)));
    expect(notes(r)).toContain("What the stations measure is unknown now");
  });
});

describe("a station that may not have started yet", () => {
  test("a real absence is named next to a fault", async () => {
    const r = await call({ stations: ["392"], van: "2024", tot: "2025-05", per: "maand" }, withoutRows(knmiRoute(), (u) => (u.searchParams.get("stns") === "ALL" ? [] : [392])));
    expect(notes(r)).toContain("392 Horst (2024-01-01/2025-05-31): this can be a temporary fault at KNMI, or the station has no data for these days. Try again after 5 minutes.");
  });

});
