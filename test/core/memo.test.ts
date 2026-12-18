/** Memo: an in-process value per key for a short time (parsed catalogs), shared by every call of one process. */
import { describe, expect, test } from "bun:test";
import { Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { Memo, memoLayer } from "../../src/core/memo.ts";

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
});
