/**
 * Bounded disk cache: one SQLite file per source, <CACHE_DIR>/<source>.db (WAL, busy_timeout: several processes,
 * e.g. parallel Claude Code sessions, share each file). Values are JSON text.
 *
 * - An entry is a hit while `expires_at > now` and, when the reader passes a shorter TTL, `fetched_at > now - ttl`.
 * - A write prunes once an hour, or sooner once this process has written 10% of `maxMb` since the last prune:
 *   expired rows go, then the oldest rows until the stored values fit the source's `maxMb`; freed pages go back to
 *   the disk (auto_vacuum = INCREMENTAL). A single value larger than `maxMb` is returned uncached.
 * - Cache trouble never fails a tool: a damaged file of ours is deleted and rebuilt; any other error runs uncached.
 * - Concurrent callers of one key share one in-flight fetch; the entry is dropped once settled, so a long-running
 *   server holds no per-key state in memory.
 *
 * Ownership: CACHE_DIR may be a directory the user shares with other programs. Every file this cache creates is
 * stamped `PRAGMA application_id = 0x64646361` ("ddca", dutch-data cache; CACHE_APPLICATION_ID). A non-empty
 * <source>.db without the stamp is never migrated, rebuilt or deleted: the cache refuses it (runs uncached, logs
 * why). The one exception is a file written before the stamp existed: a SQLite file whose tables are exactly our
 * `cache` (+ `meta`) schema is adopted and stamped. stats() and clear() without a source only look at registered
 * source ids, never at every *.db in the directory.
 *
 * Times are stored in epoch milliseconds. Clearing a source closes its handle and deletes <source>.db, -wal, -shm.
 */
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { getConfig } from "./config.ts";
import { isDamagedDbError, openDb, type SqlValue, type SqliteDb } from "./db/index.ts";
import { log } from "./log.ts";

const HOUR = 3_600_000;
const MB = 1024 * 1024;
const SOURCE_ID = /^[a-z0-9-]+$/;
const DEFAULT_MAX_MB = 50;
/** After a non-damage open failure (locked, read-only dir, a file that isn't ours) retry opening after this long. */
const RETRY_OPEN_MS = 60_000;
/** Prune once this share of maxMb has been written since the last prune (besides hourly). */
const PRUNE_AFTER_WRITTEN = 0.1;

/** `PRAGMA application_id` of every cache file: "ddca" (dutch-data cache). Fits a signed 32-bit integer. */
export const CACHE_APPLICATION_ID = 0x64646361;
const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "latin1");
const HEADER_BYTES = 100;
/** Byte offset of the application id (big-endian) in the SQLite file header. */
const APP_ID_OFFSET = 68;
/** `name:type:notnull:pk` per column, as PRAGMA table_info reports our schema. */
const OUR_COLUMNS: Readonly<Record<string, string>> = {
  cache: "key:TEXT:0:1,body:TEXT:1:0,fetched_at:INTEGER:1:0,expires_at:INTEGER:1:0,bytes:INTEGER:1:0",
  meta: "key:TEXT:0:1,value:INTEGER:1:0",
};

/** new: missing or empty; stamped: ours; unstamped: SQLite without a stamp (maybe ours, pre-stamp); foreign: other. */
type Ownership = "new" | "stamped" | "unstamped" | "foreign";

export interface CacheLimits {
  /** Upper bound for the stored JSON bodies, in MB. */
  maxMb: number;
}

export interface CachedOptions<T> {
  /** Skip the stored value (still stores the fresh one). */
  fresh?: boolean;
  /** Reject a stored value, e.g. one older than the upstream table's Modified stamp. */
  valid?: (value: T) => boolean;
  /** Called on a cache hit (stats/verbose output). */
  onHit?: () => void;
}

export interface CacheStats {
  source: string;
  file: string;
  entries: number;
  expired: number;
  /** File size including -wal and -shm. */
  bytes: number;
  /** Stored JSON bytes. */
  bodyBytes: number;
  oldest?: string;
  maxMb: number;
}

/** What an in-flight cached() call settles to; every waiting caller turns it into its own value. */
interface Settled {
  /** JSON text, parsed per caller so each gets its own copy. Undefined: the value JSON can't encode (shared). */
  text: string | undefined;
  /** A parsed copy from the stored-value check, handed to the first caller so a hit is parsed only once. */
  value: unknown;
  spare: boolean;
}

const limits = new Map<string, CacheLimits>();
const handles = new Map<string, SourceCache>();
const inflight = new Map<string, Promise<Settled>>();
let exitHook = false;

export function assertSourceId(sourceId: string): void {
  if (!SOURCE_ID.test(sourceId)) throw new Error(`invalid cache source id "${sourceId}" (expected [a-z0-9-]+)`);
}

/** Register a source's size bound (the registry does this from Source.cacheMaxMb). */
export function setCacheLimits(sourceId: string, l: CacheLimits): void {
  assertSourceId(sourceId);
  limits.set(sourceId, l);
}

function dbFile(sourceId: string): string {
  return join(getConfig().cacheDir, `${sourceId}.db`);
}

/**
 * Delete <file>, then its -wal and -shm. False when the main file could not be deleted (permissions; another
 * process holds it on Windows): its WAL then stays too, since it may hold committed rows.
 */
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

function walBytes(file: string): number {
  try {
    return statSync(`${file}-wal`).size;
  } catch {
    return 0;
  }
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
    // a WAL-only database (main file still empty) can't be judged from the header
    if (fstatSync(fd).size === 0) return walBytes(file) > 0 ? "unstamped" : "new";
    const header = Buffer.alloc(HEADER_BYTES);
    if (readSync(fd, header, 0, HEADER_BYTES, 0) < HEADER_BYTES || !header.subarray(0, SQLITE_MAGIC.length).equals(SQLITE_MAGIC))
      return "foreign";
    const id = header.readInt32BE(APP_ID_OFFSET);
    if (id === CACHE_APPLICATION_ID) return "stamped";
    return id === 0 ? "unstamped" : "foreign";
  } catch {
    return "foreign";
  } finally {
    closeSync(fd);
  }
}

/**
 * An unstamped SQLite file is ours when its tables are exactly our schema (written before the stamp existed), or
 * when it has no tables at all (nothing to lose). Read-only queries.
 */
function hasOurSchema(db: SqliteDb): boolean {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'")
    .all<{ name: string }>();
  if (tables.length === 0) return true;
  let hasCache = false;
  // at most a few tables: a foreign file with many fails on the first unknown name
  for (const { name } of tables) {
    if (!Object.hasOwn(OUR_COLUMNS, name)) return false;
    // name is "cache" or "meta" from here on: safe to put in the PRAGMA
    const cols = db
      .prepare(`PRAGMA table_info("${name}")`)
      .all<{ name: string; type: string; notnull: number; pk: number }>()
      .map((c) => `${c.name}:${c.type}:${Number(c.notnull)}:${Number(c.pk)}`)
      .join(",");
    if (cols !== OUR_COLUMNS[name]) return false;
    if (name === "cache") hasCache = true;
  }
  return hasCache;
}

/** Whether `file` may be deleted by clear(): missing/empty, stamped, or an unstamped file with our schema. */
async function deletable(file: string): Promise<boolean> {
  const ownership = headerOwnership(file);
  if (ownership !== "unstamped") return ownership !== "foreign";
  let db: SqliteDb | undefined;
  try {
    db = await openDb(file);
    db.exec("PRAGMA busy_timeout = 5000");
    return hasOurSchema(db);
  } catch {
    return false;
  } finally {
    try {
      db?.close();
    } catch {
      // already broken
    }
  }
}

function notOurs(file: string): string {
  return `${file} is not a dutch-data cache file (no application_id stamp, unknown schema); leaving it untouched. Move it away or point CACHE_DIR elsewhere`;
}

function fileBytes(file: string): number {
  let total = 0;
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      total += statSync(file + suffix).size;
    } catch {
      // missing -wal/-shm is normal
    }
  }
  return total;
}

class SourceCache {
  readonly file: string;
  /** undefined: not opened; null: unusable until `retryAt` */
  private db: SqliteDb | null | undefined;
  private opening: Promise<SqliteDb | null> | undefined;
  private retryAt = 0;
  /** Why the cache is unusable (for `cache query`). */
  private unavailable: string | undefined;
  /** Value bytes this process wrote since its last prune. */
  private written = 0;

  constructor(readonly source: string) {
    this.file = dbFile(source);
  }

  get maxMb(): number {
    return limits.get(this.source)?.maxMb ?? DEFAULT_MAX_MB;
  }

  open(): Promise<SqliteDb | null> {
    if (this.db) return Promise.resolve(this.db);
    if (this.db === null && Date.now() < this.retryAt) return Promise.resolve(null);
    this.opening ??= this.doOpen().finally(() => {
      this.opening = undefined;
    });
    return this.opening;
  }

  private async doOpen(): Promise<SqliteDb | null> {
    for (let attempt = 0; attempt < 2; attempt++) {
      let db: SqliteDb | undefined;
      /** Proven ours: only then may a damaged file be deleted and rebuilt. */
      let owned = false;
      try {
        mkdirSync(getConfig().cacheDir, { recursive: true });
        const ownership = headerOwnership(this.file);
        if (ownership === "foreign") return this.refuse(notOurs(this.file));
        owned = ownership !== "unstamped";
        db = await openDb(this.file);
        // busy_timeout first: journal_mode needs a lock when another process holds the file
        db.exec("PRAGMA busy_timeout = 5000");
        if (ownership === "unstamped") {
          // decided before anything below writes to the file
          if (!hasOurSchema(db)) {
            db.close();
            return this.refuse(notOurs(this.file));
          }
          owned = true;
        }
        db.exec("PRAGMA auto_vacuum = INCREMENTAL"); // only takes effect on a new file, before any table
        // the stamp goes in before WAL mode, so a new file's header carries it from the first write
        if (ownership !== "stamped") db.exec(`PRAGMA application_id = ${CACHE_APPLICATION_ID}`);
        db.exec("PRAGMA journal_mode = WAL");
        db.exec("PRAGMA synchronous = NORMAL");
        db.exec(`
          CREATE TABLE IF NOT EXISTS cache (
            key        TEXT PRIMARY KEY,
            body       TEXT NOT NULL,
            fetched_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL,
            bytes      INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS cache_expires ON cache(expires_at);
          CREATE INDEX IF NOT EXISTS cache_fetched ON cache(fetched_at);
          CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
        `);
        db.prepare("DELETE FROM cache WHERE expires_at <= ?").run(Date.now());
        this.db = db;
        this.unavailable = undefined;
        if (!exitHook) {
          exitHook = true;
          // closing the last connection checkpoints the WAL and removes -wal/-shm
          process.once("exit", closeAll);
        }
        return db;
      } catch (err) {
        try {
          db?.close();
        } catch {
          // already broken
        }
        if (isDamagedDbError(err) && !owned) return this.refuse(notOurs(this.file));
        if (attempt === 0 && isDamagedDbError(err)) {
          log.warn("cache file damaged, rebuilding", { source: this.source });
          if (removeFiles(this.file)) continue;
        }
        this.unavailable = (err as Error).message;
        log.warn("cache unavailable, running uncached", { source: this.source, error: this.unavailable });
        break;
      }
    }
    this.db = null;
    this.retryAt = Date.now() + RETRY_OPEN_MS;
    return null;
  }

  /** Give up on a file that isn't ours: run uncached, say why, look again after RETRY_OPEN_MS. */
  private refuse(reason: string): null {
    log.warn("cache unavailable, running uncached", { source: this.source, error: reason });
    this.unavailable = reason;
    this.db = null;
    this.retryAt = Date.now() + RETRY_OPEN_MS;
    return null;
  }

  /** Stored JSON text for `key`, or undefined. */
  async getText(key: string, ttlMs: number | undefined, now = Date.now()): Promise<string | undefined> {
    const db = await this.open();
    if (!db) return undefined;
    try {
      const row = db
        .prepare("SELECT body FROM cache WHERE key = ? AND expires_at > ? AND fetched_at > ?")
        .get<{ body: string }>(key, now, ttlMs === undefined ? 0 : now - ttlMs);
      return row?.body;
    } catch (err) {
      this.onError(err);
      return undefined;
    }
  }

  async setText(key: string, body: string, ttlMs: number, now = Date.now()): Promise<void> {
    const db = await this.open();
    if (!db) return;
    try {
      const bytes = Buffer.byteLength(body);
      const budget = this.maxMb * MB;
      if (bytes > budget) {
        // it would evict everything else, then itself; drop the older value so it isn't served instead
        db.prepare("DELETE FROM cache WHERE key = ?").run(key);
        log.debug("cache value larger than maxMb, not stored", { source: this.source, bytes, maxMb: this.maxMb });
        return;
      }
      db.prepare("INSERT OR REPLACE INTO cache (key, body, fetched_at, expires_at, bytes) VALUES (?, ?, ?, ?, ?)").run(
        key,
        body,
        now,
        now + ttlMs,
        bytes,
      );
      this.written += bytes;
      const last = db.prepare("SELECT value FROM meta WHERE key = 'pruned'").get<{ value: number }>()?.value ?? 0;
      if (now - last > HOUR || this.written > budget * PRUNE_AFTER_WRITTEN) this.prune(db, now);
    } catch (err) {
      this.onError(err);
    }
  }

  async invalidate(key?: string): Promise<number> {
    const db = await this.open();
    if (!db) return 0;
    try {
      return key === undefined ? db.prepare("DELETE FROM cache").run().changes : db.prepare("DELETE FROM cache WHERE key = ?").run(key).changes;
    } catch (err) {
      this.onError(err);
      return 0;
    }
  }

  async query<T>(sql: string, params: SqlValue[]): Promise<T[]> {
    const db = await this.open();
    if (!db) throw new Error(`cache for ${this.source} is unavailable${this.unavailable ? `: ${this.unavailable}` : ""}`);
    return db.prepare(sql).all<T>(...params);
  }

  async stats(now = Date.now()): Promise<CacheStats> {
    const db = existsSync(this.file) || this.db ? await this.open() : null; // looking doesn't create a file
    let r: { n: number; expired: number; b: number; oldest: number | null } | undefined;
    if (db) {
      try {
        r = db
          .prepare(
            "SELECT COUNT(*) AS n, COALESCE(SUM(expires_at <= ?), 0) AS expired, COALESCE(SUM(bytes), 0) AS b, MIN(fetched_at) AS oldest FROM cache",
          )
          .get(now);
      } catch (err) {
        this.onError(err);
      }
    }
    return {
      source: this.source,
      file: this.file,
      entries: r?.n ?? 0,
      expired: r?.expired ?? 0,
      bytes: fileBytes(this.file),
      bodyBytes: r?.b ?? 0,
      ...(r?.oldest ? { oldest: new Date(r.oldest).toISOString() } : {}),
      maxMb: this.maxMb,
    };
  }

  close(): void {
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // closing a broken handle
      }
    }
    this.db = undefined;
  }

  /** Expired rows, then oldest rows beyond maxMb (one window query, O(n log n) on the fetched_at index). */
  private prune(db: SqliteDb, now: number): void {
    db.prepare("DELETE FROM cache WHERE expires_at <= ?").run(now);
    db.prepare(
      "DELETE FROM cache WHERE key IN (SELECT key FROM (SELECT key, SUM(bytes) OVER (ORDER BY fetched_at DESC, rowid DESC) AS total FROM cache) WHERE total > ?)",
    ).run(this.maxMb * MB);
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('pruned', ?)").run(now);
    db.exec("PRAGMA incremental_vacuum");
    this.written = 0;
  }

  private onError(err: unknown): void {
    if (isDamagedDbError(err)) {
      log.warn("cache file damaged, resetting", { source: this.source });
      this.close();
      removeFiles(this.file);
    } else {
      log.debug("cache error", { source: this.source, error: (err as Error).message });
    }
  }
}

function handle(sourceId: string): SourceCache {
  assertSourceId(sourceId);
  let h = handles.get(sourceId);
  if (!h) {
    h = new SourceCache(sourceId);
    handles.set(sourceId, h);
  }
  return h;
}

/**
 * The value cached under `key` (younger than `ttlSeconds`), else `fetcher()`, stored for `ttlSeconds`.
 * Every caller gets its own parsed copy, safe to mutate. A value JSON can't encode is returned uncached.
 */
export async function cached<T>(
  sourceId: string,
  key: string,
  ttlSeconds: number,
  fetcher: () => Promise<T>,
  options: CachedOptions<T> = {},
): Promise<T> {
  if (getConfig().cacheDisabled) {
    assertSourceId(sourceId);
    return fetcher();
  }
  const h = handle(sourceId);
  const ttlMs = ttlSeconds * 1000;
  const flightKey = `${sourceId}\u0000${key}`;
  let p = options.fresh ? undefined : inflight.get(flightKey);
  if (!p) {
    p = (async (): Promise<Settled> => {
      if (!options.fresh) {
        const stored = await h.getText(key, ttlMs);
        if (stored !== undefined) {
          try {
            const v = JSON.parse(stored) as T; // a malformed row counts as a miss
            if (!options.valid || options.valid(v)) {
              options.onHit?.();
              return { text: stored, value: v, spare: true };
            }
          } catch {
            // fall through to fetch
          }
        }
      }
      const value = await fetcher();
      let text: string | undefined;
      try {
        text = JSON.stringify(value);
      } catch {
        return { text: undefined, value, spare: false }; // BigInt, cycles: not cacheable
      }
      if (text === undefined) return { text: undefined, value, spare: false };
      await h.setText(key, text, ttlMs);
      // the fetcher's own object may hold what JSON drops (Dates, undefined): callers get the round-tripped value,
      // as on a hit
      return { text, value: undefined, spare: false };
    })();
    if (!options.fresh) {
      inflight.set(flightKey, p);
      const settled = p;
      void settled.then(
        () => inflight.delete(flightKey),
        () => inflight.delete(flightKey),
      );
    }
  }
  const result = await p;
  if (result.text === undefined) return result.value as T;
  if (result.spare) {
    result.spare = false;
    return result.value as T;
  }
  return JSON.parse(result.text) as T;
}

/** Read a stored value without fetching. */
export async function peek<T>(sourceId: string, key: string, ttlSeconds?: number): Promise<T | undefined> {
  if (getConfig().cacheDisabled) return undefined;
  const text = await handle(sourceId).getText(key, ttlSeconds === undefined ? undefined : ttlSeconds * 1000);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

/** Store a value directly (e.g. a by-product of a bigger response). */
export async function store(sourceId: string, key: string, ttlSeconds: number, value: unknown): Promise<void> {
  if (getConfig().cacheDisabled) return;
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch {
    return;
  }
  if (text !== undefined) await handle(sourceId).setText(key, text, ttlSeconds * 1000);
}

/** Drop one key, or every entry of the source (the file stays). */
export async function invalidate(sourceId: string, key?: string): Promise<number> {
  if (getConfig().cacheDisabled) return 0;
  return handle(sourceId).invalidate(key);
}

/** Source ids this process knows: registered limits (every source, via the registry) and opened handles. */
function knownSourceIds(): string[] {
  const ids = new Set<string>(limits.keys());
  for (const id of handles.keys()) ids.add(id);
  return [...ids].sort();
}

/**
 * Close the handle and delete <source>.db, -wal and -shm. No argument: every registered source. A file that isn't
 * ours (see the header) is never deleted; a file that could not be deleted is not reported.
 */
export async function clear(sourceId?: string): Promise<string[]> {
  const ids = sourceId === undefined ? knownSourceIds() : [sourceId];
  const removed: string[] = [];
  for (const id of ids) {
    assertSourceId(id);
    const h = handles.get(id);
    h?.close();
    handles.delete(id);
    const file = dbFile(id);
    if (!existsSync(file)) continue;
    if (!(await deletable(file))) {
      log.warn("not deleting cache file", { source: id, error: notOurs(file) });
      continue;
    }
    if (removeFiles(file)) removed.push(id);
    else log.warn("could not delete cache file", { source: id, file });
  }
  return removed;
}

/** Ad-hoc SQL (json_extract, json_each, …) on one source's DB. Internal and CLI only: never an MCP tool. */
export function query<T>(sourceId: string, sql: string, params: SqlValue[] = []): Promise<T[]> {
  return handle(sourceId).query<T>(sql, params);
}

/** Per registered source with a cache file in CACHE_DIR. */
export async function stats(): Promise<CacheStats[]> {
  const ids = knownSourceIds().filter((id) => existsSync(dbFile(id)));
  const out = new Array<CacheStats>(ids.length);
  for (let i = 0; i < ids.length; i++) out[i] = await handle(ids[i] as string).stats();
  return out;
}

/** Close every open handle (checkpoints WAL). Called on shutdown. */
export function closeAll(): void {
  for (const h of handles.values()) h.close();
  handles.clear();
}
