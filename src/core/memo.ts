/**
 * Memo: a value kept in memory per key for a short time, shared by every call of this process. For parsed data that
 * is expensive to rebuild on each call although `Cache` still holds it (the CBS catalog: ~6 000 entries, 2 MB of
 * JSON, resolved by nearly every cbs call). The value is shared, not copied: callers must not mutate it.
 *
 * Only successes are kept; a failure is not, so the next call loads again. Calls that miss at once share one load
 * (a flight, as in `Cache`): it runs detached, so a caller that is interrupted does not cancel it for the others;
 * when the last caller waiting for it is gone, it is interrupted. Time comes from `Clock`; every layer starts empty.
 *
 * Keys can come from a caller (an area name) or change over time (a data generation), so storing a value drops the
 * expired ones and keeps at most `MAX_EXPIRING` with a time limit, the oldest going first. An entry without a limit
 * (`Infinity`) is never dropped: some guard work that must happen once per process. A `ttlMs` of 0 stores nothing,
 * which leaves only the shared load.
 */
import { Clock, Context, Effect, Fiber, Layer } from "effect";

export const MAX_EXPIRING = 300;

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
}

/** One shared load; `waiting` counts the callers still waiting for it. */
interface Flight {
  readonly fiber: Fiber.Fiber<unknown, unknown>;
  waiting: number;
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

/** Join the running load for `key`, or start it: detached, keeping the value on success, forgotten when it ends. */
const join = Effect.fn("core.memo.join")(function* <A, E, R>(st: State, key: string, ttlMs: number, load: Effect.Effect<A, E, R>): Effect.fn.Return<Flight, never, R> {
  const running = st.flights.get(key);
  if (running) {
    running.waiting++;
    return running;
  }
  const at = yield* Clock.currentTimeMillis;
  const keep = (value: A) => Effect.map(Clock.currentTimeMillis, (now) => store(st.entries, key, { at, ttlMs, value }, now));
  const forget = Effect.sync(() => {
    if (st.flights.get(key) === flight) st.flights.delete(key);
  });
  // registered below before it can run: forkDetach only schedules the fiber
  const fiber = yield* Effect.forkDetach(load.pipe(Effect.tap(keep), Effect.ensuring(forget)));
  const flight: Flight = { fiber, waiting: 1 };
  st.flights.set(key, flight);
  return flight;
});

function leave(st: State, key: string, flight: Flight): Effect.Effect<void> {
  return Effect.suspend(() => {
    flight.waiting--;
    if (flight.waiting > 0) return Effect.void;
    if (st.flights.get(key) === flight) st.flights.delete(key);
    // nobody waits for the value any more; a load that already ended ignores this
    return Fiber.interrupt(flight.fiber);
  });
}

function make(): Context.Service.Shape<typeof Memo> {
  const st: State = { entries: new Map(), flights: new Map() };
  return {
    get: Effect.fn("core.memo.get")(function* <A, E, R>(key: string, ttlMs: number, load: Effect.Effect<A, E, R>): Effect.fn.Return<A, E, R> {
      const now = yield* Clock.currentTimeMillis;
      const hit = st.entries.get(key);
      // a key is only ever loaded by one kind of `load`, so its value is that load's A and its failure E
      if (hit && now - hit.at < ttlMs) return hit.value as A;
      return yield* Effect.acquireUseRelease(
        join(st, key, ttlMs, load),
        (flight) => Fiber.join(flight.fiber as Fiber.Fiber<A, E>),
        (flight) => leave(st, key, flight),
      );
    }),
  };
}

export const memoLayer: Layer.Layer<Memo> = Layer.sync(Memo, make);
