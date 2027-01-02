/** KNMI's own CSV link behind the refusal of a period that is too long for an answer (#174). */
import { describe, expect, test } from "bun:test";
import { Clock, Effect } from "effect";
import { ToolInputError } from "../../../src/core/errors.ts";
import { addDays } from "../../../src/lib/dates.ts";
import { fetchDaily } from "../../../src/sources/knmi/client.ts";
import { runDriven, text, world, type Route } from "../../support/effect.ts";
import { callE, knmiRoute, NOW } from "./fake.ts";

const DAILY = "https://www.daggegevens.knmi.nl/klimatologie/daggegevens";
const HOURLY = "https://www.daggegevens.knmi.nl/klimatologie/uurgegevens";
const LINK = "KNMI's own CSV";
const HOUR = 3_600_000;

const LONG = { stations: ["260"], van: "2020", tot: "2021" };
const DAYS_HINT = "At most 366 days per call: use knmi_summary for longer spans (per month or year), or split the period.";
const DAYS_MESSAGE = "period of 731 days is too long for daily data";

const failure = (tool: string, input: Record<string, unknown>) => Effect.flip(callE(tool, input)) as Effect.Effect<ToolInputError, never, never>;

async function refusal(input: Record<string, unknown>, tool = "knmi_daily", route: Route = knmiRoute()): Promise<ToolInputError> {
  const e = await runDriven(failure(tool, input), { route });
  expect(e).toBeInstanceOf(ToolInputError);
  return e;
}

const lastLine = (e: ToolInputError) => e.hint?.split("\n").at(-1);
const plain = (e: ToolInputError) => {
  expect(e.message).toBe(DAYS_MESSAGE);
  expect(e.hint).toBe(DAYS_HINT);
};

/** The station list answers `list`, everything else as usual. */
function listRoute(list: () => Response | Promise<Response>): Route {
  const k = knmiRoute();
  return (u, c) => (u.searchParams.get("stns") === "ALL" ? list() : k(u, c));
}
const hang = () => new Promise<Response>(() => {});

describe("the link", () => {
  test("daily: KNMI's CSV of the period from its first day to the latest", async () => {
    const e = await refusal({ stations: ["De Bilt"], van: "1901", tot: "2026" });
    expect(lastLine(e)).toBe(`${DAILY}?stns=260&vars=TG:TN:TX:RH:SQ&start=19010101&end=20261219&fmt=csv`);
    expect(e.hint).toContain("1901-01-01 to 2026-12-19");
    expect(e.hint).toContain("It is saved as result.txt: import it as comma-separated.");
    expect(e.hint).not.toContain("UT");
    expect(world().calls).toHaveLength(1);
    expect(world().calls[0]?.url).toContain("stns=ALL&");
  });

  test("hourly: UT days, so it starts a day early", async () => {
    const e = await refusal({ stations: ["260"], van: "2025" }, "knmi_hourly");
    expect(lastLine(e)).toBe(`${HOURLY}?stns=260&vars=T:RH:FH:FX&start=2024123101&end=2025123100&fmt=csv`);
    expect(e.hint).toContain("2025-01-01 to 2025-12-31");
    expect(e.hint).toContain("Its hours are UT, so it starts a day early.");
    expect(world().calls).toHaveLength(1);
  });

  test("one station by code and by name appears once", async () => {
    const e = await refusal({ ...LONG, stations: ["260", "De Bilt"] });
    expect(lastLine(e)).toContain("?stns=260&");
  });

  test.each([
    ["days", LONG, DAYS_MESSAGE, DAYS_HINT],
    ["rows", { stations: ["260", "380", "240"], van: "2025-01-01", tot: "2025-12-31" }, "1095 rows is more than a call returns (max 1000: stations × days)", "Use knmi_summary for aggregates per month or year, or split the period or ask fewer stations."],
    ["bytes", { stations: ["260", "380", "240"], van: "2025-01-01", tot: "2025-10-01", variabelen: ["temperatuur", "neerslag", "zon", "wind", "luchtdruk", "vocht", "bewolking", "verdamping"] }, "kB of rows", "Ask fewer variabelen or stations, split the period, or use knmi_summary for aggregates."],
  ])("the %s refusal keeps its message and hint in front", async (_n, input, message, hint) => {
    const e = await refusal(input);
    expect(e.message).toContain(message);
    expect(e.hint).toStartWith(`${hint} `);
    expect(lastLine(e)).toStartWith(`${DAILY}?stns=260`);
    expect(world().calls).toHaveLength(1);
  });
});

describe("bij", () => {
  test("daily: says that station codes give a link, without a request", async () => {
    const e = await refusal({ bij: "Utrecht", van: "2020", tot: "2021" });
    expect(e.hint).toBe(`${DAYS_HINT} If the user wants the data as a file: with station codes (knmi_stations) this error also gives a link to KNMI's own CSV of the period.`);
    expect(world().calls).toHaveLength(0);
  });

  test("a period too long for one file: says how many days fit", async () => {
    const e = await refusal({ bij: "Utrecht", van: "2000", tot: "2025" }, "knmi_hourly");
    expect(e.hint).toEndWith("If the user wants the data as a file: with station codes (knmi_stations) and at most 3540 days at a time this error also gives a link to KNMI's own CSV.");
    expect(world().calls).toHaveLength(0);
  });

  test("exactly the days of one file fit", async () => {
    const e = await refusal({ bij: "Utrecht", van: "2000-01-01", tot: addDays("2000-01-01", 3_539) }, "knmi_hourly");
    expect(e.hint).toEndWith("this error also gives a link to KNMI's own CSV of the period.");
  });
});

describe("the limit of one file", () => {
  test.each([
    ["daily, two stations", "knmi_daily", ["260", "380"], "1901-01-01", 42_500],
    ["hourly", "knmi_hourly", ["260"], "2000-01-01", 3_540],
  ])("%s: both sides, and the days named give the link", async (_n, tool, stations, van, max) => {
    const fits = await refusal({ stations, van, tot: addDays(van, max - 1) }, tool);
    expect(lastLine(fits)).toContain("&fmt=csv");
    const over = await refusal({ stations, van, tot: addDays(van, max) }, tool);
    expect(over.hint).toEndWith(`If the user wants the data as a file: ask at most ${max} days at a time for these stations, and this error gives a link to KNMI's own CSV.`);
    expect(over.hint).not.toContain("https:");
    const named = Number(/at most (\d+) days at a time/.exec(over.hint ?? "")?.[1]);
    const again = await refusal({ stations, van, tot: addDays(van, named - 1) }, tool);
    expect(lastLine(again)).toContain("&fmt=csv");
  });
});

describe("the days with data", () => {
  test("a start before the first day is cut", async () => {
    const daily = await refusal({ stations: ["260"], van: "1850", tot: "1910" });
    expect(lastLine(daily)).toContain("&start=19010101&end=19101231&");
    const hourly = await refusal({ stations: ["260"], van: "1940", tot: "1952" }, "knmi_hourly");
    expect(lastLine(hourly)).toContain("&start=1950123101&end=1952123100&");
  });

  test.each([
    ["wholly before it", "knmi_daily", { stations: ["260"], van: "1800", tot: "1900" }],
    ["wholly before the first hour", "knmi_hourly", { stations: ["260"], van: "1940", tot: "1950" }],
    ["wholly after the latest day", "knmi_daily", { stations: ["260"], van: "2027", tot: "2028" }],
    ["wholly after the latest day, bij", "knmi_daily", { bij: "Utrecht", van: "2027", tot: "2028" }],
  ])("%s: the plain refusal, no request", async (_n, tool, input) => {
    const e = await refusal(input, tool);
    expect(e.hint).not.toContain(LINK);
    expect(world().calls).toHaveLength(0);
  });
});

describe("what the station has", () => {
  test("a closed station partly in the period: the link and its years", async () => {
    const e = await refusal({ stations: ["210"], van: "2010", tot: "2020" });
    expect(e.hint).toContain(" 210 VALKENBURG VK has data from 1951 to 2016.");
    expect(lastLine(e)).toContain("?stns=210&");
  });

  test("a station that starts later, and not one that starts in the first year", async () => {
    const e = await refusal({ stations: ["209"], van: "1990", tot: "2010" });
    expect(e.hint).toContain(" 209 IJmond has data from 2001.");
    const same = await refusal({ stations: ["209"], van: "2001", tot: "2010" });
    expect(same.hint).not.toContain("has data from");
    expect(lastLine(same)).toContain("?stns=209&");
  });

  test("a station closed before the period: no link, but why", async () => {
    const e = await refusal({ stations: ["210"], van: "2020", tot: "2021" });
    expect(e.message).toBe(DAYS_MESSAGE);
    expect(e.hint).toBe(`${DAYS_HINT} These stations have no data for this period: 210 VALKENBURG VK has data from 1951 to 2016.`);
  });

  test("a station that starts after the period, although bij was promised a link", async () => {
    const period = { van: "1960", tot: "1970" };
    const promised = await refusal({ bij: "Utrecht", ...period });
    expect(promised.hint).toEndWith("gives a link to KNMI's own CSV of the period.");
    const e = await refusal({ stations: ["278"], ...period });
    expect(e.hint).toBe(`${DAYS_HINT} These stations have no data for this period: 278 Heino has data from 1990.`);
  });

  test("one of two stations closed before the period: the link, and that station's years", async () => {
    const e = await refusal({ stations: ["260", "210"], van: "2020", tot: "2021" });
    expect(e.hint).toContain(" 210 VALKENBURG VK has data from 1951 to 2016.");
    expect(lastLine(e)).toContain("?stns=260:210&");
  });

  test("a station that closed in the last year of the period: no note", async () => {
    const e = await refusal({ stations: ["210"], van: "2015", tot: "2016" });
    expect(e.hint).not.toContain("has data from");
    expect(lastLine(e)).toContain("?stns=210&");
  });

  test("a period over the days and the rows: the days refusal", async () => {
    const e = await refusal({ ...LONG, stations: ["260", "380"] });
    expect(e.message).toBe(DAYS_MESSAGE);
    expect(e.hint).toStartWith(`${DAYS_HINT} `);
  });

  test("an active station without a group is named", async () => {
    const e = await refusal({ stations: ["225"], van: "2020", tot: "2021", variabelen: ["TG", "RH"] });
    expect(e.hint).toMatch(/ 225 \S+ measures no temperatuur, neerslag now\./);
    expect(e.hint).not.toContain("bij");
  });

  test("an unknown station fails as unknown, not with the refusal", async () => {
    const e = await refusal({ ...LONG, stations: ["Atlantis"] });
    expect(e.message).toBe('unknown station "Atlantis"');
  });
});

describe("a station list that does not answer", () => {
  test("HTTP 500: the plain refusal", async () => {
    plain(await refusal(LONG, "knmi_daily", listRoute(() => text("down", 500))));
  });

  test("it hangs: the plain refusal within about 10 s", async () => {
    const timed = Effect.gen(function* () {
      yield* Effect.flip(callE("knmi_daily", { stations: ["260"], van: "2027", tot: "2028" }));
      const start = yield* Clock.currentTimeMillis;
      const e = yield* failure("knmi_daily", LONG);
      return { e, ms: (yield* Clock.currentTimeMillis) - start };
    });
    const { e, ms } = await runDriven(timed, { route: listRoute(hang) });
    plain(e);
    expect(ms).toBeGreaterThanOrEqual(10_000);
    expect(ms).toBeLessThan(12_000);
  });

  test("it hangs, with an expired stored list: the link", async () => {
    let down = false;
    const k = knmiRoute();
    const got = await runDriven(
      Effect.gen(function* () {
        yield* failure("knmi_daily", LONG);
        down = true;
        return yield* Effect.flip(callE("knmi_daily", LONG, NOW + 26 * HOUR));
      }),
      { route: (u, c) => (down ? hang() : k(u, c)) },
    );
    expect(lastLine(got as ToolInputError)).toStartWith(`${DAILY}?stns=260&`);
    expect(world().calls).toHaveLength(2);
  });

  test("the breaker is open: the plain refusal, no request", async () => {
    const got = await runDriven(
      Effect.gen(function* () {
        for (let i = 0; i < 5; i++) yield* Effect.flip(fetchDaily([260], ["TG"], "2026-12-08", "2026-12-10"));
        return yield* failure("knmi_daily", LONG);
      }),
      { route: () => text("<html>moved</html>", 200, "text/html") },
    );
    plain(got);
    expect(world().calls).toHaveLength(5);
  });
});
