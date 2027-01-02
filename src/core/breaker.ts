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
 * A success the caller marks `inconclusive` (a 429 or 5xx handed back as a value so the caller can read it) is not a success:
 * it neither resets the failures nor closes a probe, it says nothing either way (like an interrupt).
 *
 * Time comes from `Clock`, so TestClock drives it. State is in memory per process, bounded: keys come from callers too
 * (one per host of a caller-supplied URL), so a closed key without live failures is not stored (absent = closed),
 * failures that left the window are dropped whenever a key is touched, and at `maxKeys` the keys whose failures all
 * expired go first (one sweep per second at most), else the least recently touched caller-host key (one with a `:`),
 * and only when there is none the least recently touched source key.
 */
import { Cause, Clock, Context, Effect, Exit, Layer, Result } from "effect";
import { SourceUnavailable, isCounted } from "./errors.ts";

export const BREAKER = { failures: 5, windowMs: 60_000, openMs: 30_000, maxKeys: 10_000 } as const;

/** At most one sweep for expired keys per this many ms while the map is full; otherwise the oldest key goes. */
const SWEEP_MS = 1000;

export type BreakerState = { _tag: "closed"; failures: number[] } | { _tag: "open"; until: number } | { _tag: "half-open" };

export class Breaker extends Context.Service<
  Breaker,
  {
    guard<A, E, R>(key: string, source: string, effect: Effect.Effect<A, E, R>, inconclusive?: (a: A) => boolean): Effect.Effect<A, E | SourceUnavailable, R>;
    state(key: string): Effect.Effect<BreakerState>;
    /** Stored keys (closed keys without live failures are not stored). */
    size(): Effect.Effect<number>;
  }
>()("dutch-data/Breaker") {}

/** The service's state; only touched inside `Effect.sync` blocks, so each read-modify-write is atomic. */
interface Table {
  /** Insertion order = least recently touched first (every write deletes, then sets). */
  states: Map<string, BreakerState>;
  lastSweep: number;
}

/** What a call does after admission; `probeFrom` is the expired deadline an inconclusive probe goes back to. */
type Admission = { _tag: "run" } | { _tag: "probe"; probeFrom: number } | { _tag: "reject"; until: number };

const CLOSED: BreakerState = { _tag: "closed", failures: [] };

function liveFailures(failures: readonly number[], now: number): number[] {
  return failures.filter((t) => t > now - BREAKER.windowMs);
}

function isIdle(s: BreakerState, now: number): boolean {
  return s._tag === "closed" && liveFailures(s.failures, now).length === 0;
}

/** A key for one host of a caller-supplied URL (`overheid:<host>`): anyone can create many of them. */
function isCallerKey(key: string): boolean {
  return key.includes(":");
}

/** The least recently touched caller-host key, else the least recently touched key. */
function evictable(t: Table): string | undefined {
  let first: string | undefined;
  for (const k of t.states.keys()) {
    if (isCallerKey(k)) return k;
    first ??= k;
  }
  return first;
}

/**
 * Room for one more key: drop every idle key (at most once per SWEEP_MS), else the least recently touched caller-host
 * key, so a flood of caller URLs cannot evict (and so close) an open breaker of a real source. A source key goes only
 * when no caller-host key is left.
 */
function makeRoom(t: Table, now: number): void {
  if (now - t.lastSweep >= SWEEP_MS) {
    t.lastSweep = now;
    for (const [k, s] of t.states) if (isIdle(s, now)) t.states.delete(k);
  }
  if (t.states.size < BREAKER.maxKeys) return;
  const victim = evictable(t);
  if (victim !== undefined) t.states.delete(victim);
}

/** Store `next` for `key` (most recently touched); a closed state without failures is deleted instead. */
function put(t: Table, key: string, next: BreakerState, now: number): void {
  t.states.delete(key);
  if (next._tag === "closed" && next.failures.length === 0) return;
  if (t.states.size >= BREAKER.maxKeys) makeRoom(t, now);
  t.states.set(key, next);
}

/** The key's state with expired failures dropped (and an idle key deleted). */
function current(t: Table, key: string, now: number): BreakerState {
  const s = t.states.get(key);
  if (s === undefined) return CLOSED;
  if (s._tag !== "closed") return s;
  const failures = liveFailures(s.failures, now);
  if (failures.length === s.failures.length) return s;
  const next: BreakerState = { _tag: "closed", failures };
  put(t, key, next, now);
  return next;
}

function admit(t: Table, key: string, now: number): Admission {
  const s = current(t, key, now);
  if (s._tag === "closed") return { _tag: "run" };
  // A concurrent call has nothing better to retry on than "soon": the probe settles within its own deadline
  if (s._tag === "half-open") return { _tag: "reject", until: now };
  if (now < s.until) return { _tag: "reject", until: s.until };
  put(t, key, { _tag: "half-open" }, now);
  return { _tag: "probe", probeFrom: s.until };
}

/** Counted failure at `now` while closed; the new state, open when it was the last one the window allows. */
function recordFailure(s: BreakerState, now: number): BreakerState {
  if (s._tag !== "closed") return s;
  const failures = liveFailures(s.failures, now);
  failures.push(now);
  return failures.length >= BREAKER.failures ? { _tag: "open", until: now + BREAKER.openMs } : { _tag: "closed", failures };
}

/** What a call's exit says about the source. */
type Verdict = "success" | "counted" | "neutral";

function verdictOf<A>(exit: Exit.Exit<A, unknown>, inconclusive: ((a: A) => boolean) | undefined): Verdict {
  if (Exit.isSuccess(exit)) return inconclusive?.(exit.value) ? "neutral" : "success";
  const err = Cause.findError(exit.cause);
  return Result.isSuccess(err) && isCounted(err.success) ? "counted" : "neutral";
}

function logOpen(key: string, until: number): Effect.Effect<void> {
  return Effect.logWarning("breaker open").pipe(Effect.annotateLogs({ key, until }));
}

function logClosed(key: string): Effect.Effect<void> {
  return Effect.logInfo("breaker closed").pipe(Effect.annotateLogs({ key }));
}

const make = Effect.gen(function* () {
  const table: Table = { states: new Map(), lastSweep: Number.NEGATIVE_INFINITY };

  const update = (key: string, now: number, f: (s: BreakerState) => BreakerState): Effect.Effect<BreakerState> =>
    Effect.sync(() => {
      const before = current(table, key, now);
      const next = f(before);
      if (next !== before) put(table, key, next, now);
      return next;
    });

  /** Outcome of a call admitted while closed. A late result after the breaker moved on is ignored. */
  const settleRun = Effect.fn("core.settleRun")(function* (key: string, verdict: Verdict): Effect.fn.Return<void> {
    if (verdict === "neutral") return;
    const success = verdict === "success";
    const now = yield* Clock.currentTimeMillis;
    let opened: number | undefined;
    yield* update(key, now, (s) => {
      if (s._tag !== "closed") return s;
      const next = success ? CLOSED : recordFailure(s, now);
      opened = next._tag === "open" ? next.until : undefined;
      return next;
    });
    if (opened !== undefined) yield* logOpen(key, opened);
  });

  const settleProbe = Effect.fn("core.settleProbe")(function* (key: string, probeFrom: number, verdict: Verdict): Effect.fn.Return<void> {
    const now = yield* Clock.currentTimeMillis;
    if (verdict === "success") {
      yield* update(key, now, () => CLOSED);
      return yield* logClosed(key);
    }
    if (verdict === "neutral") {
      yield* update(key, now, () => ({ _tag: "open", until: probeFrom }));
      return;
    }
    const until = now + BREAKER.openMs;
    yield* update(key, now, () => ({ _tag: "open", until }));
    yield* logOpen(key, until);
  });

  function guard<A, E, R>(key: string, source: string, effect: Effect.Effect<A, E, R>, inconclusive?: (a: A) => boolean): Effect.Effect<A, E | SourceUnavailable, R> {
    // Uninterruptible from admission to the exit hook: a probe that is admitted always settles, so half-open can't stick
    return Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const admission = yield* Effect.sync(() => admit(table, key, now));
        if (admission._tag === "reject") return yield* new SourceUnavailable({ source, until: admission.until });
        const run = restore(effect);
        if (admission._tag === "run") return yield* run.pipe(Effect.onExit((exit) => settleRun(key, verdictOf(exit, inconclusive))));
        return yield* run.pipe(Effect.onExit((exit) => settleProbe(key, admission.probeFrom, verdictOf(exit, inconclusive))));
      }),
    );
  }

  return Breaker.of({
    guard,
    state: (key) => Effect.sync(() => table.states.get(key) ?? CLOSED),
    size: () => Effect.sync(() => table.states.size),
  });
});

export const breakerLayer: Layer.Layer<Breaker> = Layer.effect(Breaker, make);
