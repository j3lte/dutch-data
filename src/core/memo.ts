/**
 * Memo: a value kept in memory per key for a short time, shared by every call of this process. For parsed data that is
 * expensive to rebuild on each call although `Cache` still holds it (the CBS catalog: ~6 000 entries, 2 MB of JSON,
 * resolved by nearly every cbs call). The value is shared, not copied: callers must not mutate it.
 *
 * Only successes are kept; a failure is not, so the next call loads again. A value that came with a stale note (a
 * `Cache` fallback inside the load) is kept with its notes, which every hit gets too, but for `STALE_MS` at most: long
 * enough that a source that is down is not asked again on every call, short enough to notice it is back. Not under a
 * key without a time limit, whose load runs once: its notes are replayed for good.
 *
 * Calls that miss at once share one load (a flight, as in `Cache`): it runs detached, under the latest deadline of its
 * waiters and with its own stale notes, so a caller that is interrupted does not cancel it for the others; when the
 * last caller waiting for it is gone, it is interrupted. A caller with clearly less time than the flight stops waiting
 * before its deadline and runs `load` itself: with no time left for upstream, that answers from what `Cache` has
 * stored. When that fails on the deadline too, it takes what the flight still brings in the time left. Not under a key without a time limit: such a load may only run
 * once at a time. Time comes from `Clock`; every layer starts empty.
 *
 * Keys can come from a caller (an area name) or change over time (a data generation), so storing a value drops the
 * expired ones and keeps at most `MAX_EXPIRING` with a time limit, the oldest going first. An entry without a limit
 * (`Infinity`) is never dropped: some guard work that must happen once per process. A `ttlMs` of 0 stores nothing,
 * which leaves only the shared load.
 */
import { Clock, Context, Effect, Fiber, Layer, Ref } from "effect";
import { recordNotes, StaleNotes, type StaleNote } from "./cache/stale.ts";
import { Deadline, type DeadlineRef } from "./deadline.ts";
import { boundedWait, lastResort, movingDeadline, outlasts, runFlight, type Waiting } from "./flight.ts";

export const MAX_EXPIRING = 300;
export const STALE_MS = 60_000;

export class Memo extends Context.Service<
  Memo,
  {
    /** `load`'s value under `key`, reused for `ttlMs` after it was loaded. One key holds one kind of value. */
    get<A, E, R>(key: string, ttlMs: number, load: Effect.Effect<A, E, R>): Effect.Effect<A, E, R>;
  }
>()("dutch-data/Memo") {}

interface Entry {
  at: number;
  ttlMs: number;
  value: unknown;
  /** Empty for a fresh value. */
  notes: readonly StaleNote[];
}

/** One shared load; `waiting` holds the callers still waiting for it. */
interface Flight {
  readonly fiber: Fiber.Fiber<unknown, unknown>;
  readonly waiting: Waiting;
  readonly notes: Ref.Ref<StaleNote[]>;
}

interface State {
  readonly entries: Map<string, Entry>;
  readonly flights: Map<string, Flight>;
}

/** Drop what has expired at `now`; the keys left that have a time limit, oldest first (the map's insertion order). */
function sweep(entries: Map<string, Entry>, now: number): string[] {
  const expiring: string[] = [];
  for (const [key, e] of entries) {
    if (now - e.at >= e.ttlMs) entries.delete(key);
    else if (e.ttlMs !== Number.POSITIVE_INFINITY) expiring.push(key);
  }
  return expiring;
}

function store(entries: Map<string, Entry>, key: string, entry: Entry, now: number): void {
  if (entry.ttlMs <= 0) return;
  // re-inserted, so a reloaded key counts as new
  entries.delete(key);
  entries.set(key, entry);
  const expiring = sweep(entries, now);
  for (const old of expiring.slice(0, Math.max(0, expiring.length - MAX_EXPIRING))) entries.delete(old);
}

/** Join the running load for `key`, or start it: detached, keeping a fresh value, forgotten when it ends. */
const join = Effect.fn("core.memo.join")(function* <A, E, R>(st: State, key: string, ttlMs: number, me: object, load: Effect.Effect<A, E, R>): Effect.fn.Return<Flight, never, R> {
  const deadline = yield* Deadline;
  const running = st.flights.get(key);
  if (running) {
    running.waiting.set(me, deadline);
    return running;
  }
  const at = yield* Clock.currentTimeMillis;
  const waiting: Waiting = new Map([[me, deadline]]);
  const notes = Ref.makeUnsafe<StaleNote[]>([]);
  const keep = Effect.fnUntraced(function* (value: A) {
    const stale = yield* Ref.get(notes);
    const now = yield* Clock.currentTimeMillis;
    // a stale value's time starts when it arrives: a load that fell back may have spent long on retries first
    const entry = stale.length > 0 && ttlMs !== Number.POSITIVE_INFINITY ? { at: now, ttlMs: Math.min(ttlMs, STALE_MS), value, notes: stale } : { at, ttlMs, value, notes: stale };
    store(st.entries, key, entry, now);
  });
  const forget = Effect.sync(() => {
    if (st.flights.get(key) === flight) st.flights.delete(key);
  });
  // registered below before it can run: forkDetach only schedules the fiber
  const fiber = yield* Effect.forkDetach(
    runFlight(load, waiting, notes).pipe(
      Effect.tap(keep),
      Effect.provideService(Deadline, movingDeadline(waiting)),
      Effect.provideService(StaleNotes, notes),
      Effect.ensuring(forget),
    ),
  );
  const flight: Flight = { fiber, waiting, notes };
  st.flights.set(key, flight);
  return flight;
});

function leave(st: State, key: string, flight: Flight, me: object): Effect.Effect<void> {
  return Effect.suspend(() => {
    flight.waiting.delete(me);
    if (flight.waiting.size > 0) return Effect.void;
    if (st.flights.get(key) === flight) st.flights.delete(key);
    // nobody waits for the value any more; a load that already ended ignores this
    return Fiber.interrupt(flight.fiber);
  });
}

/**
 * The load's outcome for one waiter, whose stale notes get the flight's. Past `deadline` (undefined: none) the waiter
 * runs `load` itself instead, but only when the flight runs for a later caller: the one it runs for waits it out, as
 * what is left may be enough to finish and a second run would not be.
 */
const wait = Effect.fn("core.memo.wait")(function* <A, E, R>(flight: Flight, deadline: DeadlineRef, load: Effect.Effect<A, E, R>): Effect.fn.Return<A, E, R> {
  const shared = Effect.gen(function* () {
    const exit = yield* Effect.exit(Fiber.join(flight.fiber as Fiber.Fiber<A, E>));
    yield* recordNotes(yield* Ref.get(flight.notes));
    return yield* exit;
  });
  // its stale notes count only when its value does: the flight may still win while a cut run is held back
  const own = Effect.gen(function* () {
    const notes = Ref.makeUnsafe<StaleNote[]>([]);
    const value = yield* lastResort(load, deadline).pipe(Effect.provideService(StaleNotes, notes));
    yield* recordNotes(yield* Ref.get(notes));
    return value;
  }) as Effect.Effect<A, E, R>;
  return yield* boundedWait(shared, deadline, own, () => outlasts(flight.waiting, deadline));
});

function make(): Context.Service.Shape<typeof Memo> {
  const st: State = { entries: new Map(), flights: new Map() };
  return {
    get: Effect.fn("core.memo.get")(function* <A, E, R>(key: string, ttlMs: number, load: Effect.Effect<A, E, R>): Effect.fn.Return<A, E, R> {
      const now = yield* Clock.currentTimeMillis;
      const hit = st.entries.get(key);
      // a key is only ever loaded by one kind of `load`, so its value is that load's A and its failure E
      if (hit && now - hit.at < Math.min(ttlMs, hit.ttlMs)) {
        yield* recordNotes(hit.notes);
        return hit.value as A;
      }
      const me = {};
      const deadline = ttlMs === Number.POSITIVE_INFINITY ? undefined : yield* Deadline;
      return yield* Effect.acquireUseRelease(
        join(st, key, ttlMs, me, load),
        (flight) => wait(flight, deadline, load),
        (flight) => leave(st, key, flight, me),
      );
    }),
  };
}

export const memoLayer: Layer.Layer<Memo> = Layer.sync(Memo, make);
