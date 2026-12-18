/**
 * Versioned per-source cache store: one SQLite file per source, <CACHE_DIR>/<source>.db (WAL: several processes, e.g.
 * parallel Claude Code sessions, share each file). SQLite's busy wait blocks the thread, and with it the event loop,
 * so `busy_timeout` stays short (BUSY_TIMEOUT_MS); a call that still meets SQLITE_BUSY is retried on Effect.sleep
 * with backoff (interruptible), for at most BUSY_BUDGET_MS, then gives up like any other cache trouble. Rows live in table `entries`, each with when it
 * was fetched, until when it is fresh and until when it may serve as a fallback (`stale_until`). Times are epoch ms.
 *
 * - Cache trouble never fails a tool: `get` returns undefined, `put` does nothing, and the reason is logged. A damaged
 *   file of ours is deleted and rebuilt; a file we can't open is retried after RETRY_OPEN_MS.
 * - A write prunes once an hour, or sooner once this store has written 10 % of `maxMb` since its last prune: rows
 *   past `stale_until` go, 0.2.x `cache` rows past `expires_at` go, then the oldest rows across both tables until
 *   their bytes fit `maxMb`. A single body larger than `maxMb` is not stored.
 *
 * Ownership (unchanged from 0.2): every file this cache creates is stamped `PRAGMA application_id = 0x64646361`
 * ("ddca"). A non-empty <source>.db without the stamp is never migrated, reset or deleted, except a 0.1 file whose
 * tables are exactly our old `cache` (+ `meta`) schema: that one is adopted.
 *
 * Versioning: `PRAGMA user_version` holds CACHE_SCHEMA_VERSION. A file of ours with tables at another version (0.1/0.2
 * files have 0) is deleted with its -wal/-shm and recreated empty. Bump CACHE_SCHEMA_VERSION whenever the table layout
 * or the stored value format changes.
 *
 * Coexistence with 0.2.x on one CACHE_DIR: a 0.2.x process opening a version-2 file only adds its own `cache` table
 * and never sees `entries`. This store never creates, alters or inserts into `cache`; it only deletes that table's
 * expired or oldest rows when pruning and counts its bytes.
 */
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { Clock, Context, Effect, Layer, Semaphore } from "effect";
import { isBusyDbError, isDamagedDbError, type SqliteDb } from "../../db/index.ts";
import { AppConfig } from "../config.ts";
import { type DbOpenError, SqliteFiles } from "../db.ts";
import { ToolInputError } from "../errors.ts";

export const CACHE_SCHEMA_VERSION = 2;
/** `PRAGMA application_id` of every cache file: "ddca" (dutch-data cache). Fits a signed 32-bit integer. */
export const CACHE_APPLICATION_ID = 0x64646361;

const HOUR = 3_600_000;
const MB = 1024 * 1024;
const SOURCE_ID = /^[a-z0-9-]+$/;
const DEFAULT_MAX_MB = 50;
/** After an open failure that is not damage (locked, read-only dir, a file that isn't ours) retry after this long. */
const RETRY_OPEN_MS = 60_000;
/** Prune once this share of maxMb has been written since the last prune (besides hourly). */
const PRUNE_AFTER_WRITTEN = 0.1;
/** Open attempts: one reset (version) and one rebuild (damage) may each need a fresh start. */
const OPEN_ATTEMPTS = 3;
/** SQLite's own (synchronous, event-loop blocking) busy wait per statement. */
const BUSY_TIMEOUT_MS = 20;
/** How long a call keeps retrying SQLITE_BUSY (asynchronously) before it gives up: get → undefined, put → no-op. */
const BUSY_BUDGET_MS = 5_000;
/** Backoff between busy retries: 25 ms doubling, at most 500 ms. */
function busyDelay(attempt: number): number {
  return Math.min(500, 25 * 2 ** attempt);
}
/** Our prune stamp in `meta`; 0.2.x uses 'pruned', so neither skips the other's prune. */
const PRUNED_KEY = "entries_pruned";

const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "latin1");
const HEADER_BYTES = 100;
/** Byte offset of the application id (big-endian) in the SQLite file header. */
const APP_ID_OFFSET = 68;
/** `name:type:notnull:pk` per column of the 0.1/0.2 schema, as PRAGMA table_info reports it. */
const V01_COLUMNS: Readonly<Record<string, string>> = {
  cache: "key:TEXT:0:1,body:TEXT:1:0,fetched_at:INTEGER:1:0,expires_at:INTEGER:1:0,bytes:INTEGER:1:0",
  meta: "key:TEXT:0:1,value:INTEGER:1:0",
};

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS entries (key TEXT PRIMARY KEY, body TEXT NOT NULL, fetched_at INTEGER NOT NULL,
    fresh_until INTEGER NOT NULL, stale_until INTEGER NOT NULL, bytes INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS entries_stale ON entries(stale_until);
  CREATE INDEX IF NOT EXISTS entries_fetched ON entries(fetched_at);
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
`;

const ROW_SELECT =
  "SELECT key, body, fetched_at AS fetchedAt, fresh_until AS freshUntil, stale_until AS staleUntil FROM entries WHERE key = ? AND stale_until > ?";
const ROW_UPSERT =
  "INSERT OR REPLACE INTO entries (key, body, fetched_at, fresh_until, stale_until, bytes) VALUES (?, ?, ?, ?, ?, ?)";
/** Rows (t = 'e' entries, 'c' cache) beyond the budget, newest kept first. */
function rowsOverBudget(from: string): string {
  return `SELECT t, key FROM (SELECT t, key, SUM(bytes) OVER (ORDER BY fetched_at DESC, t DESC, key DESC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS total FROM (${from})) WHERE total > ?`;
}

const ENTRIES_SIZED = "SELECT 'e' AS t, key, bytes, fetched_at FROM entries";
const BOTH_SIZED = `${ENTRIES_SIZED} UNION ALL SELECT 'c' AS t, key, bytes, fetched_at FROM cache`;

export interface Row {
  key: string;
  body: string;
  fetchedAt: number;
  freshUntil: number;
  staleUntil: number;
}

export interface StoreLimits {
  /** Upper bound for the stored bodies (both tables), in MB. */
  maxMb: number;
}

export interface CacheStats {
  source: string;
  file: string;
  /** Rows in `entries`. */
  entries: number;
  /** Rows past their fallback limit (`stale_until`). */
  expired: number;
  /** Rows past `fresh_until` that may still serve as fallback. */
  staleUsable: number;
  /** File size including -wal and -shm. */
  bytes: number;
  /** Stored body bytes, `entries` plus a 0.2.x `cache` table: what counts against maxMb. */
  bodyBytes: number;
  oldest?: string;
  maxMb: number;
}

export class CacheStore extends Context.Service<
  CacheStore,
  {
    /** The row for `key` while it is within its fallback limit. Never fails: trouble → undefined, logged. */
    get(source: string, key: string): Effect.Effect<Row | undefined>;
    put(source: string, row: Row): Effect.Effect<void>;
    invalidate(source: string, key: string): Effect.Effect<void>;
    setLimits(source: string, l: StoreLimits): Effect.Effect<void>;
    /** One source, or every source with a file that this store knows (limits set or opened). */
    stats(source?: string): Effect.Effect<CacheStats[]>;
    /** Close and delete <source>.db, -wal, -shm (only files of ours); the ids whose files were deleted. */
    clear(source?: string): Effect.Effect<string[]>;
    /** Ad-hoc SQL on one source's file. Internal and CLI only: never an MCP tool. */
    query(source: string, sql: string): Effect.Effect<unknown[], ToolInputError>;
  }
>()("dutch-data/CacheStore") {}

/** new: missing or empty; stamped: ours; unstamped: SQLite without a stamp (maybe 0.1); foreign: other. */
type Ownership = "new" | "stamped" | "unstamped" | "foreign";

interface Handle {
  readonly source: string;
  readonly file: string;
  /** undefined: not opened; null: unusable until `retryAt` */
  db: SqliteDb | null | undefined;
  retryAt: number;
  /** Why the cache is unusable (for `query`). */
  unavailable: string | undefined;
  /** Body bytes this store wrote since its last prune. */
  written: number;
  /** The file the open handle was opened on: a damaged file is only removed while the path still names it. */
  identity: FileIdentity | undefined;
}

interface State {
  readonly cacheDir: string;
  readonly files: Context.Service.Shape<typeof SqliteFiles>;
  readonly handles: Map<string, Handle>;
  readonly limits: Map<string, StoreLimits>;
  /** Serialises opening, resetting and clearing; SQL itself is synchronous and needs no lock. */
  readonly lock: Semaphore.Semaphore;
}

/**
 * One open attempt's outcome. `again`: the file was reset or rebuilt, open it once more. `busy`: another process holds
 * the lock; the caller retries later (outside the open lock), the cache is not marked unusable.
 */
type Step = { kind: "ok"; db: SqliteDb } | { kind: "again" } | { kind: "busy" } | { kind: "refuse"; reason: string } | { kind: "fail"; reason: string };

/** `openHandle`'s answer while another process holds the file's lock. */
const BUSY = "busy";

// ---------------------------------------------------------------------------------------------------------------
// files

/** Which file a path named at one moment (device + inode). */
interface FileIdentity {
  dev: number;
  ino: number;
}

function identityOf(file: string): FileIdentity | undefined {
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
function sameFile(file: string, judged: FileIdentity | undefined): boolean {
  const now = identityOf(file);
  return !now || !judged || (now.dev === judged.dev && now.ino === judged.ino);
}

function removeFiles(file: string): boolean {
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

function sizeOf(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

function fileBytes(file: string): number {
  return sizeOf(file) + sizeOf(`${file}-wal`) + sizeOf(`${file}-shm`);
}

function readHeader(fd: number, file: string): Ownership {
  // a WAL-only database (main file still empty) can't be judged from the header
  if (fstatSync(fd).size === 0) return sizeOf(`${file}-wal`) > 0 ? "unstamped" : "new";
  const header = Buffer.alloc(HEADER_BYTES);
  if (readSync(fd, header, 0, HEADER_BYTES, 0) < HEADER_BYTES || !header.subarray(0, SQLITE_MAGIC.length).equals(SQLITE_MAGIC))
    return "foreign";
  const id = header.readInt32BE(APP_ID_OFFSET);
  if (id === CACHE_APPLICATION_ID) return "stamped";
  return id === 0 ? "unstamped" : "foreign";
}

/** Ownership from the 100-byte SQLite header alone: never opens the file with SQLite, never writes. */
function headerOwnership(file: string): Ownership {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? "new" : "foreign";
  }
  try {
    return readHeader(fd, file);
  } catch {
    return "foreign";
  } finally {
    closeSync(fd);
  }
}

function notOurs(file: string): string {
  return `${file} is not a dutch-data cache file (no application_id stamp, unknown schema); leaving it untouched. Move it away or point CACHE_DIR elsewhere`;
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function closeQuietly(db: SqliteDb | null | undefined): void {
  try {
    db?.close();
  } catch {
    // closing a broken handle
  }
}

// ---------------------------------------------------------------------------------------------------------------
// schema

function tableNames(db: SqliteDb): string[] {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'")
    .all<{ name: string }>()
    .map((t) => t.name);
}

function hasTable(db: SqliteDb, name: string): boolean {
  return db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

/** An unstamped file is ours when its tables are exactly the 0.1 schema, or when it has none. Read-only. */
function hasV01Schema(db: SqliteDb): boolean {
  const tables = tableNames(db);
  if (tables.length === 0) return true;
  // at most a few tables: a foreign file with many fails on the first unknown name
  for (const name of tables) {
    if (!Object.hasOwn(V01_COLUMNS, name)) return false;
    // name is "cache" or "meta" from here on: safe to put in the PRAGMA
    const cols = db
      .prepare(`PRAGMA table_info("${name}")`)
      .all<{ name: string; type: string; notnull: number; pk: number }>()
      .map((c) => `${c.name}:${c.type}:${Number(c.notnull)}:${Number(c.pk)}`)
      .join(",");
    if (cols !== V01_COLUMNS[name]) return false;
  }
  return tables.includes("cache");
}

function userVersion(db: SqliteDb): number {
  return db.prepare("PRAGMA user_version").get<{ user_version: number }>()?.user_version ?? 0;
}

function inTransaction<A>(db: SqliteDb, f: () => A): A {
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

function initialise(db: SqliteDb, stamp: boolean): void {
  db.exec("PRAGMA auto_vacuum = INCREMENTAL"); // only takes effect on a new file, before any table
  // the stamp goes in before WAL mode, so a new file's header carries it from the first write
  if (stamp) db.exec(`PRAGMA application_id = ${CACHE_APPLICATION_ID}`);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  inTransaction(db, () => {
    db.exec(`PRAGMA user_version = ${CACHE_SCHEMA_VERSION}`);
    db.exec(SCHEMA);
  });
}

type Setup = { kind: "ok" } | { kind: "notours" } | { kind: "reset"; from: number };

/**
 * Pragmas, ownership and version checks on an open handle; `owned.value` turns true once the file is proven ours
 * (only then may damage lead to a rebuild). Throws on SQLite errors.
 */
function setup(db: SqliteDb, ownership: Ownership, owned: { value: boolean }): Setup {
  // busy_timeout first: journal_mode needs a lock when another process holds the file (short: see BUSY_TIMEOUT_MS)
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  if (ownership === "unstamped" && !hasV01Schema(db)) return { kind: "notours" };
  owned.value = true;
  const version = userVersion(db);
  // a file without tables has nothing to lose (and may be another process's file mid-initialisation): set it up in place
  if (version !== CACHE_SCHEMA_VERSION && tableNames(db).length > 0) return { kind: "reset", from: version };
  initialise(db, ownership !== "stamped");
  return { kind: "ok" };
}

// ---------------------------------------------------------------------------------------------------------------
// opening

function logWarn(message: string, fields: Record<string, unknown>): Effect.Effect<void> {
  return Effect.logWarning(message).pipe(Effect.annotateLogs(fields));
}

/** The path was replaced since it was judged: open the new file instead (its version is checked again on open). */
const replaced = Effect.fn("core.replaced")(function* (h: Handle): Effect.fn.Return<Step> {
  yield* Effect.logDebug("cache file replaced by another process, reopening").pipe(Effect.annotateLogs({ source: h.source }));
  return { kind: "again" };
});

const rebuild = Effect.fn("core.rebuild")(function* (h: Handle, damaged: string, judged: FileIdentity | undefined): Effect.fn.Return<Step> {
  if (!sameFile(h.file, judged)) return yield* replaced(h);
  yield* logWarn("cache file damaged, rebuilding", { source: h.source, error: damaged });
  return removeFiles(h.file) ? { kind: "again" } : { kind: "fail", reason: `could not delete damaged ${h.file}` };
});

const reset = Effect.fn("core.reset")(function* (h: Handle, from: number, judged: FileIdentity | undefined): Effect.fn.Return<Step> {
  if (!sameFile(h.file, judged)) return yield* replaced(h);
  if (!removeFiles(h.file)) return { kind: "fail", reason: `could not delete ${h.file} (cache version ${from})` };
  yield* Effect.logInfo("cache reset").pipe(Effect.annotateLogs({ source: h.source, from, to: CACHE_SCHEMA_VERSION }));
  return { kind: "again" };
});

function onOpenError(h: Handle, owned: boolean, e: DbOpenError, judged: FileIdentity | undefined): Effect.Effect<Step> {
  // the open probe runs before setup() sets busy_timeout: a process initialising the file holds the lock
  if (e.busy) return Effect.succeed({ kind: "busy" });
  if (!e.damaged) return Effect.succeed({ kind: "fail", reason: e.message });
  return owned ? rebuild(h, e.message, judged) : Effect.succeed({ kind: "refuse", reason: notOurs(h.file) });
}

function afterSetup(h: Handle, db: SqliteDb, ownership: Ownership, judged: FileIdentity | undefined): Effect.Effect<Step> {
  const owned = { value: ownership !== "unstamped" };
  let s: Setup;
  try {
    s = setup(db, ownership, owned);
  } catch (e) {
    closeQuietly(db);
    if (isBusyDbError(e)) return Effect.succeed({ kind: "busy" });
    // a handle on a file another process just replaced can fail with I/O errors: open the new file
    if (!sameFile(h.file, judged)) return replaced(h);
    if (!isDamagedDbError(e)) return Effect.succeed({ kind: "fail", reason: errorText(e) });
    return owned.value ? rebuild(h, errorText(e), judged) : Effect.succeed({ kind: "refuse", reason: notOurs(h.file) });
  }
  if (s.kind === "ok") return Effect.succeed({ kind: "ok", db });
  closeQuietly(db);
  return s.kind === "notours" ? Effect.succeed({ kind: "refuse", reason: notOurs(h.file) }) : reset(h, s.from, judged);
}

const attemptOpen = Effect.fn("core.attemptOpen")(function* (st: State, h: Handle): Effect.fn.Return<Step> {
  try {
    mkdirSync(st.cacheDir, { recursive: true });
  } catch (e) {
    return { kind: "fail", reason: errorText(e) };
  }
  const ownership = headerOwnership(h.file);
  if (ownership === "foreign") return { kind: "refuse", reason: notOurs(h.file) };
  // the file this attempt judges; taken before opening, so a swap after it makes the attempt reopen, never remove
  const judged = identityOf(h.file);
  const opened = yield* Effect.result(st.files.open(h.file));
  if (opened._tag === "Failure") return yield* onOpenError(h, ownership !== "unstamped", opened.failure, judged);
  const step = yield* afterSetup(h, opened.success, ownership, judged);
  if (step.kind === "ok") h.identity = judged ?? identityOf(h.file);
  return step;
});

const openSteps = Effect.fn("core.openSteps")(function* (st: State, h: Handle): Effect.fn.Return<Exclude<Step, { kind: "again" }>> {
  for (let i = 0; i < OPEN_ATTEMPTS; i++) {
    const step = yield* attemptOpen(st, h);
    if (step.kind !== "again") return step;
  }
  return { kind: "fail", reason: "cache file keeps changing under us" } as const;
});

/** The open handle, null while the cache for this source is unusable, or BUSY (retry later). */
function openHandle(st: State, h: Handle): Effect.Effect<SqliteDb | null | typeof BUSY> {
  // fast path without the lock: an open handle is only replaced under it
  return h.db ? Effect.succeed(h.db) : openLocked(st, h);
}

const openLocked = Effect.fn("core.openLocked")(
  function* (st: State, h: Handle): Effect.fn.Return<SqliteDb | null | typeof BUSY> {
    if (h.db) return h.db;
    const now = yield* Clock.currentTimeMillis;
    if (h.db === null && now < h.retryAt) return null;
    const step = yield* openSteps(st, h);
    if (step.kind === "busy") return BUSY;
    if (step.kind === "ok") {
      h.db = step.db;
      h.unavailable = undefined;
      return step.db;
    }
    yield* logWarn("cache unavailable, running uncached", { source: h.source, error: step.reason });
    h.db = null;
    h.unavailable = step.reason;
    h.retryAt = now + RETRY_OPEN_MS;
    return null;
  },
  (effect, st) => effect.pipe(Semaphore.withPermit(st.lock), Effect.uninterruptible),
);

function closeHandle(h: Handle): void {
  closeQuietly(h.db);
  h.db = undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// rows

function maxMbOf(st: State, source: string): number {
  return st.limits.get(source)?.maxMb ?? DEFAULT_MAX_MB;
}

function prune(db: SqliteDb, h: Handle, budget: number, now: number): void {
  inTransaction(db, () => {
    db.prepare("DELETE FROM entries WHERE stale_until <= ?").run(now);
    const both = hasTable(db, "cache");
    if (both) db.prepare("DELETE FROM cache WHERE expires_at <= ?").run(now);
    const doomed = db.prepare(rowsOverBudget(both ? BOTH_SIZED : ENTRIES_SIZED)).all<{ t: string; key: string }>(budget);
    const delEntry = db.prepare("DELETE FROM entries WHERE key = ?");
    const delCache = both ? db.prepare("DELETE FROM cache WHERE key = ?") : undefined;
    for (const d of doomed) (d.t === "e" ? delEntry : delCache)?.run(d.key);
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(PRUNED_KEY, now);
  });
  db.exec("PRAGMA incremental_vacuum");
  h.written = 0;
}

/** False when the body is larger than the whole budget (it would evict everything, then itself). */
function putRow(db: SqliteDb, h: Handle, row: Row, maxMb: number, now: number): boolean {
  const bytes = Buffer.byteLength(row.body);
  const budget = maxMb * MB;
  if (bytes > budget) {
    // drop the older value so it isn't served instead
    db.prepare("DELETE FROM entries WHERE key = ?").run(row.key);
    return false;
  }
  db.prepare(ROW_UPSERT).run(row.key, row.body, row.fetchedAt, row.freshUntil, row.staleUntil, bytes);
  // counted only once this put is through: a put retried after SQLITE_BUSY (upsert done, prune check not) would
  // otherwise count its bytes twice
  const written = h.written + bytes;
  const last = db.prepare("SELECT value FROM meta WHERE key = ?").get<{ value: number }>(PRUNED_KEY)?.value ?? 0;
  if (now - last > HOUR || written > budget * PRUNE_AFTER_WRITTEN) prune(db, h, budget, now);
  else h.written = written;
  return true;
}

interface RawStats {
  n: number;
  expired: number;
  staleUsable: number;
  b: number;
  oldest: number | null;
}

function readStats(db: SqliteDb, now: number): RawStats {
  const r = db
    .prepare(
      "SELECT COUNT(*) AS n, COALESCE(SUM(stale_until <= ?), 0) AS expired, COALESCE(SUM(fresh_until <= ? AND stale_until > ?), 0) AS staleUsable, COALESCE(SUM(bytes), 0) AS b, MIN(fetched_at) AS oldest FROM entries",
    )
    .get<RawStats>(now, now, now) ?? { n: 0, expired: 0, staleUsable: 0, b: 0, oldest: null };
  if (!hasTable(db, "cache")) return r;
  const c = db.prepare("SELECT COALESCE(SUM(bytes), 0) AS b, MIN(fetched_at) AS oldest FROM cache").get<{ b: number; oldest: number | null }>();
  const oldest = [r.oldest, c?.oldest ?? null].filter((x): x is number => x !== null);
  return { ...r, b: r.b + (c?.b ?? 0), oldest: oldest.length > 0 ? Math.min(...oldest) : null };
}

function toStats(st: State, h: Handle, r: RawStats | undefined): CacheStats {
  return {
    source: h.source,
    file: h.file,
    entries: r?.n ?? 0,
    expired: r?.expired ?? 0,
    staleUsable: r?.staleUsable ?? 0,
    bytes: fileBytes(h.file),
    bodyBytes: r?.b ?? 0,
    ...(r?.oldest ? { oldest: new Date(r.oldest).toISOString() } : {}),
    maxMb: maxMbOf(st, h.source),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// service

function invalidSource(source: string): Error {
  return new Error(`invalid cache source id "${source}" (expected [a-z0-9-]+)`);
}

function handleFor(st: State, source: string): Effect.Effect<Handle> {
  if (!SOURCE_ID.test(source)) return Effect.die(invalidSource(source));
  let h = st.handles.get(source);
  if (!h) {
    h = { source, file: join(st.cacheDir, `${source}.db`), db: undefined, retryAt: 0, unavailable: undefined, written: 0, identity: undefined };
    st.handles.set(source, h);
  }
  return Effect.succeed(h);
}

/** A damaged file of ours goes (it is rebuilt on the next open); any other error is logged and costs this call only. */
const onDbError = Effect.fn("core.onDbError")(function* (h: Handle, e: unknown): Effect.fn.Return<void> {
  if (!isDamagedDbError(e)) return yield* Effect.logDebug("cache error").pipe(Effect.annotateLogs({ source: h.source, error: errorText(e) }));
  const judged = h.identity;
  closeHandle(h);
  // another process may have rebuilt it already: then only reopen (next call)
  if (!sameFile(h.file, judged)) return yield* Effect.logDebug("cache file replaced by another process, reopening").pipe(Effect.annotateLogs({ source: h.source }));
  yield* logWarn("cache file damaged, resetting", { source: h.source });
  removeFiles(h.file);
});

type Tried<A> = { done: true; value: A } | { done: false };

/** One try of `f` on the source's open file; not done when SQLite answered SQLITE_BUSY. */
const tryDb = Effect.fn("core.tryDb")(function* <A>(st: State, h: Handle, fallback: A, f: (db: SqliteDb, h: Handle, now: number) => A): Effect.fn.Return<Tried<A>> {
  const db = yield* openHandle(st, h);
  if (db === BUSY) return { done: false };
  if (!db) return { done: true, value: fallback };
  const now = yield* Clock.currentTimeMillis;
  try {
    return { done: true, value: f(db, h, now) };
  } catch (e) {
    if (isBusyDbError(e)) return { done: false };
    yield* onDbError(h, e);
    return { done: true, value: fallback };
  }
});

/**
 * Run `f` on the source's open file; `fallback` when the cache is unusable, `f` throws, or the file stays busy for
 * BUSY_BUDGET_MS (retried on Effect.sleep: never a long synchronous busy wait, and interruptible).
 */
const withDb = Effect.fn("core.withDb")(function* <A>(st: State, source: string, fallback: A, f: (db: SqliteDb, h: Handle, now: number) => A): Effect.fn.Return<A> {
  const h = yield* handleFor(st, source);
  let waited = 0;
  for (let attempt = 0; ; attempt++) {
    const r = yield* tryDb(st, h, fallback, f);
    if (r.done) return r.value;
    const wait = busyDelay(attempt);
    if (waited + wait > BUSY_BUDGET_MS) {
      yield* Effect.logDebug("cache busy, giving up").pipe(Effect.annotateLogs({ source, ms: waited }));
      return fallback;
    }
    waited += wait;
    yield* Effect.sleep(wait);
  }
});

function get(st: State, disabled: boolean, source: string, key: string): Effect.Effect<Row | undefined> {
  if (disabled) return Effect.succeed(undefined);
  return withDb<Row | undefined>(st, source, undefined, (db, _h, now) => db.prepare(ROW_SELECT).get<Row>(key, now));
}

const put = Effect.fn("core.store.put")(function* (st: State, disabled: boolean, source: string, row: Row): Effect.fn.Return<void> {
  if (disabled) return;
  const maxMb = maxMbOf(st, source);
  const stored = yield* withDb(st, source, true, (db, h, now) => putRow(db, h, row, maxMb, now));
  if (!stored) yield* Effect.logDebug("cache value larger than maxMb, not stored").pipe(Effect.annotateLogs({ source, maxMb }));
});

function invalidate(st: State, disabled: boolean, source: string, key: string): Effect.Effect<void> {
  if (disabled) return Effect.void;
  return Effect.asVoid(withDb(st, source, 0, (db) => db.prepare("DELETE FROM entries WHERE key = ?").run(key).changes));
}

function knownSources(st: State): string[] {
  return [...new Set([...st.limits.keys(), ...st.handles.keys()])].sort();
}

const statsOne = Effect.fn("core.statsOne")(function* (st: State, source: string): Effect.fn.Return<CacheStats> {
  const h = yield* handleFor(st, source);
  // looking doesn't create a file
  if (!existsSync(h.file) && !h.db) return toStats(st, h, undefined);
  const r = yield* withDb<RawStats | undefined>(st, source, undefined, (db, _h, now) => readStats(db, now));
  return toStats(st, h, r);
});

function stats(st: State, source?: string): Effect.Effect<CacheStats[]> {
  const ids = source === undefined ? knownSources(st).filter((id) => existsSync(join(st.cacheDir, `${id}.db`))) : [source];
  return Effect.forEach(ids, (id) => statsOne(st, id));
}

/** Whether clear() may delete `file`: missing/empty, stamped, or an unstamped file with the 0.1 schema. */
const deletable = Effect.fn("core.deletable")(function* (st: State, file: string): Effect.fn.Return<boolean> {
  const ownership = headerOwnership(file);
  if (ownership !== "unstamped") return ownership !== "foreign";
  const opened = yield* Effect.result(st.files.open(file));
  if (opened._tag === "Failure") return false;
  const db = opened.success;
  try {
    // `cache clear` only (CLI): a blocking wait for the lock is fine here
    db.exec("PRAGMA busy_timeout = 5000");
    return hasV01Schema(db);
  } catch {
    return false;
  } finally {
    closeQuietly(db);
  }
});

const clearOne = Effect.fn("core.clearOne")(function* (st: State, source: string): Effect.fn.Return<boolean> {
  if (!SOURCE_ID.test(source)) return yield* Effect.die(invalidSource(source));
  const h = st.handles.get(source);
  if (h) closeHandle(h);
  st.handles.delete(source);
  const file = join(st.cacheDir, `${source}.db`);
  if (!existsSync(file)) return false;
  if (!(yield* deletable(st, file))) {
    yield* logWarn("not deleting cache file", { source, error: notOurs(file) });
    return false;
  }
  if (removeFiles(file)) return true;
  yield* logWarn("could not delete cache file", { source, file });
  return false;
});

const clear = Effect.fn("core.clear")(
  function* (st: State, source: string | undefined): Effect.fn.Return<string[]> {
    const ids = source === undefined ? knownSources(st) : [source];
    const removed: string[] = [];
    for (const id of ids) if (yield* clearOne(st, id)) removed.push(id);
    return removed;
  },
  (effect, st) => effect.pipe(Semaphore.withPermit(st.lock), Effect.uninterruptible),
);

const query = Effect.fn("core.store.query")(function* (st: State, source: string, sql: string): Effect.fn.Return<unknown[], ToolInputError> {
  if (!SOURCE_ID.test(source)) return yield* new ToolInputError({ message: invalidSource(source).message });
  const h = yield* handleFor(st, source);
  const db = yield* openHandle(st, h);
  if (db === BUSY) return yield* new ToolInputError({ message: `cache for ${source} is busy (locked by another process); try again` });
  if (!db) return yield* new ToolInputError({ message: `cache for ${source} is unavailable${h.unavailable ? `: ${h.unavailable}` : ""}` });
  try {
    return db.prepare(sql).all<unknown>();
  } catch (e) {
    return yield* new ToolInputError({ message: errorText(e) });
  }
});

function closeAll(st: State): void {
  for (const h of st.handles.values()) closeHandle(h);
  st.handles.clear();
}

/** Scoped: closing the layer's scope closes every handle (which checkpoints the WAL). */
export const cacheStoreLayer: Layer.Layer<CacheStore, never, SqliteFiles | AppConfig> = Layer.effect(
  CacheStore,
  Effect.gen(function* () {
    const config = yield* AppConfig;
    const st: State = {
      cacheDir: config.cacheDir,
      files: yield* SqliteFiles,
      handles: new Map(),
      limits: new Map(),
      lock: yield* Semaphore.make(1),
    };
    const disabled = config.cacheDisabled;
    yield* Effect.addFinalizer(() => Effect.sync(() => closeAll(st)));
    return CacheStore.of({
      get: (source, key) => get(st, disabled, source, key),
      put: (source, row) => put(st, disabled, source, row),
      invalidate: (source, key) => invalidate(st, disabled, source, key),
      setLimits: (source, l) => (SOURCE_ID.test(source) ? Effect.sync(() => void st.limits.set(source, l)) : Effect.die(invalidSource(source))),
      stats: (source) => stats(st, source),
      clear: (source) => clear(st, source),
      query: (source, sql) => query(st, source, sql),
    });
  }),
);
