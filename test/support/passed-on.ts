/** A cut body reaches its reader some milliseconds after it failed: on the TestClock a test has to pass that time. */
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";

/** The result of `read`, with the TestClock moved on in small steps until it is there. */
export function passedOn<A, E, R>(read: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
  return Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(read, { startImmediately: true });
    for (let i = 0; i < 2_000 && !fiber.pollUnsafe(); i++) {
      yield* Effect.promise(() => new Promise((r) => setTimeout(r, 0)));
      yield* TestClock.adjust(10);
    }
    return yield* Fiber.join(fiber);
  });
}
