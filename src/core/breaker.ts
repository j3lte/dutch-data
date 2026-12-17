/**
 * Per-source cutoff (spec "Per-source cutoff"), one breaker per key:
 *
 * - closed: calls pass. A counted failure (`isCounted`) is remembered for `windowMs`; `failures` of them open the breaker
 *   for `openMs`. A success forgets them; failures that don't count (4xx, refusals) change nothing.
 * - open: calls fail `SourceUnavailable` without running. Once `until` has passed, the next call becomes the probe.
 * - half-open: exactly one probe is in flight; every other call fails `SourceUnavailable` without running. Probe success
 *   closes, a counted failure opens for another `openMs`. Anything else (interrupt, defect, a failure that doesn't count)
 *   says nothing about the source, so the breaker goes back to open with its old, already expired deadline and the next
 *   call probes again: it can never stay stuck in half-open.
 *
 * Time comes from `Clock`, so TestClock drives it. State is in memory per process.
 */
import { Cause, Clock, Context, Effect, Exit, Layer, Ref, Result } from "effect";
import { SourceUnavailable, isCounted } from "./errors.ts";

export const BREAKER = { failures: 5, windowMs: 60_000, openMs: 30_000 } as const;

export type BreakerState = { _tag: "closed"; failures: number[] } | { _tag: "open"; until: number } | { _tag: "half-open" };

export class Breaker extends Context.Service<
  Breaker,
  {
    guard<A, E, R>(key: string, source: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | SourceUnavailable, R>;
    state(key: string): Effect.Effect<BreakerState>;
  }
>()("dutch-data/Breaker") {}

type States = ReadonlyMap<string, BreakerState>;

/** What a call does after admission; `probeFrom` is the expired deadline an inconclusive probe goes back to. */
type Admission = { _tag: "run" } | { _tag: "probe"; probeFrom: number } | { _tag: "reject"; until: number };

const CLOSED: BreakerState = { _tag: "closed", failures: [] };

function withState(states: States, key: string, next: BreakerState): States {
  return new Map(states).set(key, next);
}

function admit(states: States, key: string, now: number): readonly [Admission, States] {
  const s = states.get(key) ?? CLOSED;
  if (s._tag === "closed") return [{ _tag: "run" }, states];
  // A concurrent call has nothing better to retry on than "soon": the probe settles within its own deadline
  if (s._tag === "half-open") return [{ _tag: "reject", until: now }, states];
  if (now < s.until) return [{ _tag: "reject", until: s.until }, states];
  return [{ _tag: "probe", probeFrom: s.until }, withState(states, key, { _tag: "half-open" })];
}

/** Counted failure at `now` while closed; the new state, open when it was the last one the window allows. */
function recordFailure(s: BreakerState, now: number): BreakerState {
  if (s._tag !== "closed") return s;
  const failures = s.failures.filter((t) => t > now - BREAKER.windowMs);
  failures.push(now);
  return failures.length >= BREAKER.failures ? { _tag: "open", until: now + BREAKER.openMs } : { _tag: "closed", failures };
}

function isFailureThatCounts(exit: Exit.Exit<unknown, unknown>): boolean {
  if (Exit.isSuccess(exit)) return false;
  const err = Cause.findError(exit.cause);
  return Result.isSuccess(err) && isCounted(err.success);
}

function logOpen(key: string, until: number): Effect.Effect<void> {
  return Effect.logWarning("breaker open").pipe(Effect.annotateLogs({ key, until }));
}

function logClosed(key: string): Effect.Effect<void> {
  return Effect.logInfo("breaker closed").pipe(Effect.annotateLogs({ key }));
}

const make = Effect.gen(function* () {
  const ref = yield* Ref.make<States>(new Map());

  const update = (key: string, f: (s: BreakerState) => BreakerState): Effect.Effect<BreakerState> =>
    Ref.modify(ref, (states) => {
      const next = f(states.get(key) ?? CLOSED);
      return [next, withState(states, key, next)] as const;
    });

  /** Outcome of a call admitted while closed. A late result after the breaker moved on is ignored. */
  const settleRun = (key: string, exit: Exit.Exit<unknown, unknown>): Effect.Effect<void> =>
    Effect.gen(function* () {
      const success = Exit.isSuccess(exit);
      if (!success && !isFailureThatCounts(exit)) return;
      const now = yield* Clock.currentTimeMillis;
      let opened: number | undefined;
      yield* update(key, (s) => {
        if (s._tag !== "closed") return s;
        const next = success ? CLOSED : recordFailure(s, now);
        opened = next._tag === "open" ? next.until : undefined;
        return next;
      });
      if (opened !== undefined) yield* logOpen(key, opened);
    });

  const settleProbe = (key: string, probeFrom: number, exit: Exit.Exit<unknown, unknown>): Effect.Effect<void> =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (Exit.isSuccess(exit)) {
        yield* update(key, () => CLOSED);
        return yield* logClosed(key);
      }
      if (!isFailureThatCounts(exit)) {
        yield* update(key, () => ({ _tag: "open", until: probeFrom }));
        return;
      }
      const until = now + BREAKER.openMs;
      yield* update(key, () => ({ _tag: "open", until }));
      yield* logOpen(key, until);
    });

  function guard<A, E, R>(key: string, source: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | SourceUnavailable, R> {
    // Uninterruptible from admission to the exit hook: a probe that is admitted always settles, so half-open can't stick
    return Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const admission = yield* Ref.modify(ref, (states) => admit(states, key, now));
        if (admission._tag === "reject") return yield* new SourceUnavailable({ source, until: admission.until });
        const run = restore(effect);
        if (admission._tag === "run") return yield* run.pipe(Effect.onExit((exit) => settleRun(key, exit)));
        return yield* run.pipe(Effect.onExit((exit) => settleProbe(key, admission.probeFrom, exit)));
      }),
    );
  }

  return Breaker.of({ guard, state: (key) => Ref.get(ref).pipe(Effect.map((states) => states.get(key) ?? CLOSED)) });
});

export const breakerLayer: Layer.Layer<Breaker> = Layer.effect(Breaker, make);
