/**
 * A route wrapper that holds gated requests until the test releases them, to prove a concurrency bound without a
 * real sleep: requests that match `gated` count as in flight until `release()` lets the oldest one go.
 * Use it inside `drive(...)` together with `proveTwoAtATime`, which waits in event-loop turns (the clock is virtual).
 */
import { Effect } from "effect";
import type { FetchCall, Route } from "./effect.ts";

export interface Latch {
  route: Route;
  started(): number;
  live(): number;
  peak(): number;
  /** Let the oldest held request go. */
  release(): void;
  /** Let every held and future request go. */
  open(): void;
}

export function latch(inner: Route, gated: (u: URL, call: FetchCall) => boolean): Latch {
  const held: (() => void)[] = [];
  let started = 0;
  let live = 0;
  let peak = 0;
  let opened = false;
  const route: Route = async (u, call) => {
    if (!gated(u, call)) return inner(u, call);
    started++;
    live++;
    peak = Math.max(peak, live);
    if (!opened) await new Promise<void>((r) => held.push(r));
    live--;
    return inner(u, call);
  };
  return {
    route,
    started: () => started,
    live: () => live,
    peak: () => peak,
    release: () => held.shift()?.(),
    open() {
      opened = true;
      for (const r of held.splice(0)) r();
    },
  };
}

const TURN = Effect.promise(() => new Promise<void>((r) => setTimeout(r, 0)));
const TURNS = 40;

/** Wait (in event-loop turns) until `ok()`, at most `max` turns; fails the run when it never holds. */
export function until(ok: () => boolean, what: string, max = 300): Effect.Effect<void> {
  return Effect.gen(function* () {
    for (let i = 0; i < max; i++) {
      if (ok()) return;
      yield* TURN;
    }
    return yield* Effect.die(new Error(`latch: ${what} never happened`));
  });
}

/** For `TURNS` turns, `ok()` must keep holding (virtual time moves 100 ms a turn, past the 500 ms throttle gap). */
export function holds(ok: () => boolean, what: string): Effect.Effect<void> {
  return Effect.gen(function* () {
    for (let i = 0; i < TURNS; i++) {
      if (!ok()) return yield* Effect.die(new Error(`latch: ${what} broke`));
      yield* TURN;
    }
  });
}

/**
 * Two requests start and stay in flight; while both are held no third starts; releasing one lets exactly a third
 * start; then everything is let go. Fails (dies) for a bound of 1 (the second never starts) and for 3 or more.
 */
export function proveTwoAtATime(l: Latch): Effect.Effect<void> {
  return Effect.gen(function* () {
    yield* until(() => l.started() >= 2, "a second request in flight");
    yield* holds(() => l.started() === 2 && l.live() === 2, "exactly two in flight while both are held");
    l.release();
    yield* until(() => l.started() >= 3, "a third request after one finished");
    yield* holds(() => l.started() === 3 && l.live() === 2, "two in flight after the third started");
    l.open();
  });
}
