import { describe, expect, test } from "bun:test";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { attemptBudget, fitsBudget, MARGIN_MS, withDeadline } from "../../src/core/deadline.ts";
import { ToolTimeout, UpstreamError } from "../../src/core/errors.ts";
import { runTest } from "../support/effect.ts";

const T = { clock: "test" } as const;

describe("withDeadline", () => {
  test("fails ToolTimeout after the deadline and not before", () =>
    runTest(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(Effect.flip(withDeadline("x", 60)(Effect.never)));
        yield* TestClock.adjust("59 seconds");
        yield* Effect.yieldNow;
        expect(fiber.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("1 seconds");
        const err = yield* Fiber.join(fiber);
        expect(err).toBeInstanceOf(ToolTimeout);
        expect(err).toMatchObject({ tool: "x", seconds: 60 });
      }),
      T,
    ));

  test("attemptBudget and fitsBudget follow the remaining time minus the margin", () =>
    runTest(
      withDeadline("x", 60)(
        Effect.gen(function* () {
          expect(MARGIN_MS).toBe(5_000);
          expect(yield* attemptBudget(15_000)).toBe(15_000);
          yield* TestClock.adjust("50 seconds");
          expect(yield* attemptBudget(15_000)).toBe(5_000);
          expect(yield* fitsBudget(4_000)).toBe(true);
          expect(yield* fitsBudget(6_000)).toBe(false);
          yield* TestClock.adjust("5 seconds");
          expect(yield* attemptBudget(15_000)).toBeUndefined();
        }),
      ),
      T,
    ));

  test("without a deadline everything fits", () =>
    runTest(
      Effect.gen(function* () {
        expect(yield* attemptBudget(15_000)).toBe(15_000);
        expect(yield* fitsBudget(10 ** 9)).toBe(true);
      }),
      T,
    ));

  test("a nested deadline cannot extend the outer one", () =>
    runTest(
      withDeadline("x", 60)(withDeadline("y", 600)(attemptBudget(900_000))),
      T,
    ).then((b) => expect(b).toBe(55_000)));
});

describe("deadline vs stale fallback", () => {

  test("an attempt cut by the budget fails UpstreamError deadline before the hard stop, so Cache can serve stale", () =>
    runTest(
      Effect.gen(function* () {
        // Per-attempt timeout the way Upstream will do it: min(route, remaining - margin), mapped to reason "deadline".
        const attempt = Effect.gen(function* () {
          const budget = yield* attemptBudget(120_000);
          if (budget === undefined) {
            return yield* Effect.fail(new UpstreamError({ source: "tk", status: 0, message: "no time left", reason: "deadline" }));
          }
          return yield* Effect.never.pipe(
            Effect.timeoutOrElse({
              duration: budget,
              orElse: () => Effect.fail(new UpstreamError({ source: "tk", status: 0, message: "deadline", reason: "deadline" })),
            }),
          );
        });
        const fiber = yield* Effect.forkChild(Effect.flip(withDeadline("x", 60)(attempt)));
        yield* TestClock.adjust(MARGIN_MS * 11 - 1); // 54.999 s
        yield* Effect.yieldNow;
        expect(fiber.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust(1); // 55 s: the inner deadline failure fires, 5 s before the hard stop
        const err = yield* Fiber.join(fiber);
        expect(err).toBeInstanceOf(UpstreamError);
        expect(err).toMatchObject({ reason: "deadline" });
      }),
      T,
    ));
});
