/** The limit on the number of values in one answer (src/core/value-limit.ts): both sides of each number and the places of large reads. */
import { describe, expect, test } from "bun:test";
import { Deferred, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { withDeadline } from "../../src/core/deadline.ts";
import { inputError, ToolInputError, UpstreamError } from "../../src/core/errors.ts";
import { assertCells, assertValues, atMost, inTurn, MAX_CELLS, MAX_VALUES, NO_WAIT, PLACES } from "../../src/core/value-limit.ts";
import { until } from "../support/latch.ts";
import { runTest, runTestExit } from "../support/effect.ts";

function thrown(f: () => void): ToolInputError {
  try {
    f();
  } catch (e) {
    if (e instanceof ToolInputError) return e;
    throw e;
  }
  throw new Error("expected a refusal");
}

const LARGE = NO_WAIT + 1;

describe("the numbers", () => {
  test("values: the limit itself passes, one more is refused with where it comes from and the hint", () => {
    expect(MAX_VALUES).toBe(200_000);
    expect(() => assertValues(MAX_VALUES, "a x b", "ask less")).not.toThrow();
    const e = thrown(() => assertValues(MAX_VALUES + 1, "835 RegioS x 1 measure", "ask less"));
    expect(e.message).toBe("this question reads about 200001 values (835 RegioS x 1 measure); one answer reads at most 200000");
    expect(e.hint).toBe("ask less");
  });
  test("cells: rows x columns, twice the values limit", () => {
    expect(MAX_CELLS).toBe(2 * MAX_VALUES);
    expect(() => assertCells(100_000, 4, "h")).not.toThrow();
    const e = thrown(() => assertCells(100_000, 13, "h"));
    expect(e.message).toBe("this answer would hold about 1300000 cells (100000 rows of 13 columns); one answer holds at most 400000");
    expect(e.hint).toBe("h");
  });
});

describe("atMost", () => {
  const refusal = () => inputError("too many");
  test("the limit passes whole; one more row is the refusal, never a cut list", async () => {
    expect(await runTest(atMost(Effect.succeed([1, 2, 3]), 3, refusal))).toEqual([1, 2, 3]);
    const exit = await runTestExit(atMost(Effect.succeed([1, 2, 3, 4]), 3, refusal));
    expect(Exit.isFailure(exit) && String(exit.cause)).toContain("too many");
  });
});

/** `n` large reads, each held until its latch is completed; `started` records the order. */
const held = Effect.fnUntraced(function* (n: number, started: number[]) {
  const gates = yield* Effect.forEach(Array.from({ length: n }), () => Deferred.make<void>());
  const fibers = yield* Effect.forEach(
    gates,
    (gate, i) =>
      Effect.forkChild(
        inTurn(LARGE, Effect.andThen(Effect.sync(() => void started.push(i)), Deferred.await(gate)), "src"),
        { startImmediately: true },
      ),
  );
  return { gates, fibers };
});

describe("inTurn", () => {
  test("PLACES large reads run at once; the next starts only when one ends, in order of arrival", async () => {
    await runTest(
      Effect.gen(function* () {
        const started: number[] = [];
        const { gates, fibers } = yield* held(PLACES + 2, started);
        const first = Array.from({ length: PLACES }, (_, i) => i);
        yield* until(() => started.length === PLACES, "the places are taken");
        yield* Effect.yieldNow;
        expect(started).toEqual(first);
        for (let i = 0; i < 2; i++) {
          yield* Deferred.succeed(gates[i]!, undefined);
          yield* until(() => started.length === PLACES + i + 1, "the next one starts");
          expect(started).toEqual([...first, ...Array.from({ length: i + 1 }, (_, k) => PLACES + k)]);
        }
        yield* Effect.forEach(gates, (g) => Deferred.succeed(g, undefined));
        yield* Effect.forEach(fibers, Fiber.join);
      }),
    );
  });
  test("a small read never waits", async () => {
    await runTest(
      Effect.gen(function* () {
        const { gates, fibers } = yield* held(PLACES, []);
        expect(yield* inTurn(NO_WAIT, Effect.succeed("small"), "src")).toBe("small");
        yield* Effect.forEach(gates, (g) => Deferred.succeed(g, undefined));
        yield* Effect.forEach(fibers, Fiber.join);
      }),
    );
  });
  test("a place comes back after a failure and after an interruption", async () => {
    await runTest(
      Effect.gen(function* () {
        for (let i = 0; i <= PLACES; i++) yield* Effect.exit(inTurn(LARGE, inputError("no"), "src"));
        const started: number[] = [];
        const { fibers } = yield* held(PLACES, started);
        yield* until(() => started.length === PLACES, "all places free after the failures");
        yield* Effect.forEach(fibers, Fiber.interrupt);
        expect(yield* inTurn(LARGE, Effect.succeed("again"), "src")).toBe("again");
      }),
    );
  });
  /** The error of one more large read while every place stays taken; then a free place still works. */
  function waitedInVain(deadlineSeconds?: number) {
    return Effect.gen(function* () {
      const started: number[] = [];
      const { gates, fibers } = yield* held(PLACES, started);
      yield* until(() => started.length === PLACES, "the places are taken");
      const late = inTurn(LARGE, Effect.succeed("ran"), "src");
      const bounded = deadlineSeconds === undefined ? late : withDeadline("t", deadlineSeconds)(late);
      const waiting = yield* Effect.forkChild(Effect.flip(bounded), { startImmediately: true });
      yield* TestClock.adjust(60_000);
      const error = yield* Fiber.join(waiting);
      yield* Effect.forEach(gates, (g) => Deferred.succeed(g, undefined));
      yield* Effect.forEach(fibers, Fiber.join);
      // the read that gave up took no place with it
      expect(yield* inTurn(LARGE, Effect.succeed("after"), "src")).toBe("after");
      return error as UpstreamError;
    });
  }
  test("the wait ends after 60 s with a message that says so", async () => {
    const e = await runTest(waitedInVain(), { clock: "test" });
    expect(e).toBeInstanceOf(UpstreamError);
    expect(e.reason).toBe("overloaded");
    expect(e.source).toBe("src");
    expect(e.message).toBe("busy with other large questions (waited 60 s); try again in a minute, or ask for less");
  });
  test("the wait ends before the deadline", async () => {
    const e = await runTest(waitedInVain(20), { clock: "test" });
    expect(e.reason).toBe("overloaded");
    // the deadline less the margin kept for the answer
    expect(e.message).toBe("busy with other large questions (waited 15 s); try again in a minute, or ask for less");
  });
});
