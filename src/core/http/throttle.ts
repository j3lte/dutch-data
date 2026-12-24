/**
 * Per-key request spacing: `perSecond` starts per second, O(1) per call. A caller whose slot is more than
 * `maxQueueWaitMs` away fails fast (`overloaded`: not counted for the cutoff, but a stored value may answer it) and
 * reserves nothing: an unbounded queue would only turn a burst into timeouts minutes later. A slot that would start past the tool's deadline (minus the margin) fails `deadline`, also without a
 * reservation. An interrupted wait keeps its slot (as the old Throttle did): the spacing stays a lower bound.
 *
 * Optional cap (`maxInFlight`): at most that many requests of a key open at once. The place is taken before the slot:
 * a slot reserved first would be stale after a wait for a place, and the callers behind it would then start back to
 * back. Both waits together stay within `maxQueueWaitMs` and the deadline. A `request` response holds its place until
 * its scope closes, so a caller that keeps one open and calls the same key again can wait for itself (with a cap of 1
 * it always does, and fails `overloaded`): read it and close the scope first.
 *
 * Optional sliding window (`window: { max, ms }`): at most `max` starts per `ms` per key, on top of the spacing. Two
 * limits to know:
 * - A full window fails `overloaded` at once when the wait for its oldest start exceeds `maxQueueWaitMs` (windows are
 *   minutes long, so that is the usual outcome); a stored value may still answer, as with a full spacing queue.
 * - The window is per process: each stdio client and each CLI call has its own. The shared SQLite cache is the only
 *   guard across processes.
 */
import { Clock, Effect, Semaphore } from "effect";
import type { Scope } from "effect";
import { currentDeadline, MARGIN_MS } from "../deadline.ts";
import { UpstreamError } from "../errors.ts";
import { UpstreamSettings } from "./settings.ts";

export interface ThrottleSpec {
  key: string;
  perSecond: number;
  /** At most `max` request starts per `ms`, per key. Without it only the spacing applies. */
  window?: { max: number; ms: number };
  /**
   * At most this many requests of the key open at once. Specs that share a key must agree: the first one sizes it.
   * A caller that keeps a `request` response open and calls the same key again waits for itself.
   */
  maxInFlight?: number;
}

/** Next free start (epoch ms) per throttle key. Owned by one `Upstream` instance. */
export type Slots = Map<string, number>;

/** Ring buffer of the last `max` start times of a windowed key; `next` is the index of the oldest (next to overwrite). */
export interface WindowRing {
  times: number[];
  next: number;
}

/** Start history per windowed throttle key. Owned by one `Upstream` instance, next to `Slots`. */
export type Windows = Map<string, WindowRing>;

/** Places per capped throttle key. Owned by one `Upstream` instance, next to `Slots`. */
export type Places = Map<string, Semaphore.Semaphore>;

export type Reservation = { _tag: "wait"; ms: number } | { _tag: "full"; ms: number } | { _tag: "deadline" };

/** Reserve the next slot of `t.key` at `now`. Pure apart from `slots`; `latestStart` is the last start that fits. */
export function reserve(slots: Slots, t: ThrottleSpec, now: number, maxQueueWaitMs: number, latestStart: number, windows: Windows = new Map()): Reservation {
  const ring = t.window ? windows.get(t.key) : undefined;
  const full = t.window !== undefined && ring !== undefined && ring.times.length >= t.window.max;
  const windowStart = t.window && ring && full ? (ring.times[ring.next] as number) + t.window.ms : 0;
  const start = Math.max(now, slots.get(t.key) ?? 0, windowStart);
  const wait = start - now;
  if (wait > maxQueueWaitMs) return { _tag: "full", ms: wait };
  if (start > latestStart) return { _tag: "deadline" };
  slots.set(t.key, start + 1000 / t.perSecond);
  if (t.window) recordStart(windows, t.key, t.window.max, start);
  return { _tag: "wait", ms: wait };
}

function recordStart(windows: Windows, key: string, max: number, start: number): void {
  const ring = windows.get(key) ?? { times: [], next: 0 };
  windows.set(key, ring);
  if (ring.times.length < max) {
    ring.times.push(start);
    return;
  }
  ring.times[ring.next] = start;
  ring.next = (ring.next + 1) % max;
}

const NO_TIME = "no time left within the tool's deadline";

function placesOf(places: Places, key: string, max: number): Semaphore.Semaphore {
  let p = places.get(key);
  if (!p) {
    p = Semaphore.makeUnsafe(max);
    places.set(key, p);
  }
  return p;
}

/**
 * Take one of `t.key`'s places, given back when the current scope closes; the ms spent waiting for it (0 for a key
 * without `maxInFlight`). How long the wait will be is unknown up front, so it is cut off rather than refused.
 */
export const takePlace = Effect.fn("core.takePlace")(function* (places: Places, t: ThrottleSpec, source: string, url: string): Effect.fn.Return<number, UpstreamError, Scope.Scope> {
  if (t.maxInFlight === undefined) return 0;
  const { maxQueueWaitMs } = yield* UpstreamSettings;
  const deadline = yield* currentDeadline();
  const now = yield* Clock.currentTimeMillis;
  const left = deadline === undefined ? Infinity : deadline - MARGIN_MS - now;
  const full = left < maxQueueWaitMs
    ? { reason: "deadline" as const, message: NO_TIME }
    : { reason: "overloaded" as const, message: `too many requests in flight (waited ${Math.ceil(maxQueueWaitMs / 1000)} s); try again later` };
  yield* placesOf(places, t.key, t.maxInFlight)
    .takeScoped(1)
    .pipe(Effect.timeoutOrElse({
      duration: Math.max(0, Math.min(maxQueueWaitMs, left)),
      orElse: () => Effect.fail(new UpstreamError({ source, status: 0, url, ...full })),
    }));
  return (yield* Clock.currentTimeMillis) - now;
});

/** Wait for a slot of `t.key`; `queuedMs` is what the caller already queued, taken off `maxQueueWaitMs`. */
export const throttleWait = Effect.fn("core.throttleWait")(function* (slots: Slots, windows: Windows, t: ThrottleSpec, source: string, url: string, queuedMs = 0): Effect.fn.Return<void, UpstreamError> {
  const settings = yield* UpstreamSettings;
  const deadline = yield* currentDeadline();
  const now = yield* Clock.currentTimeMillis;
  // same rule as fitsBudget, read once so checking and reserving happen in one synchronous step
  const latestStart = deadline === undefined ? Infinity : deadline - MARGIN_MS;
  const r = reserve(slots, t, now, settings.maxQueueWaitMs - queuedMs, latestStart, windows);
  if (r._tag === "full") {
    const message = `too many queued requests (next slot in ${Math.ceil(r.ms / 1000)} s); try again later`;
    return yield* new UpstreamError({ source, status: 0, message, url, reason: "overloaded" });
  }
  if (r._tag === "deadline") {
    return yield* new UpstreamError({ source, status: 0, message: NO_TIME, url, reason: "deadline" });
  }
  if (r.ms > 0) yield* Effect.sleep(r.ms);
});
