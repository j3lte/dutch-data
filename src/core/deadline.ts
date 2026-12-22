/**
 * Per-call deadline. `withDeadline` stamps the call's end (epoch ms, from the Effect Clock) into the `Deadline`
 * reference and adds a hard stop at that instant. Upstream attempts read their budget with `attemptBudget`: the route's
 * timeout capped at the time left minus `MARGIN_MS`. An attempt cut by that budget must fail `UpstreamError`
 * `{ reason: "deadline" }` inside the fetch, so `Cache` can fall back to stale data; the hard stop fires `MARGIN_MS`
 * later and is only a last resort. The CLI never calls `withDeadline`, so it has no deadline.
 *
 * A shared in-flight fetch (`Cache`) serves several calls at once: it runs under a `MovingDeadline`, the longest
 * remaining deadline of the calls still waiting for it, so no single caller's deadline cuts it short for the others.
 * Read the current value with `currentDeadline`, never `Deadline` itself.
 */
import { Clock, Context, Effect } from "effect";
import { ToolTimeout } from "./errors.ts";

/** Time kept free at the end of a call for the stale fallback and the response. */
export const MARGIN_MS = 5_000;

/** A deadline that changes while it is in force: `current()` is the epoch ms now in effect, or `undefined` = none. */
export interface MovingDeadline {
  readonly current: () => number | undefined;
}

/** Epoch ms at which the current tool call must be finished; `undefined` = no deadline (CLI). */
export const Deadline = Context.Reference<DeadlineRef>("dutch-data/Deadline", { defaultValue: () => undefined });

/** What `Deadline` holds: a fixed instant, a moving one, or none. */
export type DeadlineRef = number | MovingDeadline | undefined;

/** The instant `d` stands for now. */
export function resolveDeadline(d: DeadlineRef): number | undefined {
  return typeof d === "object" ? d.current() : d;
}

/** The deadline in effect now (a moving one resolved). */
export const currentDeadline = Effect.fn("core.currentDeadline")(function* (): Effect.fn.Return<number | undefined> {
  return resolveDeadline(yield* Deadline);
});

/** Run `self` under a hard stop `seconds` from now. A nested deadline never extends an outer one. */
export function withDeadline(tool: string, seconds: number) {
  return Effect.fn("core.withDeadline")(function* <A, E, R>(self: Effect.Effect<A, E, R>): Effect.fn.Return<A, E | ToolTimeout, R> {
    const now = yield* Clock.currentTimeMillis;
    const outer = yield* currentDeadline();
    const end = Math.min(now + seconds * 1000, outer ?? Infinity);
    return yield* self.pipe(
      Effect.provideService(Deadline, end),
      Effect.timeoutOrElse({ duration: end - now, orElse: () => Effect.fail(new ToolTimeout({ tool, seconds })) }),
    );
  });
}

/** Timeout for one attempt: `routeMs` capped at the time left minus the margin; `undefined` when nothing is left. */
export const attemptBudget = Effect.fn("core.attemptBudget")(function* (routeMs: number): Effect.fn.Return<number | undefined> {
  const deadline = yield* currentDeadline();
  if (deadline === undefined) return routeMs;
  const left = deadline - MARGIN_MS - (yield* Clock.currentTimeMillis);
  return left <= 0 ? undefined : Math.min(routeMs, left);
});

/** Whether waiting `waitMs` (e.g. a retry backoff) still leaves the margin. Always true without a deadline. */
export const fitsBudget = Effect.fn("core.fitsBudget")(function* (waitMs: number): Effect.fn.Return<boolean> {
  const deadline = yield* currentDeadline();
  if (deadline === undefined) return true;
  return (yield* Clock.currentTimeMillis) + waitMs <= deadline - MARGIN_MS;
});
