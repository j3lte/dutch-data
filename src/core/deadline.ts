/**
 * Per-call deadline. `withDeadline` stamps the call's end (epoch ms, from the Effect Clock) into the `Deadline`
 * reference and adds a hard stop at that instant. Upstream attempts read their budget with `attemptBudget`: the route's
 * timeout capped at the time left minus `MARGIN_MS`. An attempt cut by that budget must fail `UpstreamError`
 * `{ reason: "deadline" }` inside the fetch, so `Cache` can fall back to stale data; the hard stop fires `MARGIN_MS`
 * later and is only a last resort. The CLI never calls `withDeadline`, so it has no deadline.
 */
import { Clock, Context, Effect } from "effect";
import { ToolTimeout } from "./errors.ts";

/** Time kept free at the end of a call for the stale fallback and the response. */
export const MARGIN_MS = 5_000;

/** Epoch ms at which the current tool call must be finished; `undefined` = no deadline (CLI). */
export const Deadline = Context.Reference<number | undefined>("dutch-data/Deadline", { defaultValue: () => undefined });

/** Run `self` under a hard stop `seconds` from now. A nested deadline never extends an outer one. */
export function withDeadline(tool: string, seconds: number) {
  return <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E | ToolTimeout, R> =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const outer = yield* Deadline;
      const end = Math.min(now + seconds * 1000, outer ?? Infinity);
      return yield* self.pipe(
        Effect.provideService(Deadline, end),
        Effect.timeoutOrElse({ duration: end - now, orElse: () => Effect.fail(new ToolTimeout({ tool, seconds })) }),
      );
    });
}

/** Timeout for one attempt: `routeMs` capped at the time left minus the margin; `undefined` when nothing is left. */
export function attemptBudget(routeMs: number): Effect.Effect<number | undefined> {
  return Effect.gen(function* () {
    const deadline = yield* Deadline;
    if (deadline === undefined) return routeMs;
    const left = deadline - MARGIN_MS - (yield* Clock.currentTimeMillis);
    return left <= 0 ? undefined : Math.min(routeMs, left);
  });
}

/** Whether waiting `waitMs` (e.g. a retry backoff) still leaves the margin. Always true without a deadline. */
export function fitsBudget(waitMs: number): Effect.Effect<boolean> {
  return Effect.gen(function* () {
    const deadline = yield* Deadline;
    if (deadline === undefined) return true;
    return (yield* Clock.currentTimeMillis) + waitMs <= deadline - MARGIN_MS;
  });
}
