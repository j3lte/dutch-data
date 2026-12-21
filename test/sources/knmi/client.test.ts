import { describe, expect, test } from "bun:test";
import { Effect, Ref } from "effect";
import { TestClock } from "effect/testing";
import { dailyUrl, fetchDaily, fetchHourly, hourlyUrl, knmiToday, SHUTDOWN_MESSAGE, ttlFor } from "../../../src/sources/knmi/client.ts";
import { Breaker } from "../../../src/core/breaker.ts";
import { StaleNotes, type StaleNote } from "../../../src/core/cache/stale.ts";
import { runDrivenExit, runTest, runTestExit, text, world, type Route } from "../../support/effect.ts";
import { fixtureText } from "./helpers.ts";

const NOW = Date.parse("2026-12-21T12:00:00Z");

describe("urls", () => {
  test("daily: stations joined with ':', compact dates", () => {
    expect(dailyUrl([260, 380], ["TG", "RH"], "2025-12-01", "2025-12-03")).toBe("https://www.daggegevens.knmi.nl/klimatologie/daggegevens?stns=260:380&vars=TG:RH&start=20251201&end=20251203");
    expect(dailyUrl("ALL", ["TG"], "2026-12-08", "2026-12-10")).toContain("stns=ALL&vars=TG&");
  });
  test("hourly: start 01, end 00 (end 24 would add the next day)", () => {
    expect(hourlyUrl([260], ["T", "RH"], "2025-03-30", "2025-03-31")).toBe("https://www.daggegevens.knmi.nl/klimatologie/uurgegevens?stns=260&vars=T:RH&start=2025033001&end=2025033100");
  });
});

describe("ttlFor", () => {
  test.each([
    ["ended long ago", "2025-12-31", 30 * 86_400],
    ["ended 31 days ago", "2026-11-20", 30 * 86_400],
    ["ended 30 days ago", "2026-11-21", 3 * 3_600],
    ["recent", "2026-12-19", 3 * 3_600],
  ])("%s", (_n, tot, ttl) => {
    expect(ttlFor(tot, "2026-12-21")).toBe(ttl);
  });
});

const csvRoute = (body: string, status = 200, type = "text/plain"): Route => () => text(body, status, type);

function run<A, E>(e: Effect.Effect<A, E, never> | Effect.Effect<A, E, any>, route: Route) {
  return runTestExit(Effect.andThen(TestClock.setTime(NOW), e) as Effect.Effect<A, E, never>, { route, clock: "test" });
}

describe("fetch", () => {
  test("today comes from Clock", async () => {
    expect(await runTest(Effect.andThen(TestClock.setTime(NOW), knmiToday()), { clock: "test" })).toBe("2026-12-21");
  });

  test("daily: parsed, one GET with the URL", async () => {
    const exit = await run(fetchDaily([260], ["TG"], "2026-12-08", "2026-12-10"), csvRoute(fixtureText("all-daily.csv")));
    expect(exit._tag).toBe("Success");
    expect(world().calls).toHaveLength(1);
    expect(world().calls[0]?.method).toBe("GET");
    expect(world().calls[0]?.url).toContain("daggegevens?stns=260&vars=TG&start=20261208&end=20261210");
  });

  test("hourly parses the hour column", async () => {
    const exit = await run(fetchHourly([260], ["T", "RH", "FH", "FX"], "2025-03-30", "2025-03-31"), csvRoute(fixtureText("hourly-260.csv")));
    expect(exit._tag === "Success" && exit.value.rows.length).toBe(48);
  });

  test.each([
    ["404", csvRoute("not found", 404)],
    ["200 with an HTML page", csvRoute("<!DOCTYPE html><html><body>KNMI has moved</body></html>", 200, "text/html")],
  ])("shutdown: %s gives the KDP message", async (_n, route) => {
    const exit = await run(fetchDaily([260], ["TG"], "2026-12-08", "2026-12-10"), route);
    expect(exit._tag).toBe("Failure");
    const err = exit._tag === "Failure" ? JSON.stringify(exit.cause) : "";
    expect(err).toContain("UpstreamError");
    expect(err).toContain("KNMI Data Platform");
    expect(SHUTDOWN_MESSAGE).toContain("API key needed");
  });
});

describe("an HTML 200 is a failed fetch: counted by the breaker, and a stored answer stands in", () => {
  const HTML = "<!DOCTYPE html><html><body>KNMI has moved</body></html>";
  const switching = (): { route: Route; html: () => void } => {
    let broken = false;
    return { route: () => (broken ? text(HTML, 200, "text/html") : text(fixtureText("all-daily.csv"))), html: () => void (broken = true) };
  };

  test("stale row present: the stored rows answer, with a stale note", async () => {
    const sw = switching();
    const notes: StaleNote[] = [];
    const exit = await runTestExit(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const first = yield* fetchDaily([260], ["TG"], "2026-12-08", "2026-12-10", { ttlSeconds: 60 });
        sw.html();
        yield* TestClock.setTime(NOW + 120_000);
        const ref = yield* Ref.make<StaleNote[]>([]);
        const again = yield* fetchDaily([260], ["TG"], "2026-12-08", "2026-12-10", { ttlSeconds: 60 }).pipe(Effect.provideService(StaleNotes, ref));
        notes.push(...(yield* Ref.get(ref)));
        return [first.rows.length, again.rows.length];
      }),
      { route: sw.route, clock: "test" },
    );
    expect(exit._tag).toBe("Success");
    if (exit._tag === "Success") expect(exit.value[1]).toBe(exit.value[0]);
    expect(notes).toHaveLength(1);
  });

  test("no stale row: the shutdown message, and each failure counts for the breaker", async () => {
    const exit = await run(fetchDaily([260], ["TG"], "2026-12-08", "2026-12-10"), csvRoute(HTML, 200, "text/html"));
    expect(exit._tag).toBe("Failure");
    const err = exit._tag === "Failure" ? JSON.stringify(exit.cause) : "";
    expect(err).toContain(SHUTDOWN_MESSAGE.slice(0, 40));
    expect(err).toContain("503");
  });

  test("five HTML 200s in a row open the breaker; no retries, then calls are refused unrun", async () => {
    const exit = await runDrivenExit(
      Effect.gen(function* () {
        for (let i = 0; i < 5; i++) yield* Effect.flip(fetchDaily([260], ["TG"], "2026-12-08", "2026-12-10", { ttlSeconds: 60 }));
        const calls = world().calls.length;
        const state = yield* Breaker.use((b) => b.state("knmi"));
        const sixth = yield* Effect.flip(fetchDaily([260], ["TG"], "2026-12-08", "2026-12-10", { ttlSeconds: 60 }));
        return { calls, state: state._tag, sixth: sixth._tag, after: world().calls.length };
      }),
      { route: csvRoute(HTML, 200, "text/html"), clock: "test" },
    );
    expect(exit._tag).toBe("Success");
    if (exit._tag === "Success") expect(exit.value).toEqual({ calls: 5, state: "open", sixth: "SourceUnavailable", after: 5 });
  });

  test("breaker open and a stored row: the stored rows still answer", async () => {
    const sw = switching();
    const exit = await runDrivenExit(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const first = yield* fetchDaily([260], ["TG"], "2026-12-08", "2026-12-10", { ttlSeconds: 60 });
        sw.html();
        yield* TestClock.setTime(NOW + 120_000);
        for (let i = 0; i < 5; i++) yield* fetchDaily([260], ["TG"], "2026-12-08", "2026-12-10", { ttlSeconds: 60 });
        const state = yield* Breaker.use((b) => b.state("knmi"));
        const again = yield* fetchDaily([260], ["TG"], "2026-12-08", "2026-12-10", { ttlSeconds: 60 });
        return { first, again, state: state._tag };
      }),
      { route: sw.route, clock: "test" },
    );
    expect(exit._tag).toBe("Success");
    if (exit._tag === "Success") {
      expect(exit.value.state).toBe("open");
      expect(exit.value.first.rows.length).toBeGreaterThan(0);
      expect(exit.value.again.rows).toEqual(exit.value.first.rows);
    }
  });
});
