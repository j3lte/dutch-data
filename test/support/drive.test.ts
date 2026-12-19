import { describe, expect, test } from "bun:test";
import { Cause, Clock, Effect, Exit } from "effect";
import { drive, runDriven, runDrivenExit, runTestExit } from "./effect.ts";

function dieMessage<A, E>(exit: Exit.Exit<A, E>): string {
  if (!Exit.isFailure(exit)) throw new Error("expected a failure");
  const die = exit.cause.reasons.find(Cause.isDieReason);
  return die ? String((die.defect as Error).message) : "";
}

describe("drive", () => {
  test("a virtual sleep ends at once and the value comes back", async () => {
    const out = await runDriven(
      Effect.gen(function* () {
        const from = yield* Clock.currentTimeMillis;
        yield* Effect.sleep("5 seconds");
        return (yield* Clock.currentTimeMillis) - from;
      }),
    );
    expect(out).toBe(5_000);
  });

  test("a failure and a defect propagate", async () => {
    const failed = await runDrivenExit(Effect.sleep("1 second").pipe(Effect.andThen(Effect.fail("nope"))));
    expect(Exit.isFailure(failed) && failed.cause.reasons.some(Cause.isFailReason)).toBe(true);
    const died = await runDrivenExit(Effect.sleep("1 second").pipe(Effect.andThen(Effect.die(new Error("boom")))));
    expect(dieMessage(died)).toBe("boom");
  });

  test("the clock starts at the wall time and never moves back", async () => {
    const wall = Date.now();
    const times = await runDriven(
      Effect.gen(function* () {
        const first = yield* drive(Clock.currentTimeMillis.pipe(Effect.tap(() => Effect.sleep("10 seconds"))));
        const second = yield* drive(Clock.currentTimeMillis);
        return { first, second };
      }),
    );
    expect(times.first).toBeGreaterThanOrEqual(wall);
    // the inner drive found the clock 10 s ahead and left it there
    expect(times.second).toBeGreaterThanOrEqual(times.first + 10_000);
  });

  test("without clock: \"test\" it dies with a message", async () => {
    const exit = await runTestExit(drive(Effect.sleep("1 minute")));
    expect(dieMessage(exit)).toBe('drive: the run needs clock: "test"');
  });

  test("a fiber that never ends dies when the real-time budget is spent", async () => {
    const exit = await runTestExit(drive(Effect.never, 100, 10_000, 50), { clock: "test" });
    expect(dieMessage(exit)).toBe("drive: no progress after 50 ms real time, fiber still suspended");
  });
});
