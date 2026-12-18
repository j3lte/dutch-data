/**
 * The minimal SQLite surface both drivers (bun:sqlite, node:sqlite) implement.
 * Positional `?` params only (named-param prefixes differ between drivers). "No row" is always `undefined`.
 */

export type SqlValue = string | number | bigint | null | Uint8Array;

export interface SqliteStatement {
  get<T = unknown>(...params: SqlValue[]): T | undefined;
  all<T = unknown>(...params: SqlValue[]): T[];
  run(...params: SqlValue[]): { changes: number };
}

export interface SqliteDb {
  exec(sql: string): void;
  /** Implementations cache prepared statements by SQL text. */
  prepare(sql: string): SqliteStatement;
  close(): void;
}

export type OpenDb = (path: string) => SqliteDb;

/** SQLite's words for a file that is not (or no longer) a valid database, across both drivers. */
const DAMAGED = /NOTADB|CORRUPT|not a database|malformed/i;

export function isDamagedDbError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const e = err as Error & { code?: unknown; errcode?: unknown };
  // node:sqlite: errcode 26 = SQLITE_NOTADB, 11 = SQLITE_CORRUPT
  if (e.errcode === 26 || e.errcode === 11) return true;
  return DAMAGED.test(`${String(e.code ?? "")} ${e.message}`);
}

/** SQLITE_BUSY (5, also as an extended code's low byte, e.g. 517 BUSY_SNAPSHOT): another connection holds the lock. */
export function isBusyDbError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const e = err as Error & { code?: unknown; errno?: unknown; errcode?: unknown };
  // bun:sqlite: code "SQLITE_BUSY", errno 5; node:sqlite: errcode 5
  for (const n of [e.errno, e.errcode]) if (typeof n === "number" && (n & 0xff) === 5) return true;
  return e.code === "SQLITE_BUSY" || /database is locked/i.test(e.message);
}
