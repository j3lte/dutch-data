/**
 * A limit on the number of values in one answer, for sources whose tables can be asked whole. It knows no source:
 * the source counts its values (rows x measures, or rows), says where the number comes from and how to ask for less.
 */
import { Clock, Effect, Semaphore, type Scope } from "effect";
import { currentDeadline, MARGIN_MS } from "./deadline.ts";
import { inputError, UpstreamError, type ToolInputError } from "./errors.ts";
import { Memo } from "./memo.ts";

/** One answer reads at most this many values; ordinary questions stay well below it. */
export const MAX_VALUES = 200_000;
/** One answer holds at most this many cells: every row also repeats a code and a name per dimension that varies. */
export const MAX_CELLS = 2 * MAX_VALUES;
/** A read of at most this many values is a small one and never waits. */
export const NO_WAIT = 20_000;
/** Large reads at once per process. */
export const PLACES = 2;
/** The longest wait for a place. */
const WAIT_MS = 60_000;

/** Refuses a question that reads more than MAX_VALUES. `of` says where the number comes from, `hint` how to ask for less. */
export function assertValues(values: number, of: string, hint: string): void {
  if (values > MAX_VALUES) throw inputError(`this question reads about ${values} values (${of}); one answer reads at most ${MAX_VALUES}`, hint);
}

/** Refuses an answer of more than MAX_CELLS cells. */
export function assertCells(rows: number, columns: number, hint: string): void {
  const cells = rows * columns;
  if (cells > MAX_CELLS) throw inputError(`this answer would hold about ${cells} cells (${rows} rows of ${columns} columns); one answer holds at most ${MAX_CELLS}`, hint);
}

/**
 * The rows of `rows`, or `refusal` when more than `maxRows` came: an estimate from code lists can be too low. Wrap it
 * inside a stored or shared fetch, so that a part is never stored or served as the whole.
 */
export const atMost = Effect.fn("core.atMost")(function* <T, E, R>(rows: Effect.Effect<T[], E, R>, maxRows: number, refusal: () => ToolInputError): Effect.fn.Return<T[], E | ToolInputError, R> {
  const got = yield* rows;
  return got.length > maxRows ? yield* refusal() : got;
});

/** Takes one place, given back when the current scope closes; waits at most WAIT_MS and not past the deadline. */
const takeTurn = Effect.fn("core.takeTurn")(function* (source: string): Effect.fn.Return<void, UpstreamError, Memo | Scope.Scope> {
  const memo = yield* Memo;
  const places = yield* memo.get("core:value-places", Number.POSITIVE_INFINITY, Semaphore.make(PLACES));
  const deadline = yield* currentDeadline();
  const left = deadline === undefined ? Infinity : deadline - MARGIN_MS - (yield* Clock.currentTimeMillis);
  const wait = Math.max(0, Math.min(WAIT_MS, left));
  const message = `busy with other large questions (waited ${Math.ceil(wait / 1000)} s); try again in a minute, or ask for less`;
  yield* places.takeScoped(1).pipe(
    Effect.timeoutOrElse({ duration: wait, orElse: () => Effect.fail(new UpstreamError({ source, status: 0, message, reason: "overloaded" })) }),
  );
});

/**
 * Runs `read`, which reads about `values` values and folds them into its result. A large read first waits for one of
 * the PLACES, in order of arrival; a small one runs at once. Never use it inside another read: the inner one could
 * wait for the place its outer one holds.
 */
export const inTurn = Effect.fn("core.inTurn")(function* <A, E, R>(values: number, read: Effect.Effect<A, E, R>, source: string): Effect.fn.Return<A, E | UpstreamError, R | Memo> {
  if (values <= NO_WAIT) return yield* read;
  return yield* Effect.scoped(Effect.andThen(takeTurn(source), read));
});
