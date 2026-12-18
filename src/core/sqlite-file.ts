/**
 * File handling shared by the SQLite files dutch-data owns in CACHE_DIR (the per-source cache store, the wetten index):
 * ownership from the header stamp, removing a file with its -wal/-shm, telling whether a path still names the file
 * that was judged, and retrying SQLITE_BUSY on Effect.sleep instead of SQLite's thread-blocking busy wait.
 */
import { closeSync, fstatSync, openSync, readSync, rmSync, statSync } from "node:fs";
import { Effect } from "effect";
import type { SqliteDb } from "../db/index.ts";

/** SQLite's own (synchronous, event-loop blocking) busy wait per statement. */
export const BUSY_TIMEOUT_MS = 20;
/** How long a call keeps retrying SQLITE_BUSY (asynchronously) before it gives up and takes its fallback. */
export const BUSY_BUDGET_MS = 5_000;

/** Backoff between busy retries: 25 ms doubling, at most 500 ms. */
function busyDelay(attempt: number): number {
  return Math.min(500, 25 * 2 ** attempt);
}

const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "latin1");
const HEADER_BYTES = 100;
/** Byte offset of the application id (big-endian) in the SQLite file header. */
const APP_ID_OFFSET = 68;

/** new: missing or empty; stamped: carries the expected stamp; unstamped: SQLite without a stamp; foreign: other. */
export type Ownership = "new" | "stamped" | "unstamped" | "foreign";

/** Which file a path named at one moment (device + inode). */
export interface FileIdentity {
  dev: number;
  ino: number;
}

export function identityOf(file: string): FileIdentity | undefined {
  try {
    const st = statSync(file);
    return { dev: st.dev, ino: st.ino };
  } catch {
    return undefined;
  }
}

/**
 * Whether `file` still is the file judged stale or damaged. Another process may have reset it meanwhile (deleted and
 * rebuilt it): removing the path then would delete the winner's new file while the winner keeps writing to an
 * unlinked inode. A file that is gone (or was missing when judged) is the same: removing it costs nothing.
 */
export function sameFile(file: string, judged: FileIdentity | undefined): boolean {
  const now = identityOf(file);
  return !now || !judged || (now.dev === judged.dev && now.ino === judged.ino);
}

export function removeFiles(file: string): boolean {
  try {
    rmSync(file, { force: true });
  } catch {
    return false;
  }
  for (const suffix of ["-wal", "-shm"]) {
    try {
      rmSync(file + suffix, { force: true });
    } catch {
      // best effort: without the main file they are inert
    }
  }
  return true;
}

export function sizeOf(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

function readHeader(fd: number, file: string, appId: number): Ownership {
  // a WAL-only database (main file still empty) can't be judged from the header
  if (fstatSync(fd).size === 0) return sizeOf(`${file}-wal`) > 0 ? "unstamped" : "new";
  const header = Buffer.alloc(HEADER_BYTES);
  if (readSync(fd, header, 0, HEADER_BYTES, 0) < HEADER_BYTES || !header.subarray(0, SQLITE_MAGIC.length).equals(SQLITE_MAGIC))
    return "foreign";
  const id = header.readInt32BE(APP_ID_OFFSET);
  if (id === appId) return "stamped";
  return id === 0 ? "unstamped" : "foreign";
}

/** Ownership from the 100-byte SQLite header alone (stamp `appId`): never opens the file with SQLite, never writes. */
export function headerOwnership(file: string, appId: number): Ownership {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? "new" : "foreign";
  }
  try {
    return readHeader(fd, file, appId);
  } catch {
    return "foreign";
  } finally {
    closeSync(fd);
  }
}

export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function closeQuietly(db: SqliteDb | null | undefined): void {
  try {
    db?.close();
  } catch {
    // closing a broken handle
  }
}

export function inTransaction<A>(db: SqliteDb, f: () => A): A {
  db.exec("BEGIN IMMEDIATE");
  try {
    const a = f();
    db.exec("COMMIT");
    return a;
  } catch (e) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // the transaction is already gone
    }
    throw e;
  }
}

/** One try on an open file: not done when SQLite answered SQLITE_BUSY. */
export type Tried<A> = { done: true; value: A } | { done: false };

/**
 * Run `attempt` until it is done; `fallback` once the file stayed busy for BUSY_BUDGET_MS (retried on Effect.sleep:
 * never a long synchronous busy wait, and interruptible). `onGiveUp` gets the time waited, for the log.
 */
export const retryWhileBusy = Effect.fn("core.retryWhileBusy")(function* <A>(
  attempt: Effect.Effect<Tried<A>>,
  fallback: A,
  onGiveUp: (waitedMs: number) => Effect.Effect<void>,
): Effect.fn.Return<A> {
  let waited = 0;
  for (let i = 0; ; i++) {
    const r = yield* attempt;
    if (r.done) return r.value;
    const wait = busyDelay(i);
    if (waited + wait > BUSY_BUDGET_MS) {
      yield* onGiveUp(waited);
      return fallback;
    }
    waited += wait;
    yield* Effect.sleep(wait);
  }
});
