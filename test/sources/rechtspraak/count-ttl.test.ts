// A count for a period that is over only changes by late publications, so it is cached for a day; the current year and counts without a date range stay at an hour.
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { closedPeriod, count, type Zoek } from "../../../src/sources/rechtspraak/search.ts";
import { runDriven, text, world, type Route } from "../../support/effect.ts";
import { fixture } from "./fixtures.ts";

const route: Route = (u) => (u.pathname === "/uitspraken/zoeken" ? text(fixture("feed-synthetic.xml"), 200, "application/atom+xml") : undefined);
const HOUR = 3_600_000;

/** Count `z` now, 2 hours later and 25 hours later; how many requests each of the three needed. */
async function requests(z: Zoek, start = Date.UTC(2026, 5, 15, 10)): Promise<number[]> {
  const fetched = () => world().calls.filter((c) => c.url.includes("/uitspraken/zoeken")).length;
  return runDriven(
    Effect.gen(function* () {
      const out: number[] = [];
      yield* TestClock.setTime(start);
      yield* count(z);
      out.push(fetched());
      yield* TestClock.adjust(2 * HOUR);
      yield* count(z);
      out.push(fetched());
      yield* TestClock.adjust(23 * HOUR);
      yield* count(z);
      out.push(fetched());
      return out;
    }),
    { route },
  );
}

describe("count TTL", () => {
  test("a closed year is cached for 24 hours", async () => {
    expect(await requests({ datum: ["2025-01-01", "2025-12-31"] })).toEqual([1, 1, 2]);
  });
  test("a closed year stays closed at new year's midnight in Amsterdam", async () => {
    expect(await requests({ datum: ["2025-01-01", "2025-12-31"] }, Date.UTC(2025, 11, 31, 23, 30))).toEqual([1, 1, 2]);
  });
  test("the current year keeps 1 hour", async () => {
    expect(await requests({ datum: ["2026-01-01", "2026-12-31"] })).toEqual([1, 2, 3]);
  });
  test("a range that ends today, no date range, and a modified filter keep 1 hour", async () => {
    expect(await requests({ datum: ["1900-01-01", "2026-06-15"] })).toEqual([1, 2, 3]);
    expect(await requests({})).toEqual([1, 2, 3]);
    expect(await requests({ datum: ["2020-01-01", "2020-12-31"], gewijzigd: ["2020-06-01"] })).toEqual([1, 2, 3]);
  });
});

describe("closedPeriod", () => {
  test.each<[string, Zoek, string, boolean]>([
    ["ends the day before this year starts", { datum: ["2020-01-01", "2025-12-31"] }, "2026-01-01", true],
    ["ends on the first day of this year", { datum: ["2020-01-01", "2026-01-01"] }, "2026-01-01", false],
    ["ends in this year", { datum: ["2026-03-01", "2026-03-31"] }, "2026-12-19", false],
    ["no date range", { type: "Uitspraak" }, "2026-12-19", false],
    ["closed but modified filter", { datum: ["2020-01-01", "2020-12-31"], gewijzigd: ["2020-01-01", "2020-12-31"] }, "2026-12-19", false],
  ])("%s", (_name, z, today, want) => expect(closedPeriod(z, today)).toBe(want));
});
