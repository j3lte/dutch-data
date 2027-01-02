/**
 * A limit on the number of values in one answer, for sources whose tables can be asked whole. It knows no source:
 * the source counts its values (rows x measures, or rows), says where the number comes from and how to ask for less.
 */
import { Clock, Effect, Semaphore, type Scope } from "effect";
import { currentDeadline, MARGIN_MS } from "./deadline.ts";
import { inputError, UpstreamError, type ToolInputError } from "./errors.ts";
import { Memo } from "./memo.ts";

/** One answer reads at most this many values. Ordinary questions still fit: the largest reads 180 360. */
export const MAX_VALUES = 200_000;
/** One answer holds at most this many cells: every row also repeats a code and a name per dimension that varies. */
export const MAX_CELLS = 2 * MAX_VALUES;
/**
 * Values one call reads in all when it folds each request into a few rows before the next. One period of every gemeente
 * takes the source 8 to 10 s and a call has 180 s, so this stays well inside a call.
 */
export const MAX_READ = 3_000_000;
/** A read of at most this many values is a small one and never waits. */
export const NO_WAIT = 20_000;
/** Large reads at once per process. */
export const PLACES = 2;
/** The longest wait for a place. */
const WAIT_MS = 60_000;

/** Refuses a question that reads more than `max`. `of` says where the number comes from, `hint` how to ask for less. */
export function assertValues(values: number, of: string, hint: string, max = MAX_VALUES): void {
  if (values > max) throw inputError(`this question reads about ${values} values (${of}); one answer reads at most ${max}`, hint);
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

/** One thing a question multiplies: "measures", a dimension, months. */
export interface Factor {
  name: string;
  count: number;
  /** The most a suggestion may name, for a factor whose choices the caller has to send along. */
  max?: number;
  /** What an option that names `n` of this factor adds. */
  note?: (n: number) => string;
}

/**
 * What to ask instead of a refused question: for each factor the most that passes with the others unchanged, or, when
 * no single factor is enough, one combination with the first factors at 1. `passes` gets one count per factor, must
 * hold for any lower count when it holds for a count, and runs the checks that refuse. `note` adds to an option, after
 * what the factor itself adds.
 */
export function fitting(factors: readonly Factor[], passes: (counts: readonly number[]) => boolean, note: (counts: readonly number[]) => string = () => ""): string {
  const counts = factors.map((f) => f.count);
  const singles: string[] = [];
  // a handful of factors
  for (let i = 0; i < factors.length && singles.length < 3; i++) {
    const factor = factors[i] as Factor;
    const n = most(Math.min(factor.count - 1, factor.max ?? factor.count), (m) => passes(counts.with(i, m)));
    if (n) singles.push(option(factor, n, note(counts.with(i, n))));
  }
  if (singles.length) return `Ask for less, for example ${singles.join(", or ")}.`;
  return combination(factors, counts, passes, note);
}

/** Sets the factors to 1 one after another until the question passes, and then raises the last one as far as it goes. */
function combination(factors: readonly Factor[], counts: number[], passes: (counts: readonly number[]) => boolean, note: (counts: readonly number[]) => string): string {
  const ones: string[] = [];
  for (let i = 0; i < factors.length; i++) {
    const factor = factors[i] as Factor;
    const { name, count } = factor;
    if (count <= 1) continue;
    counts[i] = 1;
    if (passes(counts)) {
      const n = most(Math.min(count, factor.max ?? count), (m) => passes(counts.with(i, m)));
      const first = ones.length ? `${ones.join(" and ")} with ` : "";
      return `Ask for less, for example ${first}${option(factor, n, note(counts.with(i, n)))}.`;
    }
    ones.push(`1 of the ${count} ${name}`);
  }
  return "Ask for less.";
}

function option({ name, count, note }: Factor, n: number, added: string): string {
  return `at most ${n} of the ${count} ${name}${added}${note?.(n) ?? ""}`;
}

/** The largest n from 1 to `max` for which `ok` holds, 0 when none does; `ok` holds up to some n and not above it. */
function most(max: number, ok: (n: number) => boolean): number {
  let lo = 0;
  let hi = max;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (ok(mid)) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}
