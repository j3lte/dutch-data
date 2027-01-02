/** The limit on the number of values in one answer (src/core/value-limit.ts): both sides of each number and the places of large reads. */
import { describe, expect, test } from "bun:test";
import { Deferred, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { withDeadline } from "../../src/core/deadline.ts";
import { inputError, ToolInputError, UpstreamError } from "../../src/core/errors.ts";
import { assertCells, assertValues, atMost, fitting, inTurn, MAX_CELLS, MAX_VALUES, NO_WAIT, PLACES } from "../../src/core/value-limit.ts";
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

describe("fitting", () => {
  const product = (c: readonly number[]) => c.reduce((a, b) => a * b, 1);
  const factor = (name: string, count: number) => ({ name, count });

  test("names for each factor the most that passes with the others unchanged", () => {
    const factors = [factor("Perioden", 30), factor("measures", 121), factor("RegioS", 100)];
    expect(fitting(factors, (c) => product(c) <= 200_000)).toBe("Ask for less, for example at most 16 of the 30 Perioden, or at most 66 of the 121 measures, or at most 55 of the 100 RegioS.");
  });
  test("names at most three, and no factor of one", () => {
    const factors = [factor("a", 10), factor("b", 1), factor("c", 10), factor("d", 10), factor("e", 10)];
    expect(fitting(factors, (c) => product(c) <= 5_000)).toBe("Ask for less, for example at most 5 of the 10 a, or at most 5 of the 10 c, or at most 5 of the 10 d.");
  });
  test("when no single factor is enough, sets the first ones to 1", () => {
    const factors = [factor("Perioden", 30), factor("measures", 121), factor("RegioS", 60_000)];
    const many = [factor("Perioden", 500), factor("measures", 1_000), ...factors.slice(2)];
    expect(fitting(many, (c) => product(c) <= 200_000)).toBe("Ask for less, for example 1 of the 500 Perioden with at most 3 of the 1000 measures.");
  });
  test("several ones, and a note on the counts it names", () => {
    const factors = [factor("Perioden", 500), factor("measures", 1_000), factor("RegioS", 600_000)];
    expect(fitting(factors, (c) => product(c) <= 200_000, (c) => ` (${product(c)} rows)`)).toBe("Ask for less, for example 1 of the 500 Perioden and 1 of the 1000 measures with at most 200000 of the 600000 RegioS (200000 rows).");
  });
  test("nothing to lower", () => {
    expect(fitting([factor("measures", 1)], () => false)).toBe("Ask for less.");
  });
  test("a factor can cap the number named and add to its own option", () => {
    const note = (n: number) => (n > 100 ? ", in parts" : "");
    const capped = [{ name: "Soort", count: 1_000, max: 250 }, { name: "RegioS", count: 2_000, note }];
    expect(fitting(capped, (c) => product(c) <= 600_000)).toBe("Ask for less, for example at most 250 of the 1000 Soort, or at most 600 of the 2000 RegioS, in parts.");
    const both = [{ name: "measures", count: 1_000 }, { name: "RegioS", count: 2_000, note }];
    expect(fitting(both, (c) => product(c) <= 900)).toBe("Ask for less, for example 1 of the 1000 measures with at most 900 of the 2000 RegioS, in parts.");
    const twice = [{ name: "measures", count: 3_000 }, { name: "Soort", count: 2_000, max: 250 }];
    expect(fitting(twice, (c) => product(c) <= 900)).toBe("Ask for less, for example 1 of the 3000 measures with at most 250 of the 2000 Soort.");
    expect(fitting([{ name: "measures", count: 1_000, max: 20 }], (c) => product(c) <= 900)).toBe("Ask for less, for example at most 20 of the 1000 measures.");
  });
});
