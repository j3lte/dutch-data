/**
 * A 0.2.x cache writer, for coexistence tests: the SQL below is copied verbatim from `git show v0.2.0:src/cache.ts`
 * (open-time pragmas and schema, the open-time expiry delete, the hit SELECT, INSERT OR REPLACE and the prune).
 * Do not "fix" it: it stands for a 0.2.x process running next to the new code on the same CACHE_DIR.
 */
import { openDb, type SqliteDb } from "../../src/db/index.ts";

const MB = 1024 * 1024;
const CACHE_APPLICATION_ID = 0x64646361;

export class V020Cache {
  private db: SqliteDb | undefined;

  constructor(
    readonly file: string,
    readonly maxMb = 50,
  ) {}

  /** 0.2.0's doOpen for a stamped file: pragmas, schema, then `DELETE FROM cache WHERE expires_at <= ?`. */
  async openPrune(stamped = true): Promise<void> {
    this.close();
    const db = await openDb(this.file);
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA auto_vacuum = INCREMENTAL");
    if (!stamped) db.exec(`PRAGMA application_id = ${CACHE_APPLICATION_ID}`);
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
  }

  async get(key: string, ttlMs?: number, now = Date.now()): Promise<string | undefined> {
    const db = await this.handle();
    const row = db
      .prepare("SELECT body FROM cache WHERE key = ? AND expires_at > ? AND fetched_at > ?")
      .get<{ body: string }>(key, now, ttlMs === undefined ? 0 : now - ttlMs);
    return row?.body;
  }

  async put(key: string, body: string, ttlMs: number, now = Date.now()): Promise<void> {
    const db = await this.handle();
    const bytes = Buffer.byteLength(body);
    db.prepare("INSERT OR REPLACE INTO cache (key, body, fetched_at, expires_at, bytes) VALUES (?, ?, ?, ?, ?)").run(
      key,
      body,
      now,
      now + ttlMs,
      bytes,
    );
  }

  async prune(now = Date.now()): Promise<void> {
    const db = await this.handle();
    db.prepare("DELETE FROM cache WHERE expires_at <= ?").run(now);
    db.prepare(
      "DELETE FROM cache WHERE key IN (SELECT key FROM (SELECT key, SUM(bytes) OVER (ORDER BY fetched_at DESC, rowid DESC) AS total FROM cache) WHERE total > ?)",
    ).run(this.maxMb * MB);
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('pruned', ?)").run(now);
    db.exec("PRAGMA incremental_vacuum");
  }

  close(): void {
    this.db?.close();
    this.db = undefined;
  }

  private async handle(): Promise<SqliteDb> {
    if (!this.db) await this.openPrune();
    if (!this.db) throw new Error("V020Cache: open failed");
    return this.db;
  }
}
