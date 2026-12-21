/**
 * Versioned per-source cache store: one SQLite file per source, <CACHE_DIR>/<source>.db (WAL: several processes, e.g.
 * parallel Claude Code sessions, share each file). SQLite's busy wait blocks the thread, and with it the event loop,
 * so `busy_timeout` stays short (BUSY_TIMEOUT_MS); a call that still meets SQLITE_BUSY is retried on Effect.sleep
 * with backoff (interruptible), for at most BUSY_BUDGET_MS (src/core/sqlite-file.ts), then gives up like any other
 * cache trouble. Rows live in table `entries`, each with when it was fetched, until when it is fresh and until when
 * it may serve as a fallback (`stale_until`). Times are epoch ms.
 *
 * A row's `body` is the value's text (`kind` text: a string value as it is; json: its JSON) as TEXT when `codec` is
 * "none", else compressed UTF-8 as a BLOB (src/core/cache/codec.ts). `raw_bytes` is the text's UTF-8 length, so a body
 * cut short on disk is noticed on read. `bytes` is the stored size (what counts against `maxMb`). `put`
 * encodes; `Row.read` decodes, on first use.
 *
 * - Cache trouble never fails a tool: `get` returns undefined, `put` does nothing, and the reason is logged. A damaged
 *   file of ours is deleted and rebuilt; a file we can't open is retried after RETRY_OPEN_MS.
 * - A write prunes once an hour, or sooner once this store has written 10 % of `maxMb` since its last prune: rows
 *   past `stale_until` go, 0.2.x `cache` rows past `expires_at` go, then the rows of least remaining value across
 *   both tables (fallback-only first, then soonest `fresh_until`) until their bytes fit `maxMb`. A single body
 *   larger than `maxMb` is not stored.
 *
 * Ownership (unchanged from 0.2): every file this cache creates is stamped `PRAGMA application_id = 0x64646361`
 * ("ddca"). A non-empty <source>.db without the stamp is never migrated, reset or deleted, except a 0.1 file whose
 * tables are exactly our old `cache` (+ `meta`) schema: that one is adopted.
 *
 * Versioning: `PRAGMA user_version` holds CACHE_SCHEMA_VERSION. A file of ours with tables at another version (0.1/0.2
 * files have 0) is deleted with its -wal/-shm and recreated empty. Bump CACHE_SCHEMA_VERSION whenever the table layout
 * or the stored value format changes.
 *
 * Indexes are not part of the version: every open creates `entries_sized` and drops the narrower `entries_stale` it
 * replaced, without touching rows. A release that still knows `entries_stale` puts it back when it opens the file,
 * which costs some write work until this one drops it again.
 *
 * Coexistence with 0.2.x on one CACHE_DIR: a 0.2.x process opening a version-3 file only adds its own `cache` table
 * and never sees `entries`. This store never creates, alters or inserts into `cache`; it only deletes that table's
 * expired or oldest rows when pruning and counts its bytes.
 */
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { Clock, Context, Effect, Layer, Semaphore } from "effect";
import { isBusyDbError, isDamagedDbError, type SqliteDb } from "../../db/index.ts";
import { AppConfig } from "../config.ts";
import { type DbOpenError, SqliteFiles } from "../db.ts";
import { ToolInputError } from "../errors.ts";
import {
  BUSY_TIMEOUT_MS,
  closeQuietly,
  errorText,
  type FileIdentity,
  headerOwnership as ownershipBy,
  identityOf,
  inTransaction,
  type Ownership,
  removeFiles,
  retryWhileBusy,
  sameFile,
  sizeOf,
  type Tried,
} from "../sqlite-file.ts";
import { type Codec, decodeBody, encodeBody } from "./codec.ts";

export const CACHE_SCHEMA_VERSION = 3;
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
/** Our prune stamp in `meta`; 0.2.x uses 'pruned', so neither skips the other's prune. */
const PRUNED_KEY = "entries_pruned";

/** `name:type:notnull:pk` per column of the 0.1/0.2 schema, as PRAGMA table_info reports it. */
const V01_COLUMNS: Readonly<Record<string, string>> = {
  cache: "key:TEXT:0:1,body:TEXT:1:0,fetched_at:INTEGER:1:0,expires_at:INTEGER:1:0,bytes:INTEGER:1:0",
  meta: "key:TEXT:0:1,value:INTEGER:1:0",
};

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS entries (key TEXT PRIMARY KEY, body BLOB NOT NULL, kind TEXT NOT NULL, codec TEXT NOT NULL,
    raw_bytes INTEGER NOT NULL, fetched_at INTEGER NOT NULL, fresh_until INTEGER NOT NULL, stale_until INTEGER NOT NULL,
    bytes INTEGER NOT NULL);
  -- the body sits before the small columns, so without them in an index, stats and prune read every row's blob pages
  CREATE INDEX IF NOT EXISTS entries_sized ON entries(stale_until, fresh_until, fetched_at, bytes, key);
  DROP INDEX IF EXISTS entries_stale;
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
`;

const ROW_SELECT =
  "SELECT key, body, kind, codec, raw_bytes AS rawBytes, fetched_at AS fetchedAt, fresh_until AS freshUntil, stale_until AS staleUntil FROM entries WHERE key = ? AND stale_until > ?";
const ROW_UPSERT =
  "INSERT OR REPLACE INTO entries (key, body, kind, codec, raw_bytes, fetched_at, fresh_until, stale_until, bytes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)";
/**
 * Rows (t = 'e' entries, 'c' cache) beyond the budget, most valuable kept first: rows still fresh at `now`, the ones
 * that expire last first; then rows only usable as a fallback, the newest fetch first. So fallback-only rows go before
 * fresh ones, and among fresh rows the soonest `fresh_until` goes first (least remaining value).
 *
 * Accepted: a file full of long-lived fresh rows evicts a new short-TTL row first, at the next prune. That row has the
 * least value left (it is stale soon, and for a short TTL class (10 min or less: 1 h fallback) its fallback period is
 * short too), while a long-lived row saves requests for longer. Keeping the short one would only trade a long-lived
 * row for one that has to be fetched again soon anyway. The row a put just wrote can be the one its own prune evicts:
 * acceptable, since the caller already has its value and a prune only runs when the file is over budget.
 * Routes with `ttlSeconds: 0` plus `staleSeconds` are fallback-only from the moment they are written, so in a file
 * full of long-lived fresh rows they are the first to go, possibly in the same put that wrote them. Accepted for the
 * same reason: a prune only runs over budget, and the caller already has its value.
 * The sort is a full temp b-tree either way (EXPLAIN QUERY PLAN: no index serves this order), once per prune.
 */
function rowsOverBudget(from: string): string {
  return `SELECT t, key, bytes FROM (SELECT t, key, bytes, SUM(bytes) OVER (ORDER BY (fresh_until > ?1) DESC, CASE WHEN fresh_until > ?1 THEN fresh_until ELSE fetched_at END DESC, fetched_at DESC, t DESC, key DESC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS total FROM (${from})) WHERE total > ?2`;
}

const DEAD_ENTRIES = "DELETE FROM entries WHERE stale_until <= ?";
const ENTRY_STATS =
  "SELECT COUNT(*) AS n, COALESCE(SUM(stale_until <= ?), 0) AS expired, COALESCE(SUM(fresh_until <= ? AND stale_until > ?), 0) AS staleUsable, COALESCE(SUM(bytes), 0) AS b, MIN(fetched_at) AS oldest FROM entries";

const ENTRIES_SIZED = "SELECT 'e' AS t, key, bytes, fetched_at, fresh_until FROM entries";
/** A 0.2.x row is fresh until `expires_at`; it has no separate fallback period. */
const BOTH_SIZED = `${ENTRIES_SIZED} UNION ALL SELECT 'c' AS t, key, bytes, fetched_at, expires_at AS fresh_until FROM cache`;

/** The statements whose query plans a test checks. */
export const PLANNED_SQL = { stats: ENTRY_STATS, dead: DEAD_ENTRIES, sized: ENTRIES_SIZED } as const;

/** What `body` holds once decoded: a string value as it is (`text`), or the value's JSON (`json`). */
export type Kind = "text" | "json";

/** What `put` takes: the value's text, which the store compresses when it is large. */
export interface NewRow {
  key: string;
  body: string;
  /** A `Kind`, default `json`; a string so that a `Row` can be put back as it was read. */
  kind?: string;
  fetchedAt: number;
  freshUntil: number;
  staleUntil: number;
}

/**
 * A stored row. The body is decoded on first use, not on read: a row that is only checked for its times (an expired
 * one, while the fetch succeeds) costs no decompression.
 */
export interface Row {
  key: string;
  /** `Kind` of what `read()` returns; any other string was written by another version. */
  kind: string;
  /**
   * The decoded text, or undefined when this runtime cannot read the row: unknown codec, failed decode, wrong
   * length.
   */
  read(): string | undefined;
  fetchedAt: number;
  freshUntil: number;
  staleUntil: number;
}

/** Another SQLite file a source keeps in CACHE_DIR, by basename, and the application id stamp that marks it as ours. */
export interface ExtraCacheFile {
  readonly file: string;
  readonly applicationId: number;
}

export interface StoreLimits {
  /** Upper bound for the stored bodies (both tables), in MB. */
  maxMb: number;
  /** The source's other files, which `clear` deletes too (only while stamped with their application id). */
  extraFiles?: readonly ExtraCacheFile[];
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
    /** `get` that never creates the source's file: for a look in a cache the caller may not own. */
    peek(source: string, key: string): Effect.Effect<Row | undefined>;
    put(source: string, row: NewRow): Effect.Effect<void>;
    invalidate(source: string, key: string): Effect.Effect<void>;
    setLimits(source: string, l: StoreLimits): Effect.Effect<void>;
    /** One source, or every source with a file that this store knows (limits set or opened). */
    stats(source?: string): Effect.Effect<CacheStats[]>;
    /**
     * Close and delete <source>.db, -wal, -shm and the source's extra files (only files of ours); the ids whose files
     * were deleted.
     */
    clear(source?: string): Effect.Effect<string[]>;
    /** Ad-hoc SQL on one source's file. Internal and CLI only: never an MCP tool. */
    query(source: string, sql: string): Effect.Effect<unknown[], ToolInputError>;
  }
>()("dutch-data/CacheStore") {}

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

function fileBytes(file: string): number {
  return sizeOf(file) + sizeOf(`${file}-wal`) + sizeOf(`${file}-shm`);
}

/** Ownership of a cache file: stamped means our "ddca" stamp. */
function headerOwnership(file: string): Ownership {
  return ownershipBy(file, CACHE_APPLICATION_ID);
}

function notOurs(file: string): string {
  return `${file} is not a dutch-data cache file (no application_id stamp, unknown schema); leaving it untouched. Move it away or point CACHE_DIR elsewhere`;
}

// ---------------------------------------------------------------------------------------------------------------
// schema

/** What judging a file reads: our stamp, its version and its tables, as SQLite sees them now. */
interface Snapshot {
  stamped: boolean;
  version: number;
  tables: string[];
}

/**
 * One statement, so one consistent read: another process may commit its stamp and schema at any moment (it holds
 * no lock we wait on between statements). Read one by one, a commit in between makes its fresh file look like
 * "version 0 with tables" (reset: its live file deleted) or "unstamped with unknown tables" (refused).
 */
function snapshot(db: SqliteDb): Snapshot {
  const r = db
    .prepare(
      `SELECT (SELECT application_id FROM pragma_application_id) AS app, (SELECT user_version FROM pragma_user_version) AS version,
        (SELECT json_group_array(name) FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\') AS tables`,
    )
    .get<{ app: number; version: number; tables: string }>();
  return { stamped: r?.app === CACHE_APPLICATION_ID, version: r?.version ?? 0, tables: JSON.parse(r?.tables ?? "[]") as string[] };
}

function hasTable(db: SqliteDb, name: string): boolean {
  return db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

/**
 * An unstamped file is ours when its tables are exactly the 0.1 schema, or when it has none. Read-only. Reading the
 * columns after the snapshot is safe: our own initialisation never creates `cache` or `meta`.
 */
function hasV01Schema(db: SqliteDb, tables: readonly string[]): boolean {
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

/** Ours: stamped (SQLite's view, newer than a header read), or an unstamped file with the 0.1 schema or no tables. */
function ownedNow(db: SqliteDb, snap: Snapshot): boolean {
  return snap.stamped || hasV01Schema(db, snap.tables);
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
  const snap = snapshot(db);
  // the header verdict can be stale: another process may have stamped the file since (its page 1 is written before the
  // stamp), so an unstamped verdict is judged again on SQLite's snapshot
  if (ownership === "unstamped" && !ownedNow(db, snap)) return { kind: "notours" };
  owned.value = true;
  // a file without tables has nothing to lose (and may be another process's file mid-initialisation): set it up in place
  if (snap.version !== CACHE_SCHEMA_VERSION && snap.tables.length > 0) return { kind: "reset", from: snap.version };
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

/** The file could not be opened and the retry window has not passed: the cache is unusable for now. */
function unusableUntilRetry(h: Handle, now: number): boolean {
  return h.db === null && now < h.retryAt;
}

/** The open handle, null while the cache for this source is unusable, or BUSY (retry later). */
function openHandle(st: State, h: Handle): Effect.Effect<SqliteDb | null | typeof BUSY> {
  // fast path without the lock: an open handle is only replaced under it
  return h.db ? Effect.succeed(h.db) : openLocked(st, h);
}

const openLocked = Effect.fn("core.openLocked")(
  function* (st: State, h: Handle): Effect.fn.Return<SqliteDb | null | typeof BUSY> {
    if (h.db) return h.db;
    const now = yield* Clock.currentTimeMillis;
    if (unusableUntilRetry(h, now)) return null;
    const step = yield* openSteps(st, h);
    if (step.kind === "busy") return BUSY;
    if (step.kind === "ok") {
      h.db = step.db;
      dropDeadRows(step.db, now);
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

/**
 * Once per open (so once per process and source): rows past `stale_until` can never be served, and a file that is
 * only read would otherwise keep them until the next write-triggered prune. Uses `entries_sized`. Best effort: when
 * another process holds the write lock (busy after the short busy_timeout) or anything else fails, skip it; the next
 * prune does the same delete.
 */
function dropDeadRows(db: SqliteDb, now: number): void {
  try {
    db.prepare(DEAD_ENTRIES).run(now);
  } catch {
    // busy or damaged: the next prune deletes them, and damage surfaces on the first real call
  }
}

function closeHandle(h: Handle): void {
  closeQuietly(h.db);
  h.db = undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// rows

function maxMbOf(st: State, source: string): number {
  return st.limits.get(source)?.maxMb ?? DEFAULT_MAX_MB;
}

/** What a prune removed: rows past their limits, and rows (with their stored bytes) evicted to fit the budget. */
interface Pruned {
  dead: number;
  overBudget: number;
  overBudgetBytes: number;
}

function prune(db: SqliteDb, h: Handle, budget: number, now: number): Pruned {
  const pruned = inTransaction(db, () => {
    let dead = db.prepare(DEAD_ENTRIES).run(now).changes;
    const both = hasTable(db, "cache");
    if (both) dead += db.prepare("DELETE FROM cache WHERE expires_at <= ?").run(now).changes;
    const doomed = db.prepare(rowsOverBudget(both ? BOTH_SIZED : ENTRIES_SIZED)).all<{ t: string; key: string; bytes: number }>(now, budget);
    const delEntry = db.prepare("DELETE FROM entries WHERE key = ?");
    const delCache = both ? db.prepare("DELETE FROM cache WHERE key = ?") : undefined;
    for (const d of doomed) (d.t === "e" ? delEntry : delCache)?.run(d.key);
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(PRUNED_KEY, now);
    return { dead, overBudget: doomed.length, overBudgetBytes: doomed.reduce((n, d) => n + d.bytes, 0) };
  });
  db.exec("PRAGMA incremental_vacuum");
  h.written = 0;
  return pruned;
}

/** One `entries` row as SQLite returns it. */
interface RawRow {
  key: string;
  body: Uint8Array | string;
  kind: string;
  codec: string;
  rawBytes: number;
  fetchedAt: number;
  freshUntil: number;
  staleUntil: number;
}

function toRow(raw: RawRow): Row {
  let text: string | undefined;
  let decoded = false;
  function read(): string | undefined {
    if (!decoded) {
      // an unknown codec string is unreadable like any other (decodeBody rejects it)
      text = decodeBody(raw.body, raw.codec as Codec, raw.rawBytes);
      decoded = true;
    }
    return text;
  }
  return {
    key: raw.key,
    kind: raw.kind,
    fetchedAt: raw.fetchedAt,
    freshUntil: raw.freshUntil,
    staleUntil: raw.staleUntil,
    read,
  };
}

/** A body ready to store: its `kind`, and `encodeBody`'s data, codec and raw length. */
interface Encoded extends NewRow {
  kind: string;
  data: Uint8Array | string;
  codec: Codec;
  rawBytes: number;
}

function encodeRow(row: NewRow): Encoded {
  const { data, codec, rawBytes } = encodeBody(row.body);
  return { ...row, kind: row.kind ?? "json", data, codec, rawBytes };
}

function storedBytes(data: Uint8Array | string): number {
  return typeof data === "string" ? Buffer.byteLength(data) : data.byteLength;
}

/** What a put did: `stored` is false when the body is larger than the whole budget (it would evict everything, then itself); `pruned` when it ran a prune. */
interface Put {
  stored: boolean;
  pruned?: Pruned;
}

function putRow(db: SqliteDb, h: Handle, row: Encoded, maxMb: number, now: number): Put {
  const bytes = storedBytes(row.data);
  const budget = maxMb * MB;
  if (bytes > budget) {
    // drop the older value so it isn't served instead
    db.prepare("DELETE FROM entries WHERE key = ?").run(row.key);
    return { stored: false };
  }
  db.prepare(ROW_UPSERT).run(row.key, row.data, row.kind, row.codec, row.rawBytes, row.fetchedAt, row.freshUntil, row.staleUntil, bytes);
  // counted only once this put is through: a put retried after SQLITE_BUSY (upsert done, prune check not) would
  // otherwise count its bytes twice
  const written = h.written + bytes;
  const last = db.prepare("SELECT value FROM meta WHERE key = ?").get<{ value: number }>(PRUNED_KEY)?.value ?? 0;
  if (now - last > HOUR || written > budget * PRUNE_AFTER_WRITTEN) return { stored: true, pruned: prune(db, h, budget, now) };
  h.written = written;
  return { stored: true };
}

interface RawStats {
  n: number;
  expired: number;
  staleUsable: number;
  b: number;
  oldest: number | null;
}

function readStats(db: SqliteDb, now: number): RawStats {
  const r = db.prepare(ENTRY_STATS).get<RawStats>(now, now, now) ?? { n: 0, expired: 0, staleUsable: 0, b: 0, oldest: null };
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

/** A plain file name in CACHE_DIR: no path, never a dot file, so `clear` can't reach outside the directory. */
const EXTRA_FILE = /^[a-z0-9][a-z0-9._-]*$/;

function checkLimits(source: string, l: StoreLimits): Error | undefined {
  if (!SOURCE_ID.test(source)) return invalidSource(source);
  const bad = l.extraFiles?.find((f) => !EXTRA_FILE.test(f.file));
  return bad ? new Error(`invalid extra cache file "${bad.file}" for ${source} (expected a plain file name)`) : undefined;
}

function setLimits(st: State, source: string, l: StoreLimits): Effect.Effect<void> {
  const bad = checkLimits(source, l);
  return bad ? Effect.die(bad) : Effect.sync(() => void st.limits.set(source, l));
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
 * BUSY_BUDGET_MS from src/core/sqlite-file.ts (retried on Effect.sleep: never a long synchronous busy wait, and interruptible).
 */
const withDb = Effect.fn("core.withDb")(function* <A>(st: State, source: string, fallback: A, f: (db: SqliteDb, h: Handle, now: number) => A): Effect.fn.Return<A> {
  const h = yield* handleFor(st, source);
  return yield* retryWhileBusy(tryDb(st, h, fallback, f), fallback, (ms) => Effect.logDebug("cache busy, giving up").pipe(Effect.annotateLogs({ source, ms })));
});

function get(st: State, disabled: boolean, source: string, key: string): Effect.Effect<Row | undefined> {
  if (disabled) return Effect.succeed(undefined);
  return withDb<Row | undefined>(st, source, undefined, (db, _h, now) => {
    const raw = db.prepare(ROW_SELECT).get<RawRow>(key, now);
    return raw && toRow(raw);
  });
}

function peek(st: State, disabled: boolean, source: string, key: string): Effect.Effect<Row | undefined> {
  return Effect.flatMap(handleFor(st, source), (h) => (h.db || existsSync(h.file) ? get(st, disabled, source, key) : Effect.succeed(undefined)));
}

const put = Effect.fn("core.store.put")(function* (st: State, disabled: boolean, source: string, row: NewRow): Effect.fn.Return<void> {
  if (disabled) return;
  const maxMb = maxMbOf(st, source);
  // a file that cannot be opened yet would only waste the compression: withDb would skip the row anyway
  const handle = yield* handleFor(st, source);
  if (unusableUntilRetry(handle, yield* Clock.currentTimeMillis)) return;
  // compressed once, outside the busy retries; an encode failure (zlib out of memory) skips the put like any
  // other cache trouble
  const encoded = yield* Effect.result(Effect.try({ try: () => encodeRow(row), catch: (e) => e }));
  if (encoded._tag === "Failure") return yield* logWarn("cache value could not be encoded, not stored", { source, error: errorText(encoded.failure) });
  const done = yield* withDb<Put>(st, source, { stored: true }, (db, h, now) => putRow(db, h, encoded.success, maxMb, now));
  if (!done.stored) yield* Effect.logDebug("cache value larger than maxMb, not stored").pipe(Effect.annotateLogs({ source, maxMb }));
  if (done.pruned) yield* Effect.logDebug("cache pruned").pipe(Effect.annotateLogs({ source, ...done.pruned, maxMb }));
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
    return ownedNow(db, snapshot(db));
  } catch {
    return false;
  } finally {
    closeQuietly(db);
  }
});

/** Delete one extra file of `source` with its -wal/-shm, if it exists and carries its stamp. */
const clearExtra = Effect.fn("core.clearExtra")(function* (st: State, source: string, extra: ExtraCacheFile): Effect.fn.Return<boolean> {
  const file = join(st.cacheDir, extra.file);
  if (!existsSync(file)) return false;
  // an empty file (or WAL only) can't be judged from its header: only a stamped file is ours
  if (ownershipBy(file, extra.applicationId) !== "stamped") {
    yield* logWarn("not deleting extra cache file", { source, file, error: "no matching application_id stamp" });
    return false;
  }
  if (removeFiles(file)) return true;
  yield* logWarn("could not delete cache file", { source, file });
  return false;
});

const clearMain = Effect.fn("core.clearMain")(function* (st: State, source: string): Effect.fn.Return<boolean> {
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

const clearOne = Effect.fn("core.clearOne")(function* (st: State, source: string): Effect.fn.Return<boolean> {
  if (!SOURCE_ID.test(source)) return yield* Effect.die(invalidSource(source));
  const extras = yield* Effect.forEach(st.limits.get(source)?.extraFiles ?? [], (extra) => clearExtra(st, source, extra));
  return (yield* clearMain(st, source)) || extras.includes(true);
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

/** A BLOB prints as its size: compressed bodies are not readable, and JSON can't hold bytes. */
function showBlobs(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) out[k] = v instanceof Uint8Array ? `<blob ${v.byteLength} bytes>` : v;
  return out;
}

const query = Effect.fn("core.store.query")(function* (st: State, source: string, sql: string): Effect.fn.Return<unknown[], ToolInputError> {
  if (!SOURCE_ID.test(source)) return yield* new ToolInputError({ message: invalidSource(source).message });
  const h = yield* handleFor(st, source);
  const db = yield* openHandle(st, h);
  if (db === BUSY) return yield* new ToolInputError({ message: `cache for ${source} is busy (locked by another process); try again` });
  if (!db) return yield* new ToolInputError({ message: `cache for ${source} is unavailable${h.unavailable ? `: ${h.unavailable}` : ""}` });
  try {
    return db.prepare(sql).all<Record<string, unknown>>().map(showBlobs);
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
      peek: (source, key) => peek(st, disabled, source, key),
      put: (source, row) => put(st, disabled, source, row),
      invalidate: (source, key) => invalidate(st, disabled, source, key),
      setLimits: (source, l) => setLimits(st, source, l),
      stats: (source) => stats(st, source),
      clear: (source) => clear(st, source),
      query: (source, sql) => query(st, source, sql),
    });
  }),
);
