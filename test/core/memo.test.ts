/** Memo: an in-process value per key for a short time (parsed catalogs), shared by every call of one process. */
import { describe, expect, test } from "bun:test";
import { Effect, Exit } from "effect";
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
});
