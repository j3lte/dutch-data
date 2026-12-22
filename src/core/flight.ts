/**
 * What a shared load (`Cache`, `Memo`) does about deadlines: it serves several calls at once, so it runs under the
 * latest deadline of the calls still waiting for it, never only that of the call that started it, while each caller
 * waits for it no longer than its own deadline allows.
 */
import { Cause, Clock, Effect, Exit, Ref } from "effect";
import type { StaleNote } from "./cache/stale.ts";
import { MARGIN_MS, type MovingDeadline } from "./deadline.ts";
import { UpstreamError } from "./errors.ts";

/** The waiting callers of one load, each with the deadline it had when it joined (`undefined` = none). */
export type Waiting = Map<object, number | undefined>;

/**
 * How far past its margin a caller still waits for a flight. A caller whose deadline is the flight's own sees the
 * flight's deadline failure (cut at the margin) first; a caller with less time than the flight stops waiting here and
 * still has most of the margin for its stale fallback.
 */
const JOIN_GRACE_MS = 1_000;

/** `joined`, or `expired` once a caller with this `deadline` cannot wait for it any longer; the flight goes on. */
export const boundedWait = Effect.fn("core.boundedWait")(function* <A, E, R, B, E2, R2>(
  joined: Effect.Effect<A, E, R>,
  deadline: number | undefined,
  expired: Effect.Effect<B, E2, R2>,
): Effect.fn.Return<A | B, E | E2, R | R2> {
  if (deadline === undefined) return yield* joined;
  const duration = Math.max(0, deadline - MARGIN_MS + JOIN_GRACE_MS - (yield* Clock.currentTimeMillis));
  return yield* joined.pipe(Effect.timeoutOrElse({ duration, orElse: () => expired }));
});

/** The deadline a flight runs under: the latest of its waiting callers', none when one of them has none. */
function flightDeadline(waiting: Waiting): number | undefined {
  let latest: number | undefined;
  for (const d of waiting.values()) {
    if (d === undefined) return undefined;
    if (latest === undefined || d > latest) latest = d;
  }
  return latest;
}

export function movingDeadline(waiting: Waiting): MovingDeadline {
  return { current: () => flightDeadline(waiting) };
}

/** Whether `after` gives more time than `before` (`undefined` = no deadline). */
function extended(before: number | undefined, after: number | undefined): boolean {
  if (before === undefined) return false;
  return after === undefined || after > before;
}

function cutByDeadline(cause: Cause.Cause<unknown>): boolean {
  const reason = cause.reasons.find(Cause.isFailReason);
  return reason?.error instanceof UpstreamError && reason.error.reason === "deadline";
}

/**
 * The flight's work. An attempt takes its time budget when it starts, so a caller joining later with more time
 * cannot stretch it: when the deadline cut the work and a caller with more time joined meanwhile, it runs again for
 * that caller. Each rerun needs a later deadline than the last, so it ends. `notes` are the flight's stale notes:
 * those of the cut attempt do not describe what the next one answers, so they go.
 */
export const runFlight = Effect.fn("core.runFlight")(function* <A, E, R>(run: Effect.Effect<A, E, R>, waiting: Waiting, notes: Ref.Ref<StaleNote[]>): Effect.fn.Return<A, E, R> {
  for (;;) {
    const before = flightDeadline(waiting);
    const exit = yield* Effect.exit(run);
    if (Exit.isSuccess(exit) || !cutByDeadline(exit.cause) || !extended(before, flightDeadline(waiting))) return yield* exit;
    yield* Ref.set(notes, []);
  }
});
