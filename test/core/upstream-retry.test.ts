import { describe, expect, test } from "bun:test";
import { Clock, Effect, Exit, Fiber, Ref } from "effect";
import { Breaker } from "../../src/core/breaker.ts";
import { StaleNotes, type StaleNote } from "../../src/core/cache/stale.ts";
import { staleLines } from "../../src/core/runner.ts";
import { TestClock } from "effect/testing";
import { withDeadline } from "../../src/core/deadline.ts";
import { isCounted, isFallbackEligible, SourceUnavailable, UpstreamError } from "../../src/core/errors.ts";
import { UpstreamSettings } from "../../src/core/http/settings.ts";
import { Upstream, type RequestSpec } from "../../src/core/http/upstream.ts";
import { json, runTest, runTestExit, text, world } from "../support/effect.ts";

const T = { clock: "test" } as const;
const URL_X = "https://example.org/x";

/** Lets the fake fetch's promises and other real macrotasks settle. */
const flush = Effect.promise(() => new Promise<void>((r) => setTimeout(r, 1)));

function status(spec: Omit<RequestSpec, "url"> & { url?: string }) {
  return Upstream.use((u) => u.request({ url: URL_X, ...spec })).pipe(Effect.map((r) => r.status));
}

/** Run `effect` in a fiber, advancing the TestClock in `stepMs` steps until it is done; its exit and the clock time it ended at. */
function drive<A, E, R>(effect: Effect.Effect<A, E, R>, stepMs = 100, maxSteps = 20_000) {
  return Effect.gen(function* () {
    const timed = Effect.exit(effect).pipe(Effect.flatMap((exit) => Effect.map(Clock.currentTimeMillis, (at) => ({ exit, at }))));
    const fiber = yield* Effect.forkChild(timed);
    for (let i = 0; i < maxSteps; i++) {
      yield* flush;
      if (fiber.pollUnsafe()) return yield* Fiber.join(fiber);
      yield* TestClock.adjust(stepMs);
    }
    throw new Error("fiber did not finish");
  });
}

function failure<A, E>(exit: Exit.Exit<A, E>): E {
  if (Exit.isSuccess(exit)) throw new Error("expected a failure");
  const reason = exit.cause.reasons.find((r) => r._tag === "Fail");
  if (!reason || reason._tag !== "Fail") throw new Error("expected a Fail reason");
  return reason.error;
}

function calls(): number {
  return world().calls.length;
}

describe("Upstream.request", () => {
  test("sends the User-Agent", async () => {
    await runTest(status({ source: "t" }), { route: () => json({ ok: true }) });
    expect(world().calls[0]?.headers["user-agent"]).toMatch(/^dutch-data\/\S+ \(\+https:\/\/github\.com\/j3lte\/dutch-data\)$/);
    expect(Object.keys(world().calls[0]?.headers ?? {})).toEqual(["user-agent"]);
  });

  test("503, 503, 200: success after two retries, counted in stats", () =>
    runTest(
      Effect.gen(function* () {
        const { exit } = yield* drive(status({ source: "tk" }));
        expect(Exit.isSuccess(exit) && exit.value).toBe(200);
        expect(calls()).toBe(3);
        const stats = yield* Upstream.use((u) => u.stats());
        expect(stats.tk).toEqual({ calls: 3, bytes: 0, retries: 2 });
      }),
      { ...T, route: () => (calls() < 3 ? text("busy", 503) : json({})) },
    ));

  test("404 fails at once with reason status; allowStatus returns it", async () => {
    const exit = await runTestExit(status({ source: "t" }), { route: () => text("nope", 404) });
    const err = failure(exit);
    expect(err).toBeInstanceOf(UpstreamError);
    expect(err).toMatchObject({ status: 404, reason: "status", source: "t", url: URL_X });
    expect(err.message).toBe("404: nope");
    expect(calls()).toBe(1);
    expect(await runTest(status({ source: "t", allowStatus: [404] }), { route: () => text("nope", 404) })).toBe(404);
  });

  test("gives up after the configured retries with the status and the start of the body", () =>
    runTest(
      Effect.gen(function* () {
        const { exit } = yield* drive(status({ source: "t", retries: 2 }));
        expect(failure(exit)).toMatchObject({ status: 500, reason: "status", message: "500: down" });
        expect(calls()).toBe(3);
      }),
      { ...T, route: () => text("down", 500) },
    ));

  test("network errors are retried; the last one is the error", () =>
    runTest(
      Effect.gen(function* () {
        const { exit } = yield* drive(status({ source: "t", retries: 1 }));
        expect(failure(exit)).toMatchObject({ status: 0, reason: "network", message: "fetch failed" });
        expect(calls()).toBe(2);
      }),
      {
        ...T,
        route: () => {
          throw new TypeError("fetch failed");
        },
      },
    ));

  test("a hanging attempt times out after the route timeout", () =>
    runTest(
      Effect.gen(function* () {
        const { exit, at } = yield* drive(status({ source: "t", retries: 0 }), 1000);
        expect(failure(exit)).toMatchObject({ status: 0, reason: "timeout", message: "timeout after 15000 ms" });
        expect(at).toBe(15_000);
      }),
      { ...T, route: () => new Promise<Response>(() => undefined) },
    ));

  test("Retry-After: 2 is honoured", () =>
    runTest(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(status({ source: "t" }));
        yield* flush;
        expect(calls()).toBe(1);
        yield* TestClock.adjust(1999);
        yield* flush;
        expect(calls()).toBe(1);
        yield* TestClock.adjust(1);
        yield* flush;
        expect(calls()).toBe(2);
        expect(yield* Fiber.join(fiber)).toBe(200);
      }),
      { ...T, route: () => (calls() === 1 ? new Response("slow", { status: 429, headers: { "retry-after": "2" } }) : json({})) },
    ));

  test("Retry-After as an HTTP date is honoured", () =>
    runTest(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(status({ source: "t" }));
        yield* flush;
        yield* TestClock.adjust(2999);
        yield* flush;
        expect(calls()).toBe(1);
        yield* TestClock.adjust(1);
        yield* flush;
        expect(calls()).toBe(2);
        expect(yield* Fiber.join(fiber)).toBe(200);
      }),
      {
        ...T,
        // the TestClock starts at epoch 0
        route: () => (calls() === 1 ? new Response("", { status: 503, headers: { "retry-after": new Date(3000).toUTCString() } }) : json({})),
      },
    ));

  test("Retry-After: 120 fails fast", async () => {
    const exit = await runTestExit(status({ source: "t" }), {
      route: () => new Response("slow down", { status: 429, headers: { "retry-after": "120" } }),
    });
    expect(failure(exit)).toMatchObject({ status: 429, reason: "status", message: "rate limited; retry after 120 s" });
    expect(calls()).toBe(1);
  });

  test("an invalid URL is refused without a call", async () => {
    const exit = await runTestExit(Upstream.use((u) => u.request({ source: "t", url: "not a url" })));
    expect(failure(exit)).toMatchObject({ reason: "refused", message: "not a valid URL" });
    expect(calls()).toBe(0);
  });
});

describe("Upstream throttle", () => {
  const throttle = { key: "t", perSecond: 2 };

  test("perSecond 2: three calls start at 0, 500 and 1000 ms", () =>
    runTest(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(Effect.all([0, 1, 2].map(() => status({ source: "t", throttle })), { concurrency: "unbounded" }));
        const seen: number[] = [];
        for (let t = 0; t <= 1000; t += 100) {
          yield* flush;
          seen.push(calls());
          yield* TestClock.adjust(100);
        }
        // calls at t = 0, 100, ..., 1000
        expect(seen).toEqual([1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 3]);
        expect(yield* Fiber.join(fiber)).toEqual([200, 200, 200]);
      }),
      { ...T, route: () => json({}) },
    ));

  test("a full queue answers from the stored value with a stale line; the breaker does not count it", () =>
    runTest(
      Effect.gen(function* () {
        const settings = { ...(yield* UpstreamSettings), maxQueueWaitMs: 150 };
        const q = { key: "q", perSecond: 10 };
        const cached = Upstream.use((u) => u.json<{ ok: number }>({ source: "t", url: URL_X, throttle: q, cache: { key: "k", ttlSeconds: 60 } }));
        const one = status({ source: "t", throttle: q });
        const notes = yield* Ref.make<StaleNote[]>([]);
        const run = <A, E, R>(e: Effect.Effect<A, E, R>) => e.pipe(Effect.provideService(UpstreamSettings, settings), Effect.provideService(StaleNotes, notes));
        expect(yield* run(cached)).toEqual({ ok: 1 });
        yield* TestClock.adjust("2 minutes");
        // two callers hold the next slots (now and +100 ms): the third would wait 200 ms > 150
        const holders = yield* Effect.forkChild(run(Effect.all([one, one], { concurrency: "unbounded" })));
        yield* flush;
        expect(yield* run(cached)).toEqual({ ok: 1 });
        const [note] = yield* Ref.get(notes);
        expect(note?.reason).toContain("too many queued requests");
        expect(staleLines(yield* Ref.get(notes), yield* Clock.currentTimeMillis)).toEqual([`stale: t data from ${new Date(0).toISOString().slice(0, 16)}Z (2 min old); ${note?.reason}`]);
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(holders);
        expect(yield* Breaker.use((b) => b.size())).toBe(0);
      }),
      { ...T, route: () => json({ ok: 1 }) },
    ));

  test("a slot further away than maxQueueWaitMs is refused and reserves nothing", () =>
    runTest(
      Effect.gen(function* () {
        const settings = { ...(yield* UpstreamSettings), maxQueueWaitMs: 150 };
        const t10 = { key: "q", perSecond: 10 };
        const one = status({ source: "t", throttle: t10 }).pipe(Effect.provideService(UpstreamSettings, settings), Effect.exit);
        const { exit } = yield* drive(Effect.all([one, one, one], { concurrency: "unbounded" }), 10);
        const exits = Exit.isSuccess(exit) ? exit.value : [];
        expect(exits.map((e) => e._tag)).toEqual(["Success", "Success", "Failure"]);
        expect(failure(exits[2] as Exit.Exit<number, UpstreamError | SourceUnavailable>)).toMatchObject({
          source: "t",
          reason: "overloaded",
          message: "too many queued requests (next slot in 1 s); try again later",
        });
        // the refusal reserved nothing: at t = 100 the next caller waits for slot 200 only
        const done = yield* drive(one, 10);
        expect(done.at).toBe(200);
      }),
      { ...T, route: () => json({}) },
    ));

  test("a window of 3 per 10 s: the 4th request waits until the first start + 10 s", () =>
    runTest(
      Effect.gen(function* () {
        const settings = { ...(yield* UpstreamSettings), maxQueueWaitMs: 60_000 };
        const throttle = { key: "w", perSecond: 1000, window: { max: 3, ms: 10_000 } };
        const one = status({ source: "t", throttle }).pipe(Effect.provideService(UpstreamSettings, settings));
        const first = yield* drive(Effect.all([one, one, one], { concurrency: "unbounded" }), 10);
        expect(first.at).toBeLessThan(10);
        const fourth = yield* drive(one, 100);
        expect(Exit.isSuccess(fourth.exit)).toBe(true);
        expect(fourth.at).toBe(10_000);
        expect(calls()).toBe(4);
      }),
      { ...T, route: () => json({}) },
    ));

  test("a slot beyond the deadline fails with reason deadline", () =>
    runTest(
      withDeadline(
        "t",
        10,
      )(
        Effect.gen(function* () {
          const slow = { key: "d", perSecond: 0.1 }; // 10 s apart
          yield* status({ source: "t", throttle: slow });
          return yield* Effect.flip(status({ source: "t", throttle: slow }));
        }),
      ),
      { ...T, route: () => json({}) },
    ).then((err) => {
      expect(err).toMatchObject({ reason: "deadline" });
      expect(calls()).toBe(1);
    }));
});

describe("Upstream deadline", () => {
  test("a hanging route under a 60 s deadline: 15 s attempts until the budget runs out, done by 55 s", () =>
    runTest(
      Effect.gen(function* () {
        const timed = withDeadline("t", 60)(status({ source: "t" })).pipe(
          Effect.exit,
          Effect.flatMap((exit) => Effect.map(Clock.currentTimeMillis, (at) => ({ exit, at }))),
        );
        const fiber = yield* Effect.forkChild(timed);
        // fetch starts, seen at 100 ms resolution
        const starts: number[] = [];
        for (let i = 0; i < 700 && !fiber.pollUnsafe(); i++) {
          yield* flush;
          while (starts.length < calls()) starts.push(yield* Clock.currentTimeMillis);
          if (!fiber.pollUnsafe()) yield* TestClock.adjust(100);
        }
        const { exit, at } = yield* Fiber.join(fiber);
        const err = failure(exit);
        expect(err).toBeInstanceOf(UpstreamError);
        expect(["deadline", "timeout"]).toContain((err as UpstreamError).reason);
        expect(at).toBeLessThanOrEqual(55_000);
        expect(starts.length).toBe(4);
        for (let i = 1; i < starts.length; i++) expect((starts[i] ?? 0) - (starts[i - 1] ?? 0)).toBeGreaterThanOrEqual(14_900);
      }),
      { ...T, route: () => new Promise<Response>(() => undefined) },
    ));

  test("no time left: fails with reason deadline before any call", () =>
    runTest(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          withDeadline("t", 10)(Effect.sleep("6 seconds").pipe(Effect.andThen(Effect.flip(status({ source: "t" }))))),
        );
        yield* TestClock.adjust("6 seconds");
        const err = yield* Fiber.join(fiber);
        expect(err).toMatchObject({ reason: "deadline", message: "no time left within the tool's deadline" });
        expect(calls()).toBe(0);
      }),
      { ...T, route: () => json({}) },
    ));

  test("an attempt the deadline cuts short fails with reason deadline, not timeout", () =>
    runTest(
      Effect.gen(function* () {
        const { exit, at } = yield* drive(withDeadline("t", 10)(status({ source: "t" })));
        expect(failure(exit)).toMatchObject({ reason: "deadline", message: "timeout after 5000 ms; no time left within the tool's deadline" });
        expect(at).toBe(5_000);
        expect(calls()).toBe(1);
      }),
      { ...T, route: () => new Promise<Response>(() => undefined) },
    ));

  test("a backoff that does not fit the deadline is not started", () =>
    runTest(
      Effect.gen(function* () {
        const { exit, at } = yield* drive(withDeadline("t", 8)(Effect.flip(status({ source: "t" }))));
        expect(Exit.isSuccess(exit) && exit.value).toMatchObject({ reason: "deadline" });
        // Retry-After 5 s would end past 8 s - 5 s margin: fails at once
        expect(at).toBe(0);
        expect(calls()).toBe(1);
      }),
      { ...T, route: () => new Response("", { status: 503, headers: { "retry-after": "5" } }) },
    ));
});

describe("Upstream cancellation", () => {
  test("interrupt during backoff: no further calls", () =>
    runTest(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(status({ source: "t" }));
        yield* flush;
        expect(calls()).toBe(1);
        yield* Fiber.interrupt(fiber);
        yield* TestClock.adjust("10 minutes");
        yield* flush;
        expect(calls()).toBe(1);
      }),
      { ...T, route: () => text("busy", 503) },
    ));

  test("interrupt during a throttle wait: no further calls", () =>
    runTest(
      Effect.gen(function* () {
        const throttle = { key: "w", perSecond: 1 };
        yield* status({ source: "t", throttle });
        const fiber = yield* Effect.forkChild(status({ source: "t", throttle }));
        yield* flush;
        yield* TestClock.adjust(500);
        yield* Fiber.interrupt(fiber);
        yield* TestClock.adjust("10 minutes");
        yield* flush;
        expect(calls()).toBe(1);
      }),
      { ...T, route: () => json({}) },
    ));

  test("interrupt mid-fetch aborts the fetch's signal", () => {
    let signal: AbortSignal | undefined;
    return runTest(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(status({ source: "t" }));
        yield* flush;
        expect(signal?.aborted).toBe(false);
        yield* Fiber.interrupt(fiber);
        expect(signal?.aborted).toBe(true);
      }),
      {
        ...T,
        route: (_u, call) => {
          signal = call.signal;
          return new Promise<Response>(() => undefined);
        },
      },
    );
  });
});

describe("Upstream breaker", () => {
  test("five failing exchanges on tk open its breaker; cbs still goes out", () =>
    runTest(
      Effect.gen(function* () {
        for (let i = 0; i < 5; i++) yield* Effect.flip(status({ source: "tk", retries: 0 }));
        expect(calls()).toBe(5);
        const err = yield* Effect.flip(status({ source: "tk", retries: 0 }));
        expect(err).toBeInstanceOf(SourceUnavailable);
        expect(calls()).toBe(5);
        expect(yield* status({ source: "cbs", url: "https://cbs.example/x" })).toBe(200);
        expect(calls()).toBe(6);
      }),
      { ...T, route: (u) => (u.hostname === "cbs.example" ? json({}) : text("down", 503)) },
    ).then(() => undefined));

  test("an allowed 429 is inconclusive, as an allowed 5xx: the failures before it still count", () =>
    runTest(
      Effect.gen(function* () {
        const ask = status({ source: "quota", retries: 0, allowStatus: [429] });
        for (let i = 0; i < 4; i++) yield* Effect.flip(status({ source: "quota", retries: 0 }));
        expect(yield* ask).toBe(429);
        yield* Effect.flip(status({ source: "quota", retries: 0 }));
        expect(yield* Effect.flip(ask)).toBeInstanceOf(SourceUnavailable);
        expect(calls()).toBe(6);
      }),
      { ...T, route: () => (calls() === 5 ? text("slow down", 429) : text("down", 503)) },
    ).then(() => undefined));
});

describe("RequestSpec.acceptBody", () => {
  const getText = (s: Omit<RequestSpec, "url">) => Upstream.use((u) => u.text({ url: "https://example.org/x", ...s }));
  const spec = { source: "t", acceptBody: (b: string) => b.startsWith("OK"), acceptBodyMessage: "not the data" };

  test("a refused 2xx body fails as a counted 503 status, once (no retry)", async () => {
    const err = failure(await runTestExit(getText(spec), { route: () => text("<html>", 200) }));
    expect(err).toBeInstanceOf(UpstreamError);
    expect(err).toMatchObject({ reason: "status", status: 503, message: "not the data" });
    expect(isCounted(err) && isFallbackEligible(err)).toBe(true);
    expect(calls()).toBe(1);
  });

  test("allowStatus 404 is not body-checked: the handler sees the 404 body", async () => {
    const got = await runTest(getText({ ...spec, allowStatus: [404] }), { route: () => text("<html>nope", 404) });
    expect(got).toBe("<html>nope");
  });

  test("an accepted body passes", async () => {
    expect(await runTest(getText(spec), { route: () => text("OK data") })).toBe("OK data");
  });

  test("five refused bodies open the breaker", () =>
    runTest(
      Effect.gen(function* () {
        for (let i = 0; i < 5; i++) yield* Effect.flip(getText(spec));
        expect(calls()).toBe(5);
        expect(yield* Effect.flip(getText(spec))).toBeInstanceOf(SourceUnavailable);
        expect(calls()).toBe(5);
      }),
      { ...T, route: () => text("<html>", 200) },
    ).then(() => undefined));
});
