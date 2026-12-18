/**
 * SqliteFiles service: opens SQLite files through the runtime adapter picked by src/db/index.ts (bun:sqlite or
 * node:sqlite, dynamic import). Closing a handle is the caller's job.
 */
import { Context, Data, Effect, Layer } from "effect";
import { isBusyDbError, isDamagedDbError, openDb, type SqliteDb } from "../db/index.ts";

/** `busy`: another connection held the lock during the open probe (SQLITE_BUSY): try again later, the file is fine. */
export class DbOpenError extends Data.TaggedError("DbOpenError")<{ file: string; damaged: boolean; busy: boolean; message: string }> {}

export class SqliteFiles extends Context.Service<SqliteFiles, { open(file: string): Effect.Effect<SqliteDb, DbOpenError> }>()(
  "dutch-data/SqliteFiles",
) {}

function toOpenError(file: string, e: unknown): DbOpenError {
  return new DbOpenError({
    file,
    damaged: isDamagedDbError(e),
    busy: isBusyDbError(e),
    message: e instanceof Error ? e.message : String(e),
  });
}

/** Both drivers open lazily: a non-database file only fails on the first read, so probe once and close on failure. */
async function openProbed(file: string): Promise<SqliteDb> {
  const db = await openDb(file);
  try {
    db.prepare("PRAGMA schema_version").get();
  } catch (e) {
    try {
      db.close();
    } catch {
      // the original error is the one worth reporting
    }
    throw e;
  }
  return db;
}

function open(file: string): Effect.Effect<SqliteDb, DbOpenError> {
  // Uninterruptible: opening is a short synchronous call behind a promise; an interrupt landing between the open and
  // the handover would leak the handle, as nobody holds it yet.
  return Effect.uninterruptible(Effect.tryPromise({ try: () => openProbed(file), catch: (e) => toOpenError(file, e) }));
}

export const sqliteFilesLayer: Layer.Layer<SqliteFiles> = Layer.succeed(SqliteFiles, { open });
