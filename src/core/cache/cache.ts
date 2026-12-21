/**
 * The cache in front of every upstream fetch (spec "A tool call", step 3):
 *
 * - A stored value younger than the route's TTL answers without a fetch.
 * - Otherwise the fetch runs. Concurrent callers of one `source:key` share one fetch fiber; it is interrupted only
 *   when its last waiter is, and forgotten once it settles. It runs under the latest deadline of the callers still
 *   waiting; each caller waits only within its own deadline (then fails `deadline`, eligible for the fallback), and
 *   every caller gets the stale notes recorded inside it. A success is stored fresh for the TTL and usable as fallback
 *   for `staleSeconds` (default: the TTL's class, `staleLimitSeconds`). A string value is stored as it is (kind
 *   `text`), anything else as JSON text; bodies from 4 KB are compressed (codec.ts).
 * - A failure the cutoff counts (or a deadline cut-off, or an open cutoff) answers with the stored value while it is
 *   within its fallback limit, and leaves a `StaleNote` when the caller provides `StaleNotes`. Every other failure
 *   (4xx, refusals) propagates.
 *
 * Every caller gets its own parsed copy, safe to mutate. A value JSON can't encode (BigInt, cycles) is returned
 * uncached. A stored row this runtime cannot read (unknown codec or kind, failed decode, wrong length, bad JSON) is a
 * miss: it is fetched again and overwritten, never an error and never a partial value. With CACHE_DISABLED the store
 * neither reads nor writes, so every call fetches and nothing falls back.
 */
import { Cause, Clock, Context, Effect, Exit, Fiber, Layer, Option, Ref } from "effect";
import { currentDeadline, Deadline, MARGIN_MS, type MovingDeadline } from "../deadline.ts";
import { isFallbackEligible, UpstreamError } from "../errors.ts";
import { StaleNotes, staleLimitSeconds, staleReason, type StaleNote } from "./stale.ts";
import { CacheStore, type Kind, type Row } from "./store.ts";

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
    /** Fails with the fetch's E, or `UpstreamError { reason: "deadline" }` when the caller's deadline ends its wait. */
    cached<A, E, R>(route: CacheRoute<A>, fetch: Effect.Effect<A, E, R>): Effect.Effect<A, E | UpstreamError, R>;
    /**
     * A read-only look: the fresh, valid stored value, else undefined. No fetch, no log, no stale fallback, no store
     * write (`route.fresh` forces a miss).
     */
    peek<A>(route: CacheRoute<A>): Effect.Effect<A | undefined>;
  }
>()("dutch-data/Cache") {}

/**
 * A fetch's outcome: the text callers make their copy from (a string value itself for `text`, else its JSON), or the
 * value itself when JSON can't encode it.
 */
interface Settled {
  text: string | undefined;
  kind: Kind;
  value: unknown;
}

/**
 * One shared fetch. `token` tells this flight from a later one under the same id. `waiting` holds the deadline of
 * every caller still waiting for it (`undefined` = none): the flight runs under the longest of them, never under the
 * first caller's alone. `notes` collects the stale notes recorded inside the flight; every caller copies them.
 */
interface Flight {
  readonly token: object;
  readonly fiber: Fiber.Fiber<Settled, unknown>;
  readonly waiting: Map<object, number | undefined>;
  readonly notes: Ref.Ref<StaleNote[]>;
}

type Flights = Map<string, Flight>;

interface Stored<A> {
  row: Row;
  value: A;
}

function encodeJson(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

/**
 * A string goes in as it is only when SQLite text storage keeps it unchanged: both drivers mangle a lone surrogate
 * and may cut at a NUL, so those go through JSON (which escapes them).
 */
function storesAsText(s: string): boolean {
  return s.isWellFormed() && !s.includes("\u0000");
}

function encode(value: unknown): { text: string; kind: Kind } | undefined {
  if (typeof value === "string" && storesAsText(value)) return { text: value, kind: "text" };
  const text = encodeJson(value);
  return text === undefined ? undefined : { text, kind: "json" };
}

/** The row's text read as a value: undefined for a kind this version doesn't know, or JSON that doesn't parse. */
function parseText(text: string, kind: string): { value: unknown } | undefined {
  if (kind === "text") return { value: text };
  if (kind !== "json") return undefined;
  try {
    return { value: JSON.parse(text) };
  } catch {
    return undefined;
  }
}

/** The row's value, or undefined when it can't be read or fails `valid` (a miss either way). */
function decodeRow<A>(row: Row | undefined, valid: ((value: A) => boolean) | undefined): Stored<A> | undefined {
  if (!row) return undefined;
  const text = row.read();
  const parsed = text === undefined ? undefined : parseText(text, row.kind);
  if (!parsed) return undefined;
  // the row was written from this route's own fetch, so it holds an A
  const value = parsed.value as A;
  return !valid || valid(value) ? { row, value } : undefined;
}

/** The caller's own copy of a settled value. */
function copyOf<A>(s: Settled): A {
  // a flight id is one route, whose fetch yields an A
  return (s.text === undefined ? s.value : parseText(s.text, s.kind)?.value) as A;
}

/** Debug line for a value that was answered but not stored; the key stays out (it may hold query details). */
function notStored(source: string, reason: "unencodable" | "invalid"): Effect.Effect<void> {
  return Effect.logDebug("cache value not stored").pipe(Effect.annotateLogs({ source, reason }));
}

/** Fetch, then store what JSON can encode. */
const fetchAndStore = Effect.fn("core.fetchAndStore")(function* <A, E, R>(store: Context.Service.Shape<typeof CacheStore>, route: CacheRoute<A>, fetch: Effect.Effect<A, E, R>): Effect.fn.Return<Settled, E, R> {
  const value = yield* fetch;
  const encoded = encode(value);
  if (encoded === undefined) {
    yield* notStored(route.source, "unencodable");
    return { text: undefined, kind: "json", value };
  }
  const { text, kind } = encoded;
  // a value failing `valid` is answered but not stored: it would overwrite the row that serves as fallback
  if (route.valid && !route.valid(value)) {
    yield* notStored(route.source, "invalid");
    return { text, kind, value: undefined };
  }
  const now = yield* Clock.currentTimeMillis;
  const staleSeconds = route.staleSeconds ?? staleLimitSeconds(route.ttlSeconds);
  yield* store.put(route.source, {
    key: route.key,
    body: text,
    kind,
    fetchedAt: now,
    freshUntil: now + route.ttlSeconds * 1000,
    // a staleSeconds below the TTL cuts the row's whole life short, on purpose: politie person data (1 d TTL, 1 h
    // staleSeconds) is never served older than that, fresh or as fallback
    staleUntil: now + staleSeconds * 1000,
  });
  // callers get the round-tripped value, as on a hit: the fetcher's object may hold what JSON drops
  return { text, kind, value: undefined };
});

/**
 * How far past its margin a caller still waits for a flight. A caller whose deadline is the flight's own sees the
 * flight's deadline failure (cut at the margin) first; a caller with less time than the flight stops waiting here and
 * still has most of the margin for its stale fallback.
 */
const JOIN_GRACE_MS = 1_000;

/** The deadline a flight runs under: the latest of its waiting callers', none when one of them has none. */
function flightDeadline(waiting: Map<object, number | undefined>): number | undefined {
  let latest: number | undefined;
  for (const d of waiting.values()) {
    if (d === undefined) return undefined;
    if (latest === undefined || d > latest) latest = d;
  }
  return latest;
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
 * The flight's fetch. An attempt takes its time budget when it starts, so a caller joining later with more time
 * cannot stretch it: when the deadline cut the fetch and a caller with more time joined meanwhile, it runs again for
 * that caller. Each rerun needs a later deadline than the last, so it ends.
 */
const runFlight = Effect.fn("core.cache.runFlight")(function* <E, R>(run: Effect.Effect<Settled, E, R>, waiting: Map<object, number | undefined>): Effect.fn.Return<Settled, E, R> {
  for (;;) {
    const before = flightDeadline(waiting);
    const exit = yield* Effect.exit(run);
    if (Exit.isSuccess(exit) || !cutByDeadline(exit.cause) || !extended(before, flightDeadline(waiting))) return yield* exit;
  }
});

const join = Effect.fn("core.cache.join")(function* <E, R>(flights: Flights, id: string, me: object, deadline: number | undefined, run: Effect.Effect<Settled, E, R>): Effect.fn.Return<Flight, never, R> {
  const existing = flights.get(id);
  if (existing) {
    existing.waiting.set(me, deadline);
    return existing;
  }
  const token = {};
  const waiting = new Map<object, number | undefined>([[me, deadline]]);
  const notes = Ref.makeUnsafe<StaleNote[]>([]);
  const moving: MovingDeadline = { current: () => flightDeadline(waiting) };
  const forget = Effect.sync(() => {
    if (flights.get(id)?.token === token) flights.delete(id);
  });
  // detached: the flight outlives any one caller. It keeps the first caller's services, except its deadline (the
  // waiting callers' latest) and its stale notes (the flight's own, copied to every caller). It does not start
  // before it is registered below.
  const fiber = yield* Effect.forkDetach(
    runFlight(run, waiting).pipe(Effect.provideService(Deadline, moving), Effect.provideService(StaleNotes, notes), Effect.ensuring(forget)),
  );
  const flight: Flight = { token, fiber, waiting, notes };
  flights.set(id, flight);
  return flight;
});

function leave(flights: Flights, id: string, flight: Flight, me: object): Effect.Effect<void> {
  return Effect.suspend(() => {
    flight.waiting.delete(me);
    if (flight.waiting.size > 0) return Effect.void;
    if (flights.get(id)?.token === flight.token) flights.delete(id);
    // the last waiter is gone: a still-running fetch has nobody to answer (a settled one ignores this)
    return Fiber.interrupt(flight.fiber);
  });
}

/**
 * Wait for the flight within this caller's own deadline: past it the caller fails `deadline` (so it can fall back
 * to stale data) while the flight goes on for the others. Either way the flight's stale notes so far become the
 * caller's.
 */
const wait = Effect.fn("core.cache.wait")(function* <E>(flight: Flight, source: string, deadline: number | undefined): Effect.fn.Return<Settled, E | UpstreamError> {
  // sound: a flight id is one route (source + key), and every caller of a route runs the same fetch, whose error is E
  const joined = Fiber.join(flight.fiber) as Effect.Effect<Settled, E>;
  const now = yield* Clock.currentTimeMillis;
  const bounded =
    deadline === undefined
      ? joined
      : joined.pipe(
          Effect.timeoutOrElse({
            duration: Math.max(0, deadline - MARGIN_MS + JOIN_GRACE_MS - now),
            orElse: () => Effect.fail(new UpstreamError({ source, status: 0, message: "no time left within the tool's deadline", reason: "deadline" })),
          }),
        );
  const exit = yield* Effect.exit(bounded);
  yield* recordNotes(yield* Ref.get(flight.notes));
  return yield* exit;
});

/** Run `run` as the shared flight for `id`, or wait for the one already running. */
const shared = Effect.fn("core.cache.shared")(function* <E, R>(flights: Flights, id: string, source: string, run: Effect.Effect<Settled, E, R>): Effect.fn.Return<Settled, E | UpstreamError, R> {
  const me = {};
  const deadline = yield* currentDeadline();
  return yield* Effect.acquireUseRelease(
    join(flights, id, me, deadline, run),
    (flight) => wait<E>(flight, source, deadline),
    (flight) => leave(flights, id, flight, me),
  );
});

const recordNotes = Effect.fn("core.recordNotes")(function* (added: readonly StaleNote[]): Effect.fn.Return<void> {
  if (added.length === 0) return;
  const notes = yield* Effect.serviceOption(StaleNotes);
  if (Option.isSome(notes)) yield* Ref.update(notes.value, (all) => [...all, ...added]);
});

/** The stored value in place of a failed fetch, when the failure allows it and the row is within its limit. */
const fallback = Effect.fn("core.fallback")(function* <A, E>(route: CacheRoute<A>, row: Row | undefined, cause: Cause.Cause<E>): Effect.fn.Return<A, E> {
  const reason = cause.reasons.find(Cause.isFailReason);
  const now = yield* Clock.currentTimeMillis;
  if (!reason || !row || !isFallbackEligible(reason.error) || row.staleUntil <= now) return yield* Effect.failCause(cause);
  const stored = decodeRow(row, route.valid);
  if (!stored) return yield* Effect.failCause(cause);
  const fetchedAt = stored.row.fetchedAt;
  yield* recordNotes([{ source: route.source, fetchedAt, reason: staleReason(reason.error, now) }]);
  yield* Effect.logInfo("serving stale cache entry").pipe(Effect.annotateLogs({ source: route.source, ageSeconds: Math.round((now - fetchedAt) / 1000) }));
  return stored.value;
});

type MissReason = "absent" | "expired" | "unreadable" | "bypass";

/** Why a call goes upstream; `unreadable` is a fresh row that failed to decode or `valid`. */
function missReason(bypass: boolean | undefined, row: Row | undefined, now: number): MissReason {
  if (bypass) return "bypass";
  if (!row) return "absent";
  return row.freshUntil > now ? "unreadable" : "expired";
}

const cached = Effect.fn("core.cached")(function* <A, E, R>(
  store: Context.Service.Shape<typeof CacheStore>,
  flights: Flights,
  route: CacheRoute<A>,
  fetch: Effect.Effect<A, E, R>,
): Effect.fn.Return<A, E | UpstreamError, R> {
  const row = yield* store.get(route.source, route.key);
  const now = yield* Clock.currentTimeMillis;
  // decode only what is used: a fresh hit, or the fallback after a failed fetch
  if (row && !route.fresh && row.freshUntil > now) {
    const hit = decodeRow(row, route.valid);
    if (hit) return hit.value;
  }
  yield* Effect.logDebug("cache miss").pipe(Effect.annotateLogs({ source: route.source, reason: missReason(route.fresh, row, now) }));
  const exit = yield* Effect.exit(shared(flights, `${route.source}\u0000${route.key}`, route.source, fetchAndStore(store, route, fetch)));
  if (Exit.isSuccess(exit)) return copyOf<A>(exit.value);
  return yield* fallback(route, row, exit.cause);
});

const peek = Effect.fn("core.cache.peek")(function* <A>(store: Context.Service.Shape<typeof CacheStore>, route: CacheRoute<A>): Effect.fn.Return<A | undefined> {
  const row = yield* store.peek(route.source, route.key);
  const now = yield* Clock.currentTimeMillis;
  if (!row || route.fresh || row.freshUntil <= now) return undefined;
  return decodeRow(row, route.valid)?.value;
});

export const cacheLayer: Layer.Layer<Cache, never, CacheStore> = Layer.effect(
  Cache,
  Effect.gen(function* () {
    const store = yield* CacheStore;
    const flights: Flights = new Map();
    return Cache.of({ cached: (route, fetch) => cached(store, flights, route, fetch), peek: (route) => peek(store, route) });
  }),
);
