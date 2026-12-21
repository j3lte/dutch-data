/** Memo: an in-process value per key for a short time (parsed catalogs), shared by every call of one process. */
import { describe, expect, test } from "bun:test";
import { Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { MAX_EXPIRING, Memo, memoLayer } from "../../src/core/memo.ts";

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
});
