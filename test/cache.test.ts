import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CACHE_APPLICATION_ID, cached, clear, closeAll, invalidate, peek, query, setCacheLimits, stats, store } from "../src/cache.ts";
import { openDb } from "../src/db/index.ts";
import { setLogLevel } from "../src/log.ts";
import { cleanupTempDirs, useTempConfig } from "./helpers.ts";

let dir = "";

beforeEach(() => {
  dir = useTempConfig().cacheDir;
});
afterEach(() => closeAll());
afterAll(() => cleanupTempDirs());

describe("cached", () => {
  test("fetches once, then serves from disk", async () => {
    let n = 0;
    async function fetcher(): Promise<{ n: number }> {
      n++;
      return { n };
    }
    expect(await cached("cbs", "k", 60, fetcher)).toEqual({ n: 1 });
    expect(await cached("cbs", "k", 60, fetcher)).toEqual({ n: 1 });
    expect(n).toBe(1);
    closeAll(); // survives a reopen
    expect(await cached("cbs", "k", 60, fetcher)).toEqual({ n: 1 });
    expect(n).toBe(1);
  });

  test("concurrent callers share one fetch and get their own copy", async () => {
    let n = 0;
    async function fetcher(): Promise<{ list: number[] }> {
      n++;
      await new Promise((r) => setTimeout(r, 10));
      return { list: [1, 2] };
    }
    const [a, b] = await Promise.all([cached("cbs", "k", 60, fetcher), cached("cbs", "k", 60, fetcher)]);
    expect(n).toBe(1);
    a.list.push(3);
    expect(b.list).toEqual([1, 2]);
  });

  test("TTL expiry and reader TTL", async () => {
    await store("cbs", "old", 60, { v: 1 });
    // backdate the entry by 30 s
    await query("cbs", "UPDATE cache SET fetched_at = fetched_at - 30000 WHERE key = ?", ["old"]);
    expect(await peek("cbs", "old")).toEqual({ v: 1 });
    expect(await peek("cbs", "old", 10)).toBeUndefined(); // reader wants ≤ 10 s
    await query("cbs", "UPDATE cache SET expires_at = 1 WHERE key = ?", ["old"]);
    expect(await peek("cbs", "old")).toBeUndefined();
    let n = 0;
    expect(await cached("cbs", "old", 60, async () => ({ v: ++n + 1 }))).toEqual({ v: 2 });
  });

  test("upsert replaces the value", async () => {
    await store("cbs", "k", 60, { v: 1 });
    await store("cbs", "k", 60, { v: 2 });
    expect(await peek("cbs", "k")).toEqual({ v: 2 });
    expect((await query<{ n: number }>("cbs", "SELECT COUNT(*) AS n FROM cache"))[0]?.n).toBe(1);
  });

  test("valid() rejects a stored value; fresh skips it", async () => {
    await store("cbs", "k", 60, { modified: "2020" });
    let n = 0;
    async function fetcher(): Promise<{ modified: string }> {
      n++;
      return { modified: "2026" };
    }
    expect(await cached("cbs", "k", 60, fetcher, { valid: (v) => v.modified === "2026" })).toEqual({ modified: "2026" });
    expect(await cached("cbs", "k", 60, fetcher, { fresh: true })).toEqual({ modified: "2026" });
    expect(n).toBe(2);
  });

  test("a failed fetch is not cached and is retried", async () => {
    await expect(cached("cbs", "k", 60, () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(await cached("cbs", "k", 60, async () => 42)).toBe(42);
  });

  test("CACHE_DISABLED calls the fetcher and opens no DB", async () => {
    dir = useTempConfig({ CACHE_DISABLED: "true" }).cacheDir;
    let n = 0;
    await cached("cbs", "k", 60, async () => ++n);
    await cached("cbs", "k", 60, async () => ++n);
    expect(n).toBe(2);
    expect(readdirSync(dir)).toEqual([]);
  });

  test("invalid source ids are rejected", async () => {
    await expect(cached("../etc", "k", 60, async () => 1)).rejects.toThrow("invalid cache source id");
    await expect(cached("CBS", "k", 60, async () => 1)).rejects.toThrow("invalid cache source id");
  });

  test("a damaged file of ours (stamped) is rebuilt", async () => {
    await store("cbs", "old", 60, "x".repeat(10_000));
    closeAll();
    const file = join(dir, "cbs.db");
    const bytes = readFileSync(file);
    expect(bytes.readUInt32BE(68)).toBe(CACHE_APPLICATION_ID);
    // keep the 100-byte header (and its stamp), wreck the schema page behind it
    bytes.fill(0xa5, 100, Math.min(bytes.length, 4096));
    writeFileSync(file, bytes);
    expect(await cached("cbs", "k", 60, async () => "ok")).toBe("ok");
    expect(await peek("cbs", "k")).toBe("ok");
  });

  test("a value larger than maxMb is returned uncached, and drops the stale entry", async () => {
    setCacheLimits("small", { maxMb: 0.001 }); // ~1 KB
    await store("small", "k", 60, "short");
    let n = 0;
    const big = "x".repeat(2048);
    expect(await cached("small", "k", 60, async () => (n++, big), { fresh: true })).toBe(big);
    expect(await peek("small", "k")).toBeUndefined();
    expect(await cached("small", "k", 60, async () => (n++, big))).toBe(big);
    expect(n).toBe(2);
  });

  test("concurrent hits each get their own copy", async () => {
    await store("cbs", "k", 60, { list: [1, 2] });
    const [a, b] = await Promise.all([
      cached("cbs", "k", 60, async () => ({ list: [9] })),
      cached("cbs", "k", 60, async () => ({ list: [9] })),
    ]);
    expect(a).toEqual({ list: [1, 2] });
    a.list.push(3);
    expect(b.list).toEqual([1, 2]);
    expect(await peek("cbs", "k")).toEqual({ list: [1, 2] });
  });
});

describe("files per source", () => {
  test("one file per source; clear(source) removes only that source", async () => {
    await store("cbs", "a", 60, 1);
    await store("politie", "a", 60, 2);
    expect(existsSync(join(dir, "cbs.db"))).toBe(true);
    expect(existsSync(join(dir, "politie.db"))).toBe(true);
    expect(await clear("cbs")).toEqual(["cbs"]);
    const files = readdirSync(dir);
    expect(files.some((f) => f.startsWith("cbs.db"))).toBe(false);
    expect(files).toContain("politie.db");
    expect(await peek("politie", "a")).toBe(2);
    expect(await clear()).toEqual(["politie"]);
    expect(readdirSync(dir).filter((f) => f.includes(".db"))).toEqual([]);
  });

  test("stats per file", async () => {
    await store("cbs", "a", 60, { x: "y" });
    await store("cbs", "b", 60, { x: "z" });
    await query("cbs", "UPDATE cache SET expires_at = 1 WHERE key = 'b'");
    const [s] = await stats();
    expect(s?.source).toBe("cbs");
    expect(s?.entries).toBe(2);
    expect(s?.expired).toBe(1);
    expect(s?.bytes).toBeGreaterThan(0);
  });

  test("invalidate drops keys", async () => {
    await store("cbs", "a", 60, 1);
    await store("cbs", "b", 60, 2);
    expect(await invalidate("cbs", "a")).toBe(1);
    expect(await peek("cbs", "a")).toBeUndefined();
    expect(await invalidate("cbs")).toBe(1);
  });

  test("new files carry the application_id stamp", async () => {
    await store("cbs", "a", 60, 1);
    const [row] = await query<{ application_id: number }>("cbs", "PRAGMA application_id");
    expect(row?.application_id).toBe(CACHE_APPLICATION_ID);
  });

  test("prune also runs when the bytes written since the last prune pass 10% of maxMb", async () => {
    setCacheLimits("busy", { maxMb: 0.01 }); // ~10 KB; 10% is ~1 KB
    const value = "y".repeat(500);
    for (let i = 0; i < 60; i++) await store("busy", `k${i}`, 60, value); // ~30 KB within the hour
    const [row] = await query<{ total: number }>("busy", "SELECT SUM(bytes) AS total FROM cache");
    expect(row?.total ?? 0).toBeLessThanOrEqual(0.01 * 1024 * 1024 * 1.1 + 600);
    const [last] = await query<{ key: string }>("busy", "SELECT key FROM cache ORDER BY fetched_at DESC, rowid DESC LIMIT 1");
    expect(last?.key).toBe("k59");
  });

  test("clear does not report a file it could not delete", async () => {
    if (process.getuid?.() === 0) return; // root ignores directory permissions
    await store("cbs", "a", 60, 1);
    closeAll();
    chmodSync(dir, 0o555);
    try {
      expect(await clear("cbs")).toEqual([]);
      expect(existsSync(join(dir, "cbs.db"))).toBe(true);
    } finally {
      chmodSync(dir, 0o755);
    }
    expect(await clear("cbs")).toEqual(["cbs"]);
  });

  test("prune keeps the newest rows within maxMb", async () => {
    setCacheLimits("tiny", { maxMb: 0.001 }); // ~1 KB
    const big = "x".repeat(400);
    for (let i = 0; i < 5; i++) {
      await store("tiny", `k${i}`, 60, big);
      await query("tiny", "DELETE FROM meta"); // force a prune on every write
    }
    const rows = await query<{ key: string }>("tiny", "SELECT key FROM cache ORDER BY fetched_at DESC, rowid DESC");
    expect(rows.length).toBeLessThanOrEqual(2);
    expect(rows[0]?.key).toBe("k4");
  });
});

describe("files that are not ours", () => {
  const NOTES = "my precious notes, not sqlite ".repeat(20);

  async function foreignSqlite(file: string): Promise<void> {
    const db = await openDb(file);
    db.exec("CREATE TABLE p (x TEXT); INSERT INTO p VALUES ('photo')");
    db.close();
  }

  async function inspect(file: string): Promise<{ tables: string; journal: string; appId: number }> {
    const db = await openDb(file);
    try {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all<{ name: string }>();
      return {
        tables: tables.map((t) => t.name).join(","),
        journal: db.prepare("PRAGMA journal_mode").get<{ journal_mode: string }>()?.journal_mode ?? "",
        appId: db.prepare("PRAGMA application_id").get<{ application_id: number }>()?.application_id ?? -1,
      };
    } finally {
      db.close();
    }
  }

  test("stats and clear-all ignore *.db files of unregistered names", async () => {
    writeFileSync(join(dir, "notes.db"), NOTES);
    await foreignSqlite(join(dir, "photos.db"));
    await store("cbs", "a", 60, 1);
    expect((await stats()).map((s) => s.source)).toEqual(["cbs"]);
    expect(await clear()).toEqual(["cbs"]);
    expect(readFileSync(join(dir, "notes.db"), "utf8")).toBe(NOTES);
    expect(await inspect(join(dir, "photos.db"))).toEqual({ tables: "p", journal: "delete", appId: 0 });
  });

  test("a foreign non-SQLite file under a source's name is never rebuilt or deleted", async () => {
    const file = join(dir, "cbs.db");
    writeFileSync(file, NOTES);
    const lines = await captureStderr(async () => {
      setLogLevel("warn");
      expect(await cached("cbs", "k", 60, async () => "fetched")).toBe("fetched");
    });
    setLogLevel("error");
    expect(lines.some((l) => l.includes("not a dutch-data cache file"))).toBe(true);
    expect(await peek("cbs", "k")).toBeUndefined();
    expect(await clear("cbs")).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe(NOTES);
    await expect(query("cbs", "SELECT 1")).rejects.toThrow("not a dutch-data cache file");
  });

  test("a foreign SQLite DB under a source's name is left untouched", async () => {
    const file = join(dir, "cbs.db");
    await foreignSqlite(file);
    expect(await cached("cbs", "k", 60, async () => "fetched")).toBe("fetched");
    expect((await stats())[0]?.entries).toBe(0);
    expect(await clear("cbs")).toEqual([]);
    closeAll();
    expect(await inspect(file)).toEqual({ tables: "p", journal: "delete", appId: 0 });
  });

  test("a legacy cache file (our exact schema, no stamp) is adopted and stamped", async () => {
    const file = join(dir, "cbs.db");
    const db = await openDb(file);
    db.exec("PRAGMA journal_mode = WAL");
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
    const now = Date.now();
    db.prepare("INSERT INTO cache VALUES (?, ?, ?, ?, ?)").run("k", '{"legacy":true}', now, now + 60_000, 15);
    db.close();
    expect(await peek("cbs", "k")).toEqual({ legacy: true });
    closeAll();
    expect((await inspect(file)).appId).toBe(CACHE_APPLICATION_ID);
  });

  test("a SQLite file with a similar but different cache table is not adopted", async () => {
    const file = join(dir, "cbs.db");
    const db = await openDb(file);
    db.exec("CREATE TABLE cache (key TEXT PRIMARY KEY, body TEXT NOT NULL, extra INTEGER)");
    db.close();
    expect(await cached("cbs", "k", 60, async () => 1)).toBe(1);
    expect(await peek("cbs", "k")).toBeUndefined();
    expect(await clear("cbs")).toEqual([]);
    expect(existsSync(file)).toBe(true);
  });
});

/** Run `fn` with process.stderr.write captured; returns the written lines. */
async function captureStderr(fn: () => Promise<void>): Promise<string[]> {
  const original = process.stderr.write.bind(process.stderr);
  const chunks: string[] = [];
  process.stderr.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stderr.write;
  try {
    await fn();
  } finally {
    process.stderr.write = original;
  }
  return chunks.join("").split("\n").filter(Boolean);
}

describe("multi-process", () => {
  test("two processes write the same file without SQLITE_BUSY", async () => {
    const script = join(import.meta.dirname, "fixtures", "cache-writer.ts");
    function run(tag: string): Promise<number> {
      return new Promise((resolve, reject) => {
        const p = spawn(process.execPath, [script, tag], { env: { ...process.env, CACHE_DIR: dir }, stdio: ["ignore", "ignore", "pipe"] });
        let err = "";
        p.stderr.on("data", (d) => (err += d));
        p.on("error", reject);
        p.on("close", (code) => (code === 0 ? resolve(code) : reject(new Error(`writer ${tag} exited ${code}: ${err}`))));
      });
    }
    await Promise.all([run("a"), run("b")]);
    const [row] = await query<{ n: number }>("shared", "SELECT COUNT(*) AS n FROM cache");
    expect(row?.n).toBe(400);
  });
});
