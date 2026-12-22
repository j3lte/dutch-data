/**
 * Staleness: how long a stored value may stand in for a failed fetch, and the note a tool result carries when it
 * did. The classes follow the route TTL: live data (≤ 10 min) may be an hour old, searches and listings (≤ 1 h) a
 * day, everything slower 30 days.
 */
import { Cause, Context, Effect, Option, Ref } from "effect";
import { clientMessage } from "../errors.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Fallback limit for a route without its own `staleSeconds`. */
export function staleLimitSeconds(ttlSeconds: number): number {
  if (ttlSeconds <= 600) return 3_600;
  if (ttlSeconds <= 3_600) return 86_400;
  return 2_592_000;
}

/** A stored value that answered in place of a failed fetch. `fetchedAt` is epoch ms. */
export interface StaleNote {
  source: string;
  fetchedAt: number;
  reason: string;
}

/** The stale notes of one tool call. Optional: `Cache` records a note only when the caller provides it. */
export class StaleNotes extends Context.Service<StaleNotes, Ref.Ref<StaleNote[]>>()("dutch-data/StaleNotes") {}

/** Add `added` to the caller's notes, when it keeps any: a shared load hands its own notes to each waiter. */
export const recordNotes = Effect.fn("core.recordNotes")(function* (added: readonly StaleNote[]): Effect.fn.Return<void> {
  if (added.length === 0) return;
  const notes = yield* Effect.serviceOption(StaleNotes);
  if (Option.isSome(notes)) yield* Ref.update(notes.value, (all) => [...all, ...added]);
});

function age(ms: number): string {
  if (ms < HOUR) return `${Math.floor(ms / MINUTE)} min`;
  if (ms < 48 * HOUR) return `${Math.floor(ms / HOUR)} h`;
  return `${Math.floor(ms / DAY)} d`;
}

/** `stale: tk data from 2026-12-17T14:02Z (6 h old); HTTP 503: 503 Service Unavailable` */
export function staleLine(note: StaleNote, now: number): string {
  const at = `${new Date(note.fetchedAt).toISOString().slice(0, 16)}Z`;
  return `stale: ${note.source} data from ${at} (${age(Math.max(0, now - note.fetchedAt))} old); ${note.reason}`;
}

const UPSTREAM_PREFIX = /^\S+ upstream error(?: \((HTTP \d+)\))?: /;

/** The client message of `error` without its `<source> upstream error` prefix (the line names the source already). */
export function staleReason(error: unknown, now: number): string {
  const { message } = clientMessage(Cause.fail(error), now);
  return message.replace(UPSTREAM_PREFIX, (_m, status: string | undefined) => (status ? `${status}: ` : ""));
}
