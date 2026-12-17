/**
 * The cache in front of every upstream fetch (spec "A tool call", step 3):
 *
 * - A stored value younger than the route's TTL answers without a fetch.
 * - Otherwise the fetch runs. Concurrent callers of one `source:key` share one fetch fiber; it is interrupted only
 *   when its last waiter is, and forgotten once it settles. A success is stored as JSON text, fresh for the TTL and
 *   usable as fallback for `staleSeconds` (default: the TTL's class, `staleLimitSeconds`).
 * - A failure the cutoff counts (or a deadline cut-off, or an open cutoff) answers with the stored value while it is
 *   within its fallback limit, and leaves a `StaleNote` when the caller provides `StaleNotes`. Every other failure
 *   (4xx, refusals) propagates.
 *
 * Every caller gets its own parsed copy, safe to mutate. A value JSON can't encode (BigInt, cycles) is returned
 * uncached. With CACHE_DISABLED the store neither reads nor writes, so every call fetches and nothing falls back.
 */
import { Cause, Clock, Context, Effect, Exit, Fiber, Layer, Option, Ref } from "effect";
import { isFallbackEligible } from "../errors.ts";
import { StaleNotes, staleLimitSeconds, staleReason } from "./stale.ts";
import { CacheStore, type Row } from "./store.ts";

export interface CacheRoute<A> {
  source: string;
  key: string;
  ttlSeconds: number;
  /** How long a stored value may stand in for a failed fetch; default `staleLimitSeconds(ttlSeconds)`. */
  staleSeconds?: number;
  /** Skip a fresh stored value (it still serves as fallback). */
  fresh?: boolean;
  /** A stored value failing this is neither a hit nor a fallback. */
  valid?: (value: A) => boolean;
}

export class Cache extends Context.Service<
  Cache,
  {
    cached<A, E, R>(route: CacheRoute<A>, fetch: Effect.Effect<A, E, R>): Effect.Effect<A, E, R>;
  }
>()("dutch-data/Cache") {}

/** A fetch's outcome: the JSON text callers parse their copy from, or the value itself when JSON can't encode it. */
interface Settled {
  text: string | undefined;
  value: unknown;
}

/** One shared fetch. `token` tells this flight from a later one under the same id. */
interface Flight {
  readonly token: object;
  readonly fiber: Fiber.Fiber<Settled, unknown>;
  waiters: number;
}

type Flights = Map<string, Flight>;

interface Stored<A> {
  row: Row;
  value: A;
}

function encode(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

/** The row's value, or undefined when it doesn't parse or fails `valid` (a miss either way). */
function decodeRow<A>(row: Row | undefined, valid: ((value: A) => boolean) | undefined): Stored<A> | undefined {
  if (!row) return undefined;
  let value: A;
  try {
    // the row was written from this route's own fetch, so it holds an A
    value = JSON.parse(row.body) as A;
  } catch {
    return undefined;
  }
  return !valid || valid(value) ? { row, value } : undefined;
}

/** The caller's own copy of a settled value. */
function copyOf<A>(s: Settled): A {
  // a flight id is one route, whose fetch yields an A
  return (s.text === undefined ? s.value : JSON.parse(s.text)) as A;
}

/** Fetch, then store what JSON can encode. */
function fetchAndStore<A, E, R>(store: Context.Service.Shape<typeof CacheStore>, route: CacheRoute<A>, fetch: Effect.Effect<A, E, R>): Effect.Effect<Settled, E, R> {
  return Effect.gen(function* () {
    const value = yield* fetch;
    const text = encode(value);
    if (text === undefined) return { text, value };
    const now = yield* Clock.currentTimeMillis;
    const staleSeconds = route.staleSeconds ?? staleLimitSeconds(route.ttlSeconds);
    yield* store.put(route.source, {
      key: route.key,
      body: text,
      fetchedAt: now,
      freshUntil: now + route.ttlSeconds * 1000,
      staleUntil: now + staleSeconds * 1000,
    });
    // callers get the round-tripped value, as on a hit: the fetcher's object may hold what JSON drops
    return { text, value: undefined };
  });
}

function join<E, R>(flights: Flights, id: string, run: Effect.Effect<Settled, E, R>): Effect.Effect<Flight, never, R> {
  return Effect.gen(function* () {
    const existing = flights.get(id);
    if (existing) {
      existing.waiters++;
      return existing;
    }
    const token = {};
    const forget = Effect.sync(() => {
      if (flights.get(id)?.token === token) flights.delete(id);
    });
    // detached: the flight outlives any one caller (it keeps the first caller's services); it does not start before
    // it is registered below
    const fiber = yield* Effect.forkDetach(run.pipe(Effect.ensuring(forget)));
    const flight: Flight = { token, fiber, waiters: 1 };
    flights.set(id, flight);
    return flight;
  });
}

function leave(flights: Flights, id: string, flight: Flight): Effect.Effect<void> {
  return Effect.suspend(() => {
    flight.waiters--;
    if (flight.waiters > 0) return Effect.void;
    if (flights.get(id)?.token === flight.token) flights.delete(id);
    // the last waiter is gone: a still-running fetch has nobody to answer (a settled one ignores this)
    return Fiber.interrupt(flight.fiber);
  });
}

/** Run `run` as the shared flight for `id`, or wait for the one already running. */
function shared<E, R>(flights: Flights, id: string, run: Effect.Effect<Settled, E, R>): Effect.Effect<Settled, E, R> {
  const result = Effect.acquireUseRelease(
    join(flights, id, run),
    (flight) => Fiber.join(flight.fiber),
    (flight) => leave(flights, id, flight),
  );
  // the flight's error is its fetch's E: every caller of one id runs the same route
  return result as Effect.Effect<Settled, E, R>;
}

function recordNote(note: { source: string; fetchedAt: number; reason: string }): Effect.Effect<void> {
  return Effect.gen(function* () {
    const notes = yield* Effect.serviceOption(StaleNotes);
    if (Option.isSome(notes)) yield* Ref.update(notes.value, (all) => [...all, note]);
  });
}

/** The stored value in place of a failed fetch, when the failure allows it and the row is within its limit. */
function fallback<A, E>(route: CacheRoute<A>, stored: Stored<A> | undefined, cause: Cause.Cause<E>): Effect.Effect<A, E> {
  return Effect.gen(function* () {
    const reason = cause.reasons.find(Cause.isFailReason);
    const now = yield* Clock.currentTimeMillis;
    if (!reason || !stored || !isFallbackEligible(reason.error) || stored.row.staleUntil <= now) return yield* Effect.failCause(cause);
    const fetchedAt = stored.row.fetchedAt;
    yield* recordNote({ source: route.source, fetchedAt, reason: staleReason(reason.error, now) });
    yield* Effect.logInfo("serving stale cache entry").pipe(Effect.annotateLogs({ source: route.source, ageSeconds: Math.round((now - fetchedAt) / 1000) }));
    return stored.value;
  });
}

function cached<A, E, R>(
  store: Context.Service.Shape<typeof CacheStore>,
  flights: Flights,
  route: CacheRoute<A>,
  fetch: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return Effect.gen(function* () {
    const stored = decodeRow(yield* store.get(route.source, route.key), route.valid);
    const now = yield* Clock.currentTimeMillis;
    if (stored && !route.fresh && stored.row.freshUntil > now) return stored.value;
    const exit = yield* Effect.exit(shared(flights, `${route.source}\u0000${route.key}`, fetchAndStore(store, route, fetch)));
    if (Exit.isSuccess(exit)) return copyOf<A>(exit.value);
    return yield* fallback(route, stored, exit.cause);
  });
}

export const cacheLayer: Layer.Layer<Cache, never, CacheStore> = Layer.effect(
  Cache,
  Effect.gen(function* () {
    const store = yield* CacheStore;
    const flights: Flights = new Map();
    return Cache.of({ cached: (route, fetch) => cached(store, flights, route, fetch) });
  }),
);
