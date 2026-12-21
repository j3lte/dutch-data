/**
 * Per-key request spacing: `perSecond` starts per second, O(1) per call. A caller whose slot is more than
 * `maxQueueWaitMs` away fails fast (`overloaded`: not counted for the cutoff, but a stored value may answer it) and
 * reserves nothing: an unbounded queue would only turn a burst into timeouts minutes later. A slot that would start past the tool's deadline (minus the margin) fails `deadline`, also without a
 * reservation. An interrupted wait keeps its slot (as the old Throttle did): the spacing stays a lower bound.
 *
 * Optional sliding window (`window: { max, ms }`): at most `max` starts per `ms` per key, on top of the spacing. Two
 * limits to know:
 * - A full window fails `overloaded` at once when the wait for its oldest start exceeds `maxQueueWaitMs` (windows are
 *   minutes long, so that is the usual outcome); a stored value may still answer, as with a full spacing queue.
 * - The window is per process: each stdio client and each CLI call has its own. The shared SQLite cache is the only
 *   guard across processes.
 */
import { Clock, Effect } from "effect";
import { currentDeadline, MARGIN_MS } from "../deadline.ts";
import { UpstreamError } from "../errors.ts";
import { UpstreamSettings } from "./settings.ts";

export interface ThrottleSpec {
  key: string;
  perSecond: number;
  /** At most `max` request starts per `ms`, per key. Without it only the spacing applies. */
  window?: { max: number; ms: number };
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

/** Wait for a slot of `t.key`. */
export const throttleWait = Effect.fn("core.throttleWait")(function* (slots: Slots, windows: Windows, t: ThrottleSpec, source: string, url: string): Effect.fn.Return<void, UpstreamError> {
  const settings = yield* UpstreamSettings;
  const deadline = yield* currentDeadline();
  const now = yield* Clock.currentTimeMillis;
  // same rule as fitsBudget, read once so checking and reserving happen in one synchronous step
  const latestStart = deadline === undefined ? Infinity : deadline - MARGIN_MS;
  const r = reserve(slots, t, now, settings.maxQueueWaitMs, latestStart, windows);
  if (r._tag === "full") {
    const message = `too many queued requests (next slot in ${Math.ceil(r.ms / 1000)} s); try again later`;
    return yield* new UpstreamError({ source, status: 0, message, url, reason: "overloaded" });
  }
  if (r._tag === "deadline") {
    return yield* new UpstreamError({ source, status: 0, message: "no time left within the tool's deadline", url, reason: "deadline" });
  }
  if (r.ms > 0) yield* Effect.sleep(r.ms);
});
