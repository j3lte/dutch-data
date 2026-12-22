/** Memo: an in-process value per key for a short time (parsed catalogs), shared by every call of one process. */
import { describe, expect, test } from "bun:test";
import { Cause, Clock, Effect, Exit, Fiber, Ref } from "effect";
import { TestClock } from "effect/testing";
import { Cache } from "../../src/core/cache/cache.ts";
import { StaleNotes, type StaleNote } from "../../src/core/cache/stale.ts";
import { Upstream } from "../../src/core/http/upstream.ts";
import { attemptBudget, Deadline, withDeadline } from "../../src/core/deadline.ts";
import { UpstreamError } from "../../src/core/errors.ts";
import { MAX_EXPIRING, Memo, memoLayer } from "../../src/core/memo.ts";
import { drive, runTest, text, world } from "../support/effect.ts";

function run<A, E>(effect: Effect.Effect<A, E, Memo>): Promise<A> {
  return Effect.runPromise(effect.pipe(Effect.provide(memoLayer), Effect.provide(TestClock.layer())));
}

describe("Memo", () => {
  test("a value is reused within its time, loaded again after it", async () => {
    let loads = 0;
    const load = Effect.sync(() => ++loads);
    const seen = await run(
      Effect.gen(function* () {
        const memo = yield* Memo;
        const a = yield* memo.get("k", 1000, load);
        const b = yield* memo.get("k", 1000, load);
        yield* TestClock.adjust(1000);
        const c = yield* memo.get("k", 1000, load);
        const other = yield* memo.get("other", 1000, load);
        return [a, b, c, other];
      }),
    );
    expect(seen).toEqual([1, 1, 2, 3]);
  });
  test("a failure is not kept: the next call loads again", async () => {
    let loads = 0;
    const load = Effect.suspend(() => (++loads === 1 ? Effect.fail("boom" as const) : Effect.succeed(loads)));
    const out = await run(
      Effect.gen(function* () {
        const memo = yield* Memo;
        const first = yield* Effect.exit(memo.get("k", 1000, load));
        const second = yield* memo.get("k", 1000, load);
        return { first, second };
      }),
    );
    expect(Exit.isFailure(out.first)).toBe(true);
    expect(out.second).toBe(2);
  });
  test("every layer starts empty", async () => {
    const load = Effect.succeed(1);
    let loads = 0;
    const counted = Effect.tap(load, () => Effect.sync(() => loads++));
    const once = Effect.gen(function* () {
      const memo = yield* Memo;
      return yield* memo.get("k", 1000, counted);
    });
    await run(once);
    await run(once);
    expect(loads).toBe(2);
  });
  test("concurrent cold gets for one key share one load", async () => {
    let loads = 0;
    const load = Effect.sleep(100).pipe(Effect.andThen(Effect.sync(() => ++loads)));
    const out = await run(
      Effect.gen(function* () {
        const memo = yield* Memo;
        const a = yield* Effect.forkChild(memo.get("k", 1000, load));
        const b = yield* Effect.forkChild(memo.get("k", 1000, load));
        yield* Effect.yieldNow;
        yield* TestClock.adjust(100);
        return [yield* Fiber.join(a), yield* Fiber.join(b)];
      }),
    );
    expect(out).toEqual([1, 1]);
    expect(loads).toBe(1);
  });
  test("a shared load that fails fails every waiter and is not kept", async () => {
    let loads = 0;
    const load = Effect.sleep(100).pipe(Effect.andThen(Effect.suspend(() => (++loads === 1 ? Effect.fail("boom" as const) : Effect.succeed(loads)))));
    const out = await run(
      Effect.gen(function* () {
        const memo = yield* Memo;
        const a = yield* Effect.forkChild(memo.get("k", 1000, load));
        const b = yield* Effect.forkChild(memo.get("k", 1000, load));
        yield* Effect.yieldNow;
        yield* TestClock.adjust(100);
        const exits = [yield* Fiber.await(a), yield* Fiber.await(b)];
        const again = yield* Effect.forkChild(memo.get("k", 1000, load));
        yield* Effect.yieldNow;
        yield* TestClock.adjust(100);
        return { exits, again: yield* Fiber.join(again) };
      }),
    );
    expect(out.exits.map(Exit.isFailure)).toEqual([true, true]);
    expect(out.again).toBe(2);
    expect(loads).toBe(2);
  });
  test("an interrupted waiter leaves the load running for the others; the last one leaving interrupts it", async () => {
    let loads = 0;
    let started = 0;
    let interrupted = 0;
    const load = Effect.sync(() => void started++).pipe(
      Effect.andThen(Effect.sleep(100)),
      Effect.andThen(Effect.sync(() => ++loads)),
      Effect.onInterrupt(() => Effect.sync(() => void interrupted++)),
    );
    const out = await run(
      Effect.gen(function* () {
        const memo = yield* Memo;
        const a = yield* Effect.forkChild(memo.get("k", 1000, load));
        const b = yield* Effect.forkChild(memo.get("k", 1000, load));
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(a);
        yield* TestClock.adjust(100);
        const kept = yield* Fiber.join(b);
        // two waiters on a new key, both gone: nobody wants the value, so the load stops
        const c = yield* Effect.forkChild(memo.get("other", 1000, load));
        const d = yield* Effect.forkChild(memo.get("other", 1000, load));
        while (started < 2) yield* Effect.yieldNow;
        yield* Fiber.interrupt(c);
        yield* Fiber.interrupt(d);
        yield* Effect.yieldNow;
        yield* TestClock.adjust(100);
        return kept;
      }),
    );
    expect(out).toBe(1);
    expect(started).toBe(2);
    expect(loads).toBe(1);
    expect(interrupted).toBe(1);
  });
  /** `get` of `key` with a load that records the key, so a second entry in `loaded` means it was not kept. */
  function counting(loaded: string[]) {
    return Effect.fn(function* (key: string, ttlMs: number) {
      const memo = yield* Memo;
      return yield* memo.get(key, ttlMs, Effect.sync(() => (loaded.push(key), key)));
    });
  }

  test("ttl 0 keeps nothing: the next call loads again, whatever time it allows", async () => {
    const loaded: string[] = [];
    const get = counting(loaded);
    await run(Effect.andThen(get("k", 0), get("k", 1000)));
    expect(loaded).toEqual(["k", "k"]);
  });
  test("at the cap the oldest entry with a finite time goes; one without a limit never does", async () => {
    const loaded: string[] = [];
    const get = counting(loaded);
    await run(
      Effect.gen(function* () {
        yield* get("forever", Number.POSITIVE_INFINITY);
        for (let i = 0; i <= MAX_EXPIRING; i++) yield* get(`k${i}`, 1000);
        loaded.length = 0;
        yield* get("forever", Number.POSITIVE_INFINITY);
        yield* get("k1", 1000);
        yield* get(`k${MAX_EXPIRING}`, 1000);
        yield* get("k0", 1000);
      }),
    );
    expect(loaded).toEqual(["k0"]);
  });
  test("expired entries are dropped when a value is stored, so they take no room from live ones", async () => {
    const loaded: string[] = [];
    const get = counting(loaded);
    await run(
      Effect.gen(function* () {
        yield* get("long", 10_000);
        for (let i = 1; i < MAX_EXPIRING; i++) yield* get(`short${i}`, 1000);
        yield* TestClock.adjust(1000);
        yield* get("new", 10_000);
        loaded.length = 0;
        yield* get("long", 10_000);
      }),
    );
    expect(loaded).toEqual([]);
  });

  /** A caller with its own stale notes, as every tool call has: the value and what it was told. */
  const noted = Effect.fn(function* <A, E>(get: Effect.Effect<A, E>) {
    const notes = yield* Ref.make<StaleNote[]>([]);
    const value = yield* get.pipe(Effect.provideService(StaleNotes, notes));
    return [value, (yield* Ref.get(notes)).map((n) => n.reason)] as const;
  });
  const NOTE: StaleNote = { source: "cbs", fetchedAt: 0, reason: "HTTP 503: down" };

  /** A load that answers from a stale fallback while `stale` says so, as a `Cache.cached` load does. */
  function staleable(state: { loads: number; stale: boolean }) {
    return Effect.sleep(100).pipe(
      Effect.andThen(
        Effect.gen(function* () {
          state.loads++;
          if (!state.stale) return "new";
          const notes = yield* Effect.serviceOption(StaleNotes);
          if (notes._tag === "Some") yield* Ref.update(notes.value, (all) => [...all, NOTE]);
          return "old";
        }),
      ),
    );
  }

  test("a stale load tells every waiter, and every later hit while it is kept", async () => {
    const state = { loads: 0, stale: true };
    const out = await run(
      Effect.gen(function* () {
        const memo = yield* Memo;
        const get = noted(memo.get("k", 1000, staleable(state)));
        const a = yield* Effect.forkChild(get);
        const b = yield* Effect.forkChild(get);
        yield* Effect.yieldNow;
        yield* TestClock.adjust(100);
        const both = [yield* Fiber.join(a), yield* Fiber.join(b)];
        state.stale = false;
        const hit = yield* get;
        yield* TestClock.adjust(1000);
        const c = yield* Effect.forkChild(get);
        yield* Effect.yieldNow;
        yield* TestClock.adjust(100);
        const after = yield* Fiber.join(c);
        return { both, hit, after, kept: yield* get };
      }),
    );
    expect(out.both).toEqual([["old", [NOTE.reason]], ["old", [NOTE.reason]]]);
    expect(out.hit).toEqual(["old", [NOTE.reason]]);
    expect(out.after).toEqual(["new", []]);
    expect(out.kept).toEqual(["new", []]);
    expect(state.loads).toBe(2);
  });

  test("with the source down, a stale value and its note are kept for a minute at most", async () => {
    let up = true;
    const out = await runTest(
      drive(
        Effect.gen(function* () {
          const upstream = yield* Upstream;
          const load = (yield* Cache).cached({ source: "t", key: "k", ttlSeconds: 1 }, upstream.json<object>({ source: "t", url: "https://example.org/x" }));
          const memo = yield* Memo;
          const get = noted(memo.get("k", 600_000, load));
          yield* load;
          up = false;
          yield* TestClock.adjust(2000);
          const seen: Array<[boolean, number]> = [];
          for (const wait of [0, 1000, 1000, 1000, 60_000, 1000]) {
            yield* TestClock.adjust(wait);
            const before = world().calls.length;
            const [, notes] = yield* get;
            seen.push([world().calls.length > before, notes.length]);
          }
          return seen;
        }),
      ),
      { clock: "test", route: () => (up ? text("{}", 200, "application/json") : text("down", 503)) },
    );
    // [asked upstream, stale notes]
    expect(out).toEqual([[true, 1], [false, 1], [false, 1], [false, 1], [true, 1], [false, 1]]);
  });

  test("the note of an attempt that was cut does not stick to the next attempt's fresh value", async () => {
    let loads = 0;
    const load = Effect.gen(function* () {
      if (++loads > 1) return "fresh";
      const notes = yield* Effect.serviceOption(StaleNotes);
      if (notes._tag === "Some") yield* Ref.update(notes.value, (all) => [...all, NOTE]);
      yield* Effect.sleep(5000);
      return yield* new UpstreamError({ source: "cbs", status: 0, message: "cut", reason: "deadline" });
    });
    const out = await run(
      Effect.gen(function* () {
        const memo = yield* Memo;
        const get = noted(memo.get("k", 60_000, load));
        const first = yield* Effect.forkChild(Effect.exit(get.pipe(Effect.provideService(Deadline, 10_000))));
        yield* Effect.yieldNow;
        const second = yield* Effect.forkChild(get.pipe(Effect.provideService(Deadline, 60_000)));
        yield* Effect.yieldNow;
        yield* TestClock.adjust(5000);
        yield* Fiber.join(first);
        return { second: yield* Fiber.join(second), kept: yield* get };
      }),
    );
    expect(out).toEqual({ second: ["fresh", []], kept: ["fresh", []] });
    expect(loads).toBe(2);
  });

  test.each([
    ["long", 180, 60],
    ["short", 60, 180],
  ])("a caller with less time than a shared load stops in time with its own deadline error (%s first)", async (_, first, second) => {
    // like an upstream attempt that answers after 100 s: with no time for that it fails `deadline`
    const load = Effect.gen(function* () {
      const budget = yield* attemptBudget(170_000);
      if (budget !== undefined && budget >= 100_000) return yield* Effect.as(Effect.sleep(100_000), "value");
      yield* Effect.sleep(budget ?? 0);
      return yield* new UpstreamError({ source: "cbs", status: 0, message: "cut", reason: "deadline" });
    });
    const out = await runTest(
      drive(
        Effect.gen(function* () {
          const memo = yield* Memo;
          const call = (seconds: number) =>
            Effect.gen(function* () {
              const started = yield* Clock.currentTimeMillis;
              const exit = yield* Effect.exit(memo.get("k", 1000, load).pipe(withDeadline("t", seconds)));
              const error = Exit.isSuccess(exit) ? undefined : exit.cause.reasons.find(Cause.isFailReason)?.error;
              const inTime = (yield* Clock.currentTimeMillis) - started < seconds * 1000;
              return Exit.isSuccess(exit) ? { seconds, value: exit.value } : { seconds, inTime, tag: error?._tag };
            });
          const a = yield* Effect.forkChild(call(first));
          yield* Effect.sleep(1000);
          const b = yield* Effect.forkChild(call(second));
          return [yield* Fiber.join(a), yield* Fiber.join(b)];
        }),
        1000,
      ),
      { clock: "test" },
    );
    expect(out.sort((x, y) => x.seconds - y.seconds)).toEqual([
      { seconds: 60, inTime: true, tag: "UpstreamError" },
      { seconds: 180, value: "value" },
    ]);
  });

  test("a caller with much time is not given the stale fallback that a shorter caller's deadline forced", async () => {
    let calls = 0;
    // the first request answers, the second never does, later ones answer again
    const route = () => (++calls === 2 ? new Promise<Response>(() => {}) : text(JSON.stringify({ v: calls }), 200, "application/json"));
    const out = await runTest(
      drive(
        Effect.gen(function* () {
          const upstream = yield* Upstream;
          const load = (yield* Cache).cached({ source: "t", key: "k", ttlSeconds: 1 }, upstream.json<{ v: number }>({ source: "t", url: "https://example.org/x", timeoutMs: 120_000 }));
          const memo = yield* Memo;
          yield* load;
          yield* TestClock.adjust(2000);
          const call = (seconds: number) => noted(memo.get("k", 600_000, load).pipe(withDeadline("t", seconds)));
          const short = yield* Effect.forkChild(call(15));
          while (calls < 2) yield* Effect.sleep(1);
          const long = yield* Effect.forkChild(call(170));
          return { short: yield* Fiber.join(short), long: yield* Fiber.join(long) };
        }),
      ),
      { clock: "test", route },
    );
    // the fetch goes on under the long caller's deadline, and the short one is still in time for its answer
    expect(out).toEqual({ short: [{ v: 3 }, []], long: [{ v: 3 }, []] });
  });

  test.each([
    ["one caller", [0]],
    ["two callers with the same deadline", [0, 0]],
    ["two callers a few ms apart", [0, 5]],
    ["two callers 2 s apart", [0, 2000]],
  ])("a load that ends inside the margin still answers every caller in time for it (%s)", async (_, starts) => {
    let runs = 0;
    // the download ends 5.1 s before the deadline, then 2 s of parsing; with no time left a download fails at once
    const load = Effect.gen(function* () {
      if ((yield* attemptBudget(170_000)) === undefined) return yield* new UpstreamError({ source: "cbs", status: 0, message: "cut", reason: "deadline" });
      runs++;
      yield* Effect.sleep(54_900);
      yield* Effect.sleep(2000);
      return "value";
    });
    const out = await runTest(
      drive(
        Effect.gen(function* () {
          const memo = yield* Memo;
          const callers = yield* Effect.forEach(starts, (after) =>
            Effect.forkChild(Effect.sleep(after).pipe(Effect.andThen(Effect.exit(memo.get("k", 1000, load).pipe(withDeadline("t", 60)))))),
          );
          return yield* Effect.forEach(callers, Fiber.join);
        }),
        100,
      ),
      { clock: "test" },
    );
    expect(out).toEqual(starts.map(() => Exit.succeed("value")));
    expect(runs).toBe(1);
  });

  test("the stale note of a short caller's own cut run does not reach the fresh shared value", async () => {
    const load = Effect.gen(function* () {
      if ((yield* attemptBudget(170_000)) === undefined) {
        const notes = yield* Effect.serviceOption(StaleNotes);
        if (notes._tag === "Some") yield* Ref.update(notes.value, (all) => [...all, NOTE]);
        return yield* new UpstreamError({ source: "cbs", status: 0, message: "cut", reason: "deadline" });
      }
      yield* Effect.sleep(57_500);
      return "value";
    });
    const out = await runTest(
      drive(
        Effect.gen(function* () {
          const memo = yield* Memo;
          const call = (seconds: number) => Effect.forkChild(noted(memo.get("k", 1000, load).pipe(withDeadline("t", seconds))));
          const callers = [yield* call(60), yield* call(180)];
          return yield* Effect.forEach(callers, Fiber.join);
        }),
        100,
      ),
      { clock: "test" },
    );
    expect(out).toEqual([["value", []], ["value", []]]);
  });

  test("a key without a time limit is not loaded again for a stale note: the note is replayed", async () => {
    let runs = 0;
    const load = Effect.gen(function* () {
      runs++;
      const notes = yield* Effect.serviceOption(StaleNotes);
      if (notes._tag === "Some") yield* Ref.update(notes.value, (all) => [...all, NOTE]);
      return "once";
    });
    const out = await run(
      Effect.gen(function* () {
        const memo = yield* Memo;
        const get = noted(memo.get("k", Number.POSITIVE_INFINITY, load));
        yield* get;
        yield* TestClock.adjust(120_000);
        return yield* get;
      }),
    );
    expect(out).toEqual(["once", [NOTE.reason]]);
    expect(runs).toBe(1);
  });

  test("a waiter with more time than the first one is not cut by the first one's deadline", async () => {
    let loads = 0;
    // like an upstream attempt: it gets the time budget in force when it starts
    const load = Effect.gen(function* () {
      const budget = yield* attemptBudget(60_000);
      // attempts that had time: the short caller's own last resort has none
      if (budget !== undefined) loads++;
      if (budget === undefined || budget < 20_000) {
        yield* Effect.sleep(budget ?? 0);
        return yield* new UpstreamError({ source: "cbs", status: 0, message: "cut", reason: "deadline" });
      }
      yield* Effect.sleep(20_000);
      return "value";
    });
    const out = await run(
      Effect.gen(function* () {
        const memo = yield* Memo;
        const get = memo.get("k", 1000, load);
        const short = yield* Effect.forkChild(Effect.exit(get.pipe(Effect.provideService(Deadline, 15_000))));
        yield* Effect.yieldNow;
        const long = yield* Effect.forkChild(get.pipe(Effect.provideService(Deadline, 60_000)));
        yield* Effect.yieldNow;
        for (let i = 0; i < 40; i++) yield* TestClock.adjust(1000);
        yield* Fiber.join(short);
        return yield* Fiber.join(long);
      }),
    );
    expect(out).toBe("value");
    expect(loads).toBe(2);
  });
});
