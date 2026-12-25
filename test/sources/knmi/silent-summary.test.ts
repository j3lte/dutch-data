/** knmi_summary when KNMI answers a decade chunk without rows (#183): never a sum over the days that did come. */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { UpstreamError } from "../../../src/core/errors.ts";
import { runDriven, type Route } from "../../support/effect.ts";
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
