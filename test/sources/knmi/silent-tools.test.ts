/** What the knmi tools say when KNMI answers without rows that should be there (#183). */
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { UpstreamError } from "../../../src/core/errors.ts";
import { runDriven, world, type Route } from "../../support/effect.ts";
import { pdok } from "../pdok/helpers.ts";
import { callE, defaultCell, knmiRoute, NOW, notes, rows, withoutRows, type Cell } from "./fake.ts";

const DAM = "Dam 1, Amsterdam";
const MIN = 60_000;
const YES = "although the station list says it was open then and measures this: probably a temporary fault at KNMI, not an absence of data. Try again after 5 minutes; if it stays empty for hours, KNMI may have a gap here.";
const UNSURE = "this can be a temporary fault at KNMI, or the station has no data for these days. Try again after 5 minutes.";
const EMPTY = "No values:";

const without = (stations: readonly number[] | "all", cell?: Cell): Route => {
  const r = withoutRows(knmiRoute(cell), (u) => (u.searchParams.get("stns") === "ALL" ? [] : stations));
  return (u, c) => pdok(u, c) ?? r(u, c);
};
const call = (tool: string, input: Record<string, unknown>, route: Route) => runDriven(callE(tool, input), { route });
const failure = (tool: string, input: Record<string, unknown>, route: Route) => runDriven(Effect.flip(callE(tool, input)), { route }) as Promise<UpstreamError>;
const codes = (r: Record<string, unknown>) => (r.stations as { code: number }[]).map((s) => s.code);
const dataCalls = () => world().calls.filter((c) => c.url.includes("gegevens?") && !c.url.includes("stns=ALL")).length;

const YESTERYEAR = { stations: ["260"], van: "2025-10-01", tot: "2025-10-02" };

describe.each([["knmi_daily", 2], ["knmi_hourly", 48]])("%s: no rows from a station that should have them", (tool, n) => {
  test("is an upstream error that says so, not an empty result", async () => {
    const e = await failure(tool, YESTERYEAR, without("all"));
    expect(e).toBeInstanceOf(UpstreamError);
    expect(e).toMatchObject({ source: "knmi", status: 0, reason: "network" });
    expect(e.url).toContain("gegevens?stns=260&");
    expect(e.message).toBe(`KNMI returned no rows for 260 De Bilt (2025-10-01/2025-10-02), ${YES}`);
  });

  test("no request within 5 minutes; after them the rows", async () => {
    let down = true;
    const fault = withoutRows(knmiRoute(), (u) => (down && u.searchParams.get("stns") !== "ALL" ? "all" : []));
    const got = await runDriven(
      Effect.gen(function* () {
        yield* Effect.flip(callE(tool, YESTERYEAR));
        yield* Effect.flip(callE(tool, YESTERYEAR, NOW + 4 * MIN));
        const asked = dataCalls();
        down = false;
        const r = yield* callE(tool, YESTERYEAR, NOW + 6 * MIN);
        yield* TestClock.setTime(NOW);
        return { asked, n: rows(r).length, after: dataCalls() };
      }),
      { route: fault },
    );
    expect(got).toEqual({ asked: 1, n, after: 2 });
  });
});

describe("no fault is claimed where no rows are expected", () => {
  test.each<[string, Record<string, unknown>]>([
    ["a station after its closure", { stations: ["210"], van: "2020-01-01", tot: "2020-01-02" }],
    ["a station that does not measure the variable", { stations: ["225"], van: "2025-10-01", tot: "2025-10-02", variabelen: ["TG"] }],
  ])("%s", async (_n, input) => {
    const r = await call("knmi_daily", input, without("all"));
    expect(rows(r)).toEqual([]);
    expect(notes(r)).toContain(EMPTY);
    expect(notes(r)).not.toContain("KNMI returned no rows");
  });

  test("blank cells are an answer", async () => {
    const r = await call("knmi_daily", { stations: ["225"], van: "2025-10-01", tot: "2025-10-02", variabelen: ["TG"] }, without([], () => null));
    expect(rows(r)).toEqual([]);
    expect(notes(r)).toContain(EMPTY);
  });

  test("the latest days: the old note, and the answer is kept as long as before", async () => {
    const input = { stations: ["260"], van: "2026-12-18", tot: "2026-12-19" };
    const got = await runDriven(
      Effect.gen(function* () {
        const r = yield* callE("knmi_daily", input);
        yield* callE("knmi_daily", input, NOW + 60 * MIN);
        return { r, asked: dataCalls() };
      }),
      { route: without("all") },
    );
    expect(notes(got.r)).toContain(EMPTY);
    expect(notes(got.r)).not.toContain("KNMI returned no rows");
    expect(got.asked).toBe(1);
  });
});

describe("some stations answer", () => {
  test("their rows, and a note that names the silent one", async () => {
    const r = await call("knmi_daily", { ...YESTERYEAR, stations: ["260", "380"] }, without([380]));
    expect(rows(r).map((x) => x.station)).toEqual([260, 260]);
    expect(notes(r)).toContain(`KNMI returned no rows for 380 Maastricht Airport (2025-10-01/2025-10-02), ${YES}`);
    expect(notes(r)).not.toContain(EMPTY);
  });

  const input = { bij: DAM, van: "2025-01-01", tot: "2025-01-05", variabelen: ["TG"] };

  test("bij: the nearest is silent, the next one is chosen and the note says why", async () => {
    const nearest = codes(await call("knmi_daily", input, without([])))[0]!;
    const r = await call("knmi_daily", input, without([nearest]));
    expect(codes(r)[0]).not.toBe(nearest);
    expect(rows(r)).toHaveLength(5);
    expect(notes(r)).toContain(`KNMI returned no rows for ${nearest} `);
    expect(notes(r)).toContain(YES);
  });

  test("bij: every candidate silent is a fault, not advice to try another period", async () => {
    const e = await failure("knmi_daily", input, without("all"));
    expect(e).toBeInstanceOf(UpstreamError);
    expect(e.message).toContain("although the station list says they were open then and measure this");
  });

  test("bij inside the profile window: the chosen station silent is a fault", async () => {
    const e = await failure("knmi_daily", { bij: DAM, van: "2026-12-10", tot: "2026-12-12", variabelen: ["TG"] }, without("all"));
    expect(e).toBeInstanceOf(UpstreamError);
  });

  test("bij with blank cells only stays an input error", async () => {
    const e = await failure("knmi_daily", input, without([], () => null));
    expect(e.message).toContain("none of the nearest");
  });
});

describe("station list without values", () => {
  const blank: Route = (u, c) => {
    const r = withoutRows(knmiRoute((s, d, h, code) => defaultCell(s, d, h, code)), () => "all");
    return pdok(u, c) ?? r(u, c);
  };

  test("unsure: an empty result with a hedged note, also with bij, never an error", async () => {
    const named = await call("knmi_hourly", YESTERYEAR, blank);
    expect(rows(named)).toEqual([]);
    expect(notes(named)).toContain(`KNMI returned no rows for 260 De Bilt (2025-10-01/2025-10-02): ${UNSURE}`);
    expect(notes(named)).not.toContain(EMPTY);
    const placed = await call("knmi_daily", { bij: DAM, van: "2025-01-01", tot: "2025-01-05", variabelen: ["TG"] }, blank);
    expect(rows(placed)).toEqual([]);
    expect(codes(placed)).toHaveLength(1);
    expect(notes(placed)).toContain("this can be a temporary fault at KNMI, or the stations have no data for these days.");
    expect(notes(placed)).toContain("What the stations measure is unknown now");
  });
});

describe("what is claimed", () => {
  test("a closed station: the list says it was open, not that it measures this", async () => {
    const e = await failure("knmi_daily", { stations: ["210"], van: "2005-01-01", tot: "2005-01-02" }, without("all"));
    expect(e.message).toContain("210 VALKENBURG VK (2005-01-01/2005-01-02), although the station list says it was open then: probably");
    expect(e.message).not.toContain("measure");
  });

  test.each([
    ["a closed station in its last year, after January", "210", "2016-03-01", "2016-03-05"],
    ["an open station in its first year, before July", "392", "2025-03-01", "2025-03-05"],
  ])("%s: unsure", async (_n, station, van, tot) => {
    const r = await call("knmi_daily", { stations: [station], van, tot }, without("all"));
    expect(rows(r)).toEqual([]);
    expect(notes(r)).toContain(UNSURE);
  });

  test("an error names only the certain stations, each with its span", async () => {
    const e = await failure("knmi_daily", { stations: ["260", "380", "392"], van: "2025-03-01", tot: "2025-03-02" }, without("all"));
    expect(e.message).toContain("260 De Bilt (2025-03-01/2025-03-02), 380 Maastricht Airport (2025-03-01/2025-03-02), although the station list says they were open then and measure this");
    expect(e.message).not.toContain("392");
  });

  test("hourly asks from the day before: the default call without rows is a failure", async () => {
    const e = await failure("knmi_hourly", { stations: ["260"] }, without("all"));
    expect(e).toBeInstanceOf(UpstreamError);
  });
});

describe("bij and the other notes", () => {
  const input = { bij: DAM, van: "2025-01-01", tot: "2025-01-05", variabelen: ["TG"] };
  const candidates = (r: Record<string, unknown>) => new URL((r.bron as string[])[0]!).searchParams.get("stns")!.split(":").map(Number);

  test("a silent candidate farther than the chosen one is not noted", async () => {
    const full = await call("knmi_daily", input, without([]));
    const others = candidates(full).filter((c) => c !== codes(full)[0]);
    const r = await call("knmi_daily", input, without(others));
    expect(codes(r)).toEqual(codes(full));
    expect(notes(r)).not.toContain("KNMI returned no rows");
  });

  test("a silent nearer candidate has its own note only, not also 'lack of data'", async () => {
    const nearest = codes(await call("knmi_daily", input, without([])))[0]!;
    const r = await call("knmi_daily", input, without([nearest]));
    expect(notes(r)).toContain(`KNMI returned no rows for ${nearest} `);
    expect(notes(r)).not.toContain("for lack of data");
  });
});
