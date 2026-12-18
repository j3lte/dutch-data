/**
 * Per-key request spacing: `perSecond` starts per second, O(1) per call. A caller whose slot is more than
 * `maxQueueWaitMs` away fails fast (`overloaded`: not counted for the cutoff, but a stored value may answer it) and
 * reserves nothing: an unbounded queue would only turn a burst into timeouts minutes later. A slot that would start past the tool's deadline (minus the margin) fails `deadline`, also without a
 * reservation. An interrupted wait keeps its slot (as the old Throttle did): the spacing stays a lower bound.
 */
import { Clock, Effect } from "effect";
import { currentDeadline, MARGIN_MS } from "../deadline.ts";
import { UpstreamError } from "../errors.ts";
import { UpstreamSettings } from "./settings.ts";

export interface ThrottleSpec {
  key: string;
  perSecond: number;
}

/** Next free start (epoch ms) per throttle key. Owned by one `Upstream` instance. */
export type Slots = Map<string, number>;

export type Reservation = { _tag: "wait"; ms: number } | { _tag: "full"; ms: number } | { _tag: "deadline" };

/** Reserve the next slot of `t.key` at `now`. Pure apart from `slots`; `latestStart` is the last start that fits. */
export function reserve(slots: Slots, t: ThrottleSpec, now: number, maxQueueWaitMs: number, latestStart: number): Reservation {
  const start = Math.max(now, slots.get(t.key) ?? 0);
  const wait = start - now;
  if (wait > maxQueueWaitMs) return { _tag: "full", ms: wait };
  if (start > latestStart) return { _tag: "deadline" };
  slots.set(t.key, start + 1000 / t.perSecond);
  return { _tag: "wait", ms: wait };
}

/** Wait for a slot of `t.key`. */
export const throttleWait = Effect.fn("core.throttleWait")(function* (slots: Slots, t: ThrottleSpec, source: string, url: string): Effect.fn.Return<void, UpstreamError> {
  const settings = yield* UpstreamSettings;
  const deadline = yield* currentDeadline();
  const now = yield* Clock.currentTimeMillis;
  // same rule as fitsBudget, read once so checking and reserving happen in one synchronous step
  const latestStart = deadline === undefined ? Infinity : deadline - MARGIN_MS;
  const r = reserve(slots, t, now, settings.maxQueueWaitMs, latestStart);
  if (r._tag === "full") {
    const message = `too many queued requests (next slot in ${Math.ceil(r.ms / 1000)} s); try again later`;
    return yield* new UpstreamError({ source, status: 0, message, url, reason: "overloaded" });
  }
  if (r._tag === "deadline") {
    return yield* new UpstreamError({ source, status: 0, message: "no time left within the tool's deadline", url, reason: "deadline" });
  }
  if (r.ms > 0) yield* Effect.sleep(r.ms);
});
