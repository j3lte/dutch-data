/** Calls of one bodem tool in a session with a test clock: for the cache, the breakers and the messages of a failure. */
import { Cause, Effect, Exit } from "effect";
import { clientMessage } from "../../../src/core/errors.ts";
import { UpstreamSettings } from "../../../src/core/http/settings.ts";
import { drive, testSession, type Route, type TestServices, type TestSession } from "../../support/effect.ts";

/** Backoffs of 1 ms: a test that fails on purpose waits for nothing. */
export const fast = <A, E, R>(e: Effect.Effect<A, E, R>) => e.pipe(Effect.provideService(UpstreamSettings, { ...UpstreamSettings.defaultValue(), backoffMs: 1 }));

/** The cause of a failed call. */
export async function causeOf(s: TestSession, effect: Effect.Effect<unknown, unknown, TestServices>): Promise<Cause.Cause<unknown>> {
  const exit = await s.runExit(drive(fast(effect)));
  if (!Exit.isFailure(exit)) throw new Error("expected a failure");
  return exit.cause;
}

/** The client message of a failed call. */
export async function failed(s: TestSession, effect: Effect.Effect<unknown, unknown, TestServices>): Promise<string> {
  return clientMessage(await causeOf(s, effect), Date.now()).message;
}

export async function withSession<A>(route: Route, use: (s: TestSession) => Promise<A>): Promise<A> {
  const s = testSession({ route, clock: "test" });
  try {
    return await use(s);
  } finally {
    await s.dispose();
  }
}
