/**
 * What a shared load (`Cache`, `Memo`) does about deadlines: it serves several calls at once, so it runs under the
 * latest deadline of the calls still waiting for it, never only that of the call that started it, while each caller
 * waits for it no longer than its own deadline allows.
 */
import { Cause, Clock, Effect, Exit, Ref } from "effect";
import type { StaleNote } from "./cache/stale.ts";
import { MARGIN_MS, resolveDeadline, type DeadlineRef, type MovingDeadline } from "./deadline.ts";
import { UpstreamError } from "./errors.ts";

/**
 * The waiting callers of one load, each with its deadline as it holds it, not the instant it stood for when it joined:
 * a caller that is itself a shared load gets more time when a later caller joins it, and this one must follow.
 */
export type Waiting = Map<object, DeadlineRef>;

/**
 * How far past its margin a caller still waits for a flight. A caller whose deadline is the flight's own sees the
 * flight's deadline failure (cut at the margin) first; a caller with less time than the flight stops waiting here and
 * still has most of the margin for its stale fallback.
 */
const JOIN_GRACE_MS = 1_000;

/** Kept free before a caller's hard stop, so that it gets its own error and not `ToolTimeout`. */
const HARD_STOP_MS = 1_000;

/**
 * Returns once a caller with `deadline` has waited as long as it may; a moving one is read again each time. While
 * `mayStop` says no, it goes on waiting and asks again: a later caller may change the answer.
 */
const waitedOut = Effect.fnUntraced(function* (deadline: DeadlineRef, mayStop: () => boolean): Effect.fn.Return<void> {
  for (;;) {
    const end = resolveDeadline(deadline);
    if (end === undefined) return yield* Effect.never;
    const left = end - MARGIN_MS + JOIN_GRACE_MS - (yield* Clock.currentTimeMillis);
    if (left <= 0 && mayStop()) return;
    yield* Effect.sleep(left > 0 ? left : JOIN_GRACE_MS);
  }
});

/** `joined`, or `expired` once a caller with this `deadline` cannot wait for it any longer; the flight goes on. */
export const boundedWait = Effect.fn("core.boundedWait")(function* <A, E, R, B, E2, R2>(
  joined: Effect.Effect<A, E, R>,
  deadline: DeadlineRef,
  expired: Effect.Effect<B, E2, R2>,
  mayStop: () => boolean = () => true,
): Effect.fn.Return<A | B, E | E2, R | R2> {
  if (deadline === undefined) return yield* joined;
  return yield* Effect.raceFirst(joined, Effect.flatMap(waitedOut(deadline, mayStop), () => expired));
});

/**
 * `run` for a caller that stopped waiting for a flight. Its deadline failure is held back until `HARD_STOP_MS` before
 * the caller's hard stop: the flight may still end in that time, and `boundedWait` takes whichever comes first.
 */
export const lastResort = Effect.fn("core.lastResort")(function* <A, E, R>(run: Effect.Effect<A, E, R>, deadline: DeadlineRef): Effect.fn.Return<A, E, R> {
  const exit = yield* Effect.exit(run);
  const end = resolveDeadline(deadline);
  if (Exit.isFailure(exit) && end !== undefined && cutByDeadline(exit.cause)) yield* Effect.sleep(Math.max(0, end - HARD_STOP_MS - (yield* Clock.currentTimeMillis)));
  return yield* exit;
});

/** The deadline a flight runs under: the latest of its waiting callers', none when one of them has none. */
function flightDeadline(waiting: Waiting): number | undefined {
  let latest: number | undefined;
  for (const ref of waiting.values()) {
    const d = resolveDeadline(ref);
    if (d === undefined) return undefined;
    if (latest === undefined || d > latest) latest = d;
  }
  return latest;
}

/**
 * Whether the flight runs for clearly longer than a caller with `deadline` has: a few ms between two calls made
 * together is not more time.
 */
export function outlasts(waiting: Waiting, deadline: DeadlineRef): boolean {
  const own = resolveDeadline(deadline);
  if (own === undefined) return false;
  const flight = flightDeadline(waiting);
  return flight === undefined || flight > own + JOIN_GRACE_MS;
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
