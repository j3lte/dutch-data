import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context, Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { AppConfig } from "../../src/core/config.ts";
import { CACHE_APPLICATION_ID, CACHE_SCHEMA_VERSION, CacheStore, cacheStoreLayer, type NewRow, PLANNED_SQL } from "../../src/core/cache/store.ts";
import { DbOpenError, SqliteFiles } from "../../src/core/db.ts";
import { loggerLayer } from "../../src/core/log.ts";
import { openDb, type SqliteDb, type SqliteStatement } from "../../src/db/index.ts";
import { V020Cache } from "../fixtures/cache-v020.ts";
import { runTest, world } from "../support/effect.ts";

type Store = Context.Service.Shape<typeof CacheStore>;
const HOUR = 3_600_000;

function row(key: string, body: string, o: Partial<NewRow> = {}): NewRow {
  const now = Date.now();
  return { key, body, fetchedAt: now, freshUntil: now + HOUR, staleUntil: now + 2 * HOUR, ...o };
}

/** A separate store instance (own handles, own state), closed when `f` ends: stands for another process. */
function withStore<A, E>(f: (s: Store) => Effect.Effect<A, E>): Effect.Effect<A, E, SqliteFiles | AppConfig> {
  return Effect.scoped(
    Effect.gen(function* () {
      const ctx = yield* Layer.build(Layer.fresh(cacheStoreLayer));
      return yield* f(Context.get(ctx, CacheStore));
    }),
  );
}

function capture(lines: string[]): Layer.Layer<never> {
  return loggerLayer("debug", (l) => lines.push(l));
}

async function header(file: string): Promise<{ appId: number; version: number; tables: string[] }> {
  const db = await openDb(file);
  try {
    return {
      appId: db.prepare("PRAGMA application_id").get<{ application_id: number }>()?.application_id ?? -1,
      version: db.prepare("PRAGMA user_version").get<{ user_version: number }>()?.user_version ?? -1,
      tables: db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all<{ name: string }>()
        .map((t) => t.name),
    };
  } finally {
    db.close();
  }
}

async function foreignSqlite(file: string): Promise<void> {
  const db = await openDb(file);
  db.exec("CREATE TABLE p (x TEXT); INSERT INTO p VALUES ('photo')");
  db.close();
}

const INDEX_APP_ID = 0x64647769;

async function stampedSqlite(file: string, appId: number): Promise<void> {
  const db = await openDb(file);
  db.exec(`PRAGMA application_id = ${appId}; CREATE TABLE t (x TEXT)`);
  db.close();
}

function tkFile(): string {
  return join(world().cacheDir, "tk.db");
}

describe("CacheStore basics", () => {
  test("put/get round-trip; stats counts entries and bytes", () =>
    runTest(
      Effect.gen(function* () {
        const store = yield* CacheStore;
        yield* store.put("tk", row("a", '{"x":1}'));
        yield* store.put("tk", row("b", '{"y":22}'));
        const got = yield* store.get("tk", "a");
        expect(got?.read()).toBe('{"x":1}');
        expect(got?.key).toBe("a");
        expect(yield* store.get("tk", "missing")).toBeUndefined();
        const [s] = yield* store.stats("tk");
        expect(s?.source).toBe("tk");
        expect(s?.entries).toBe(2);
        expect(s?.bodyBytes).toBe(7 + 8);
        expect(s?.staleUsable).toBe(0);
        expect(s?.maxMb).toBe(50);
      }),
    ));

  test("an encode failure skips the put: no defect, nothing stored", () =>
    runTest(
      Effect.gen(function* () {
        const store = yield* CacheStore;
        // the codec's zlib calls cannot be stubbed on the ES namespace; a body that throws when read fails the same step
        const broken = { ...row("big", "x") };
        Object.defineProperty(broken, "body", {
          get(): string {
            throw new Error("out of memory");
          },
        });
        const lines: string[] = [];
        yield* store.put("tk", broken).pipe(Effect.provide(capture(lines)));
        // the warning carries the thrown error's own message, not just "An error occurred in Effect.try"
        expect(lines.join("\n")).toContain("could not be encoded");
        expect(lines.join("\n")).toContain("out of memory");
        expect(yield* store.get("tk", "big")).toBeUndefined();
        const [s] = yield* store.stats("tk");
        expect(s?.entries ?? 0).toBe(0);
        yield* store.put("tk", row("small", "1"));
        expect((yield* store.get("tk", "small"))?.read()).toBe("1");
      }),
    ));

  test("a put while the file cannot be opened (retry window) does not encode the row", () =>
    runTest(
      Effect.gen(function* () {
        const cfg = yield* AppConfig;
        // a file where the cache directory should be: mkdir fails, the handle is unusable for RETRY_OPEN_MS
        const blocked = join(world().cacheDir, "blocked");
        writeFileSync(blocked, "not a directory");
        const ctx = yield* Layer.build(Layer.fresh(cacheStoreLayer).pipe(Layer.provide(Layer.succeed(AppConfig, { ...cfg, cacheDir: blocked }))));
        const store = Context.get(ctx, CacheStore);
        const lines: string[] = [];
        // a body that throws when it is read stands in for the compression: it only runs when the row is encoded
        let encoded = 0;
        const probe = { ...row("k", "x") };
        Object.defineProperty(probe, "body", {
          get(): string {
            encoded++;
            return "x";
          },
        });
        yield* Effect.gen(function* () {
          expect(yield* store.get("tk", "k")).toBeUndefined(); // the open fails and starts the retry window
          yield* store.put("tk", probe);
          expect(encoded).toBe(0);
        }).pipe(Effect.provide(capture(lines)));
        expect(lines.join("\n")).toContain("cache unavailable");
      }),
    ));

  test("get skips rows past stale_until; stats counts stale-usable rows", () =>
    runTest(
      Effect.gen(function* () {
        const store = yield* CacheStore;
        const now = Date.now();
        yield* store.put("tk", row("stale", "1", { freshUntil: now - 1, staleUntil: now + HOUR }));
        yield* store.put("tk", row("dead", "2", { freshUntil: now - 2, staleUntil: now - 1 }));
        expect((yield* store.get("tk", "stale"))?.read()).toBe("1");
        expect(yield* store.get("tk", "dead")).toBeUndefined();
        const [s] = yield* store.stats("tk");
        expect(s?.staleUsable).toBe(1);
      }),
    ));

  test("invalidate drops one key", () =>
    runTest(
      Effect.gen(function* () {
        const store = yield* CacheStore;
        yield* store.put("tk", row("a", "1"));
        yield* store.put("tk", row("b", "2"));
        yield* store.invalidate("tk", "a");
        expect(yield* store.get("tk", "a")).toBeUndefined();
        expect((yield* store.get("tk", "b"))?.read()).toBe("2");
      }),
    ));

  test('clear("tk") removes tk.db, -wal and -shm only', () =>
    runTest(
      Effect.gen(function* () {
        const store = yield* CacheStore;
        const dir = world().cacheDir;
        yield* store.put("tk", row("a", "1"));
        yield* store.put("cbs", row("a", "1"));
        writeFileSync(join(dir, "tk.txt"), "keep");
        expect(existsSync(join(dir, "tk.db-wal"))).toBe(true);
        expect(yield* store.clear("tk")).toEqual(["tk"]);
        expect(readdirSync(dir).sort()).toEqual(["cbs.db", "cbs.db-shm", "cbs.db-wal", "tk.txt"]);
        // the handle was closed: the next put opens a fresh file
        yield* store.put("tk", row("b", "2"));
        expect((yield* store.get("tk", "b"))?.read()).toBe("2");
      }),
    ));

  test("clear also removes a source's extra files (with -wal/-shm) stamped with their application id, nothing else", () =>
    runTest(
      Effect.gen(function* () {
        const store = yield* CacheStore;
        const dir = world().cacheDir;
        const extraFiles = [
          { file: "wetten-index.db", applicationId: INDEX_APP_ID },
          { file: "wetten-other.db", applicationId: INDEX_APP_ID },
        ];
        yield* store.setLimits("wetten", { maxMb: 50, extraFiles });
        yield* store.put("wetten", row("a", "1"));
        yield* store.put("cbs", row("a", "1"));
        yield* Effect.promise(() => stampedSqlite(join(dir, "wetten-index.db"), INDEX_APP_ID));
        writeFileSync(join(dir, "wetten-index.db-wal"), "");
        writeFileSync(join(dir, "wetten-index.db-shm"), "");
        // a file under an extra name that is not ours stays
        yield* Effect.promise(() => foreignSqlite(join(dir, "wetten-other.db")));
        writeFileSync(join(dir, "wetten-index.txt"), "keep");
        expect(yield* store.clear("wetten")).toEqual(["wetten"]);
        expect(readdirSync(dir).sort()).toEqual(["cbs.db", "cbs.db-shm", "cbs.db-wal", "wetten-index.txt", "wetten-other.db"]);
      }),
    ));

  test("clear removes an extra file even when the source's own cache file is missing", () =>
    runTest(
      Effect.gen(function* () {
        const store = yield* CacheStore;
        const dir = world().cacheDir;
        yield* store.setLimits("wetten", { maxMb: 50, extraFiles: [{ file: "wetten-index.db", applicationId: INDEX_APP_ID }] });
        yield* Effect.promise(() => stampedSqlite(join(dir, "wetten-index.db"), INDEX_APP_ID));
        expect(yield* store.clear()).toEqual(["wetten"]);
        expect(readdirSync(dir)).toEqual([]);
      }),
    ));

  test("an extra file name with a path in it is refused", () =>
    runTest(
      Effect.gen(function* () {
        const store = yield* CacheStore;
        const exit = yield* Effect.exit(store.setLimits("wetten", { maxMb: 50, extraFiles: [{ file: "../x.db", applicationId: INDEX_APP_ID }] }));
        expect(exit._tag).toBe("Failure");
      }),
    ));

  test("query runs SQL on the source's file; a bad statement is a ToolInputError", () =>
    runTest(
      Effect.gen(function* () {
        const store = yield* CacheStore;
        yield* store.put("tk", row("a", '{"n":5}'));
        expect(yield* store.query("tk", "SELECT json_extract(body, '$.n') AS n FROM entries")).toEqual([{ n: 5 }]);
        const err = yield* Effect.flip(store.query("tk", "SELECT nope FROM nowhere"));
        expect(err._tag).toBe("ToolInputError");
      }),
    ));

  test("query prints a BLOB as its size", () =>
    runTest(
      Effect.gen(function* () {
        const store = yield* CacheStore;
        yield* store.put("tk", row("a", JSON.stringify({ v: "y".repeat(10_000) })));
        const rows = yield* store.query("tk", "SELECT body, codec, bytes FROM entries");
        expect(rows).toEqual([{ body: `<blob ${(rows[0] as { bytes: number }).bytes} bytes>`, codec: expect.not.stringMatching(/^none$/), bytes: expect.any(Number) }]);
      }),
    ));

  test("cache disabled: get/put do nothing and create no file", () =>
    runTest(
      Effect.gen(function* () {
        const store = yield* CacheStore;
        yield* store.put("tk", row("a", "1"));
        expect(yield* store.get("tk", "a")).toBeUndefined();
        expect(readdirSync(world().cacheDir)).toEqual([]);
      }),
      { env: { CACHE_DISABLED: "1" } },
    ));
});

describe("ownership", () => {
  test("a foreign SQLite file is refused: get is undefined, the file is untouched", () =>
    runTest(
      Effect.gen(function* () {
        yield* Effect.promise(() => foreignSqlite(tkFile()));
        const before = readFileSync(tkFile());
        const store = yield* CacheStore;
        yield* store.put("tk", row("a", "1"));
        expect(yield* store.get("tk", "a")).toBeUndefined();
        expect(yield* store.clear("tk")).toEqual([]);
        const err = yield* Effect.flip(store.query("tk", "SELECT 1"));
        expect(err.message).toContain("not a dutch-data cache file");
        expect(readFileSync(tkFile()).equals(before)).toBe(true);
      }),
    ));

  test("a foreign non-SQLite file is refused and kept", () =>
    runTest(
      Effect.gen(function* () {
        writeFileSync(tkFile(), "my notes ".repeat(50));
        const store = yield* CacheStore;
        yield* store.put("tk", row("a", "1"));
        expect(yield* store.get("tk", "a")).toBeUndefined();
        expect(readFileSync(tkFile(), "utf8")).toBe("my notes ".repeat(50));
      }),
    ));

  test("an unstamped 0.1 file (exact cache + meta schema) is adopted, stamped and reset", () =>
    runTest(
      Effect.gen(function* () {
        const file = tkFile();
        yield* Effect.promise(async () => {
          const v = new V020Cache(file);
          await v.openPrune(true); // 0.1 wrote no stamp
          await v.put("k", '{"legacy":true}', 60_000);
          v.close();
        });
        expect((yield* Effect.promise(() => header(file))).appId).toBe(0);
        const store = yield* CacheStore;
        yield* store.put("tk", row("a", "1"));
        expect((yield* store.get("tk", "a"))?.read()).toBe("1");
        const h = yield* Effect.promise(() => header(file));
        expect(h.appId).toBe(CACHE_APPLICATION_ID);
        expect(h.version).toBe(CACHE_SCHEMA_VERSION);
        expect(h.tables).not.toContain("cache");
      }),
    ));

  test("a damaged file of ours (stamped) is rebuilt", () =>
    runTest(
      Effect.gen(function* () {
        const file = tkFile();
        yield* withStore((s) => s.put("tk", row("old", "x".repeat(10_000))));
        const bytes = readFileSync(file);
        expect(bytes.readUInt32BE(68)).toBe(CACHE_APPLICATION_ID);
        // keep the 100-byte header (and its stamp), wreck the schema page behind it
        bytes.fill(0xa5, 100, Math.min(bytes.length, 4096));
        writeFileSync(file, bytes);
        const store = yield* CacheStore;
        yield* store.put("tk", row("k", "ok"));
        expect((yield* store.get("tk", "k"))?.read()).toBe("ok");
      }),
    ));
});

describe("prune", () => {
  test("rows past stale_until go first, then the oldest until under maxMb", () =>
    runTest(
      Effect.gen(function* () {
        const store = yield* CacheStore;
        yield* store.setLimits("tk", { maxMb: 0.001 }); // 1048 bytes
        const now = Date.now();
        const body = "x".repeat(300);
        yield* store.put("tk", row("old1", body, { fetchedAt: now - 5000 }));
        yield* store.put("tk", row("old2", body, { fetchedAt: now - 4000 }));
        yield* store.put("tk", row("old3", body, { fetchedAt: now - 3000 }));
        // newest by fetched_at, but past its fallback limit: it goes, the older rows stay (900 bytes fit)
        yield* store.put("tk", row("dead", body, { fetchedAt: now, freshUntil: now - 2, staleUntil: now - 1 }));
        const keys = yield* store.query("tk", "SELECT key FROM entries ORDER BY key");
        expect(keys).toEqual([{ key: "old1" }, { key: "old2" }, { key: "old3" }]);
        // one more row: 1200 bytes, the oldest goes
        yield* store.put("tk", row("new", body, { fetchedAt: now - 1000 }));
        const after = yield* store.query("tk", "SELECT key FROM entries ORDER BY key");
        expect(after).toEqual([{ key: "new" }, { key: "old2" }, { key: "old3" }]);
      }),
    ));

  test("a prune logs how many rows went as dead and for the budget", () =>
    runTest(
      Effect.gen(function* () {
        const store = yield* CacheStore;
        yield* store.setLimits("tk", { maxMb: 0.001 });
        const now = Date.now();
        const body = "x".repeat(300);
        const lines: string[] = [];
        yield* Effect.gen(function* () {
          yield* store.put("tk", row("old1", body, { fetchedAt: now - 5000 }));
          yield* store.put("tk", row("old2", body, { fetchedAt: now - 4000 }));
          yield* store.put("tk", row("old3", body, { fetchedAt: now - 3000 }));
          yield* store.put("tk", row("dead", body, { fetchedAt: now, freshUntil: now - 2, staleUntil: now - 1 }));
          yield* store.put("tk", row("new", body, { fetchedAt: now - 1000 }));
        }).pipe(Effect.provide(capture(lines)));
        const pruned = lines.filter((l) => l.includes(" cache pruned"));
        expect(pruned).toHaveLength(5);
        expect(pruned.every((l) => l.includes("source=tk") && l.includes("maxMb=0.001"))).toBe(true);
        expect(pruned[3]).toContain("dead=1 overBudget=0");
        expect(pruned[4]).toContain("dead=0 overBudget=1");
      }),
    ));

  test("a put that does not prune logs no prune line", () =>
    runTest(
      Effect.gen(function* () {
        const store = yield* CacheStore;
        yield* store.put("tk", row("first", "1")); // the first put of a file prunes and stamps it
        const lines: string[] = [];
        yield* store.put("tk", row("second", "2")).pipe(Effect.provide(capture(lines)));
        expect(lines.filter((l) => l.includes("cache pruned"))).toEqual([]);
      }),
    ));

  test("prune evicts fallback-only rows before fresh rows", () =>
    runTest(
      Effect.gen(function* () {
        const store = yield* CacheStore;
        yield* store.setLimits("tk", { maxMb: 0.001 }); // 1048 bytes
        const now = Date.now();
        const body = "x".repeat(300);
        // A: fresh for a long time, fetched first. B, C: past fresh_until, still a fallback.
        yield* store.put("tk", row("A", body, { fetchedAt: now - 5000, freshUntil: now + 10 * HOUR, staleUntil: now + 20 * HOUR }));
        yield* store.put("tk", row("B", body, { fetchedAt: now - 3000, freshUntil: now - 10, staleUntil: now + HOUR }));
        yield* store.put("tk", row("C", body, { fetchedAt: now - 2000, freshUntil: now - 10, staleUntil: now + HOUR }));
        yield* store.put("tk", row("D", body, { fetchedAt: now - 1000 }));
        const keys = yield* store.query("tk", "SELECT key FROM entries ORDER BY key");
        expect(keys).toEqual([{ key: "A" }, { key: "C" }, { key: "D" }]);
      }),
    ));

  test("among fresh rows the soonest fresh_until goes first", () =>
    runTest(
      Effect.gen(function* () {
        const store = yield* CacheStore;
        yield* store.setLimits("tk", { maxMb: 0.001 });
        const now = Date.now();
        const body = "x".repeat(300);
        // fetched order is the reverse of the fresh_until order, so fetched_at would pick another victim
        yield* store.put("tk", row("soon", body, { fetchedAt: now - 1000, freshUntil: now + HOUR, staleUntil: now + 5 * HOUR }));
        yield* store.put("tk", row("mid", body, { fetchedAt: now - 5000, freshUntil: now + 2 * HOUR, staleUntil: now + 5 * HOUR }));
        yield* store.put("tk", row("late", body, { fetchedAt: now - 4000, freshUntil: now + 3 * HOUR, staleUntil: now + 5 * HOUR }));
        yield* store.put("tk", row("last", body, { fetchedAt: now - 3000, freshUntil: now + 4 * HOUR, staleUntil: now + 5 * HOUR }));
        const keys = yield* store.query("tk", "SELECT key FROM entries ORDER BY key");
        expect(keys).toEqual([{ key: "last" }, { key: "late" }, { key: "mid" }]);
      }),
    ));

  test("opening a file deletes rows past stale_until once, without a put", () =>
    runTest(
      Effect.gen(function* () {
        const now = Date.now();
        yield* withStore((s) =>
          Effect.gen(function* () {
            yield* s.put("tk", row("live", "1")); // the first put prunes and stamps the file: later puts don't prune
            yield* s.put("tk", row("dead1", "2", { freshUntil: now - 2, staleUntil: now - 1 }));
            yield* s.put("tk", row("dead2", "3", { freshUntil: now - 2, staleUntil: now - 1 }));
            expect(yield* s.query("tk", "SELECT key FROM entries ORDER BY key")).toHaveLength(3);
          }),
        );
        const keys = yield* withStore((s) => s.query("tk", "SELECT key FROM entries ORDER BY key"));
        expect(keys).toEqual([{ key: "live" }]);
      }),
    ));

  test("a single body larger than maxMb is not stored and drops the older value", () =>
    runTest(
      Effect.gen(function* () {
        const store = yield* CacheStore;
        yield* store.put("tk", row("big", "small"));
        yield* store.setLimits("tk", { maxMb: 0.001 });
        yield* store.put("tk", row("big", "x".repeat(2000)));
        expect(yield* store.get("tk", "big")).toBeUndefined();
      }),
    ));

  test("maxMb counts the stored size: a body above it as text is kept when it compresses below it", () =>
    runTest(
      Effect.gen(function* () {
        const store = yield* CacheStore;
        yield* store.setLimits("tk", { maxMb: 0.01 });
        const body = JSON.stringify({ rows: "x".repeat(100_000) });
        yield* store.put("tk", row("zip", body));
        expect((yield* store.get("tk", "zip"))?.read()).toBe(body);
        const [s] = yield* store.stats("tk");
        expect(s?.bodyBytes).toBeLessThan(10_000);
      }),
    ));

  test("a compressed row reads back through read()", () =>
    runTest(
      Effect.gen(function* () {
        const store = yield* CacheStore;
        yield* store.put("tk", row("a", "5".repeat(10_000)));
        const got = yield* store.get("tk", "a");
        expect(got?.read()).toBe("5".repeat(10_000));
      }),
    ));

  test("0.2.x cache rows: expired ones go, the rest count against maxMb (oldest across both tables)", () =>
    runTest(
      Effect.gen(function* () {
        const now = Date.now();
        yield* withStore((s) => s.put("tk", row("seed", "1")));
        yield* Effect.promise(async () => {
          const v = new V020Cache(tkFile());
          await v.openPrune();
          await v.put("v-expired", "y".repeat(300), 1, now - 10_000);
          await v.put("v-oldest", "y".repeat(300), HOUR, now - 9000);
          v.close();
        });
        const store = yield* CacheStore;
        yield* store.invalidate("tk", "seed");
        yield* store.setLimits("tk", { maxMb: 0.001 });
        const body = "x".repeat(300);
        yield* store.put("tk", row("e1", body, { fetchedAt: now - 5000 }));
        yield* store.put("tk", row("e2", body, { fetchedAt: now - 4000 }));
        yield* store.put("tk", row("e3", body, { fetchedAt: now - 3000 }));
        expect(yield* store.query("tk", "SELECT key FROM cache")).toEqual([]);
        expect(yield* store.query("tk", "SELECT key FROM entries ORDER BY key")).toEqual([{ key: "e1" }, { key: "e2" }, { key: "e3" }]);
      }),
    ));
});

describe("versioning", () => {
  test("a 0.2.x file (user_version 0) is deleted and recreated at the current version, logged as cache reset", () => {
    const lines: string[] = [];
    return runTest(
      Effect.gen(function* () {
        const file = tkFile();
        yield* Effect.promise(async () => {
          const v = new V020Cache(file);
          await v.openPrune(false);
          await v.put("k", '"old"', HOUR);
          v.close();
        });
        const before = yield* Effect.promise(() => header(file));
        expect(before).toMatchObject({ appId: CACHE_APPLICATION_ID, version: 0 });
        const store = yield* CacheStore;
        expect(yield* store.get("tk", "k")).toBeUndefined();
        const h = yield* Effect.promise(() => header(file));
        expect(h.version).toBe(CACHE_SCHEMA_VERSION);
        expect(h.tables).toEqual(["entries", "meta"]);
        const reset = lines.find((l) => l.includes("cache reset"));
        expect(reset).toContain(" INFO ");
        expect(reset).toContain("source=tk");
        expect(reset).toContain("from=0");
        expect(reset).toContain(`to=${CACHE_SCHEMA_VERSION}`);
      }).pipe(Effect.provide(capture(lines))),
    );
  });

  test("a schema 2 file (entries with a TEXT body, no codec) is reset and works at the current version", () =>
    runTest(
      Effect.gen(function* () {
        const file = tkFile();
        yield* Effect.promise(async () => {
          const db = await openDb(file);
          db.exec(`PRAGMA application_id = ${CACHE_APPLICATION_ID}; PRAGMA user_version = 2;
            CREATE TABLE entries (key TEXT PRIMARY KEY, body TEXT NOT NULL, fetched_at INTEGER NOT NULL,
              fresh_until INTEGER NOT NULL, stale_until INTEGER NOT NULL, bytes INTEGER NOT NULL);
            CREATE TABLE meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
            INSERT INTO entries VALUES ('a', '1', 1, 9999999999999, 9999999999999, 1)`);
          db.close();
        });
        const store = yield* CacheStore;
        expect(yield* store.get("tk", "a")).toBeUndefined();
        yield* store.put("tk", row("a", "2"));
        expect((yield* store.get("tk", "a"))?.read()).toBe("2");
        expect((yield* Effect.promise(() => header(file))).version).toBe(CACHE_SCHEMA_VERSION);
      }),
    ));

  test("a file at a newer user_version is reset too", () =>
    runTest(
      Effect.gen(function* () {
        const file = tkFile();
        yield* withStore((s) => s.put("tk", row("a", "1")));
        yield* Effect.promise(async () => {
          const db = await openDb(file);
          db.exec(`PRAGMA user_version = ${CACHE_SCHEMA_VERSION + 1}`);
          db.close();
        });
        const store = yield* CacheStore;
        expect(yield* store.get("tk", "a")).toBeUndefined();
        expect((yield* Effect.promise(() => header(file))).version).toBe(CACHE_SCHEMA_VERSION);
      }),
    ));

  test("a file at the current version keeps its rows", () =>
    runTest(
      Effect.gen(function* () {
        yield* withStore((s) => s.put("tk", row("a", "1")));
        const store = yield* CacheStore;
        expect((yield* store.get("tk", "a"))?.read()).toBe("1");
      }),
    ));

  test("a foreign file (no stamp, other tables) is never reset", () =>
    runTest(
      Effect.gen(function* () {
        yield* Effect.promise(() => foreignSqlite(tkFile()));
        const store = yield* CacheStore;
        expect(yield* store.get("tk", "a")).toBeUndefined();
        expect(yield* Effect.promise(() => header(tkFile()))).toEqual({ appId: 0, version: 0, tables: ["p"] });
      }),
    ));
});

describe("indexes", () => {
  /** The schema of releases that only had `entries_stale`, as they run it on every open. */
  const OLD_SCHEMA = `
    CREATE TABLE IF NOT EXISTS entries (key TEXT PRIMARY KEY, body BLOB NOT NULL, kind TEXT NOT NULL, codec TEXT NOT NULL,
      raw_bytes INTEGER NOT NULL, fetched_at INTEGER NOT NULL, fresh_until INTEGER NOT NULL, stale_until INTEGER NOT NULL,
      bytes INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS entries_stale ON entries(stale_until);
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
  `;

  async function withDb<T>(f: (db: SqliteDb) => T): Promise<T> {
    const db = await openDb(tkFile());
    try {
      return f(db);
    } finally {
      db.close();
    }
  }

  function indexes(db: SqliteDb): string[] {
    return db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'entries' AND sql IS NOT NULL ORDER BY name")
      .all<{ name: string }>()
      .map((i) => i.name);
  }

  function plan(db: SqliteDb, sql: string): string {
    const marks = sql.split("?").length - 1;
    return db
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all<{ detail: string }>(...Array<number>(marks).fill(0))
      .map((r) => r.detail)
      .join("; ");
  }

  test("stats and the prune scan read only the index, the expiry delete searches it", () =>
    runTest(
      Effect.gen(function* () {
        yield* (yield* CacheStore).put("tk", row("a", "1"));
        const plans = yield* Effect.promise(() => withDb((db) => [plan(db, PLANNED_SQL.stats), plan(db, PLANNED_SQL.sized), plan(db, PLANNED_SQL.dead)]));
        expect(plans).toEqual([
          "SCAN entries USING COVERING INDEX entries_sized",
          "SCAN entries USING COVERING INDEX entries_sized",
          "SEARCH entries USING INDEX entries_sized (stale_until<?)",
        ]);
      }),
    ));

  test("a file with the old index keeps its rows and swaps it for the new one; an older release can still use it", () =>
    runTest(
      Effect.gen(function* () {
        const now = Date.now();
        const oldPut = (db: SqliteDb, key: string): void => {
          db.exec(OLD_SCHEMA);
          db.prepare("INSERT OR REPLACE INTO entries VALUES (?, '1', 'json', 'none', 1, ?, ?, ?, 1)").run(key, now, now + HOUR, now + HOUR);
        };
        yield* Effect.promise(() =>
          withDb((db) => {
            db.exec(`PRAGMA application_id = ${CACHE_APPLICATION_ID}; PRAGMA user_version = ${CACHE_SCHEMA_VERSION}`);
            oldPut(db, "old");
          }),
        );
        yield* withStore((s) =>
          Effect.gen(function* () {
            expect((yield* s.get("tk", "old"))?.read()).toBe("1");
          }),
        );
        expect(yield* Effect.promise(() => withDb(indexes))).toEqual(["entries_sized"]);
        // the older release opens the file again: its schema puts its own index back, and its statements work
        const both = yield* Effect.promise(() =>
          withDb((db) => {
            oldPut(db, "again");
            db.prepare("DELETE FROM entries WHERE stale_until <= ?").run(now);
            return indexes(db);
          }),
        );
        expect(both).toEqual(["entries_sized", "entries_stale"]);
        yield* withStore((s) =>
          Effect.gen(function* () {
            expect((yield* s.get("tk", "old"))?.read()).toBe("1");
            expect((yield* s.get("tk", "again"))?.read()).toBe("1");
          }),
        );
        expect(yield* Effect.promise(() => withDb(indexes))).toEqual(["entries_sized"]);
      }),
    ));
});

describe("coexistence with 0.2.x", () => {
  test("0.2.x never sees entries rows; the new store never returns cache rows; both keep working", () =>
    runTest(
      Effect.gen(function* () {
        const store = yield* CacheStore;
        const now = Date.now();
        yield* store.put("tk", row("k", '"new"', { fetchedAt: now - 10, freshUntil: now - 1, staleUntil: now + HOUR }));
        const v = new V020Cache(tkFile());
        yield* Effect.promise(() => v.openPrune());
        expect(yield* Effect.promise(() => v.get("k"))).toBeUndefined();
        yield* Effect.promise(() => v.put("k2", '"from 0.2"', HOUR));
        yield* Effect.promise(() => v.put("k", '"0.2 k"', HOUR));
        expect(yield* Effect.promise(() => v.get("k2"))).toBe('"from 0.2"');
        v.close();
        expect((yield* store.get("tk", "k"))?.read()).toBe('"new"');
        expect(yield* store.get("tk", "k2")).toBeUndefined();
        expect((yield* Effect.promise(() => header(tkFile()))).version).toBe(CACHE_SCHEMA_VERSION);
      }),
    ));
});

describe("two instances on one dir (Review Focus 5)", () => {
  test("50 interleaved put/get each: no failures, every key readable from both", () =>
    runTest(
      Effect.gen(function* () {
        const a = Context.get(yield* Layer.build(Layer.fresh(cacheStoreLayer)), CacheStore);
        const b = Context.get(yield* Layer.build(Layer.fresh(cacheStoreLayer)), CacheStore);
        const ids = Array.from({ length: 50 }, (_, i) => i);
        function work(s: Store, tag: string, i: number) {
          return Effect.gen(function* () {
            yield* s.put("tk", row(`${tag}-${i}`, JSON.stringify({ tag, i })));
            return (yield* s.get("tk", `${tag}-${i}`))?.read();
          });
        }
        const results = yield* Effect.all(
          [...ids.map((i) => work(a, "a", i)), ...ids.map((i) => work(b, "b", i))],
          { concurrency: "unbounded" },
        );
        expect(results.every((r) => r !== undefined)).toBe(true);
        for (const s of [a, b]) {
          for (const tag of ["a", "b"]) {
            for (const i of ids) expect((yield* s.get("tk", `${tag}-${i}`))?.read()).toBe(JSON.stringify({ tag, i }));
          }
        }
      }),
    ));
});

describe("two processes on one file (Review Focus 5, spawned)", () => {
  test("each writes 200 rows to one cache file: no lock errors, all 400 rows there", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dutch-data-procs-"));
    const script = join(import.meta.dir, "..", "fixtures", "cache-writer.ts");
    function run(tag: string): Promise<string> {
      return new Promise((resolve, reject) => {
        const base: Record<string, string | undefined> = { ...process.env };
        delete base.LOG_LEVEL;
        const p = spawn(process.execPath, [script, tag], { env: { ...base, CACHE_DIR: dir }, stdio: ["ignore", "ignore", "pipe"] });
        let err = "";
        p.stderr.on("data", (d: Buffer) => (err += d.toString()));
        p.on("error", reject);
        p.on("close", (code) => (code === 0 ? resolve(err) : reject(new Error(`writer ${tag} exited ${code}: ${err}`))));
      });
    }
    try {
      const stderr = await Promise.all([run("a"), run("b")]);
      expect(stderr.join("")).toBe("");
      const db = await openDb(join(dir, "shared.db"));
      try {
        expect(db.prepare("SELECT COUNT(*) AS n FROM entries").get<{ n: number }>()?.n).toBe(400);
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});

describe("SQLITE_BUSY: retried asynchronously, never a long synchronous busy wait", () => {
  interface BusyState {
    /** Reads and writes of `entries` still to fail with SQLITE_BUSY. */
    busyLeft: number;
    /** Every busy_timeout pragma the store set. */
    pragmas: string[];
    /** Statements that fail; default: row reads and writes of `entries`. */
    match?: RegExp;
  }

  const ROW_SQL = /^(SELECT key, body|INSERT OR REPLACE INTO entries)/;

  function busyError(): Error {
    return Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY", errno: 5 });
  }

  /** The real file, but its row reads and writes fail SQLITE_BUSY while `busyLeft` lasts. */
  function busyDb(db: SqliteDb, state: BusyState): SqliteDb {
    function check(sql: string): void {
      if ((state.match ?? ROW_SQL).test(sql) && state.busyLeft > 0) {
        state.busyLeft--;
        throw busyError();
      }
    }
    return {
      exec(sql) {
        if (sql.includes("busy_timeout")) state.pragmas.push(sql);
        db.exec(sql);
      },
      prepare(sql) {
        const s = db.prepare(sql);
        return {
          get: (...p) => (check(sql), s.get(...p)),
          all: (...p) => s.all(...p),
          run: (...p) => (check(sql), s.run(...p)),
        } as SqliteStatement;
      },
      close: () => db.close(),
    };
  }

  function withBusyStore<A, E>(state: BusyState, f: (s: Store) => Effect.Effect<A, E>): Effect.Effect<A, E, SqliteFiles | AppConfig> {
    const files = Layer.effect(
      SqliteFiles,
      Effect.gen(function* () {
        const real = yield* SqliteFiles;
        return SqliteFiles.of({ open: (file) => real.open(file).pipe(Effect.map((db) => busyDb(db, state))) });
      }),
    );
    return Effect.scoped(
      Effect.gen(function* () {
        const ctx = yield* Layer.build(Layer.fresh(cacheStoreLayer).pipe(Layer.provide(files)));
        return yield* f(Context.get(ctx, CacheStore));
      }),
    );
  }

  function settle(): Effect.Effect<void> {
    return Effect.gen(function* () {
      for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
    });
  }

  test("busy 3 times, then the put lands: the call waits on Effect.sleep, not in SQLite", () =>
    runTest(
      Effect.gen(function* () {
        const state: BusyState = { busyLeft: 0, pragmas: [] };
        yield* withBusyStore(state, (store) =>
          Effect.gen(function* () {
            yield* store.get("tk", "warm-up");
            state.busyLeft = 3;
            const put = yield* Effect.forkChild(store.put("tk", row("a", "1")));
            yield* settle();
            // still waiting: the backoff is a sleep on the (test) clock, the event loop is free
            expect(put.pollUnsafe()).toBeUndefined();
            yield* TestClock.adjust("5 seconds");
            yield* Fiber.join(put);
            expect(state.busyLeft).toBe(0);
            expect((yield* store.get("tk", "a"))?.read()).toBe("1");
          }),
        );
        expect(state.pragmas.length).toBeGreaterThan(0);
        for (const p of state.pragmas) expect(Number(/= (\d+)/.exec(p)?.[1])).toBeLessThanOrEqual(50);
      }),
      { clock: "test" },
    ));

  test("dropDeadRows meets SQLITE_BUSY on open: the open still succeeds, nothing escapes, the dead row waits for a prune", () =>
    runTest(
      Effect.gen(function* () {
        // A real write lock from a second connection cannot reach this branch: setup()'s own BEGIN IMMEDIATE (schema
        // and version) is busy first and the open is retried. So the DELETE of dead rows alone is made busy.
        const now = Date.now();
        yield* withStore((s) =>
          Effect.gen(function* () {
            // the first put of a file prunes (and would drop the dead row): the dead row goes in second
            yield* s.put("tk", row("live", "2"));
            yield* s.put("tk", row("dead", "1", { freshUntil: now - 2, staleUntil: now - 1 }));
          }),
        );
        const state: BusyState = { busyLeft: 1, pragmas: [], match: /^DELETE FROM entries WHERE stale_until/ };
        yield* withBusyStore(state, (store) =>
          Effect.gen(function* () {
            expect((yield* store.get("tk", "live"))?.read()).toBe("2");
            expect(state.busyLeft).toBe(0);
            const left = (yield* store.query("tk", "SELECT key FROM entries ORDER BY key").pipe(Effect.orDie)) as { key: string }[];
            expect(left.map((r) => r.key)).toEqual(["dead", "live"]);
          }),
        );
        // the next open (no busy) drops it
        yield* withStore((s) =>
          Effect.gen(function* () {
            yield* s.get("tk", "live");
            const left = (yield* s.query("tk", "SELECT key FROM entries").pipe(Effect.orDie)) as { key: string }[];
            expect(left.map((r) => r.key)).toEqual(["live"]);
          }),
        );
      }),
    ));

  test("busy for longer than the budget: get is undefined, put a no-op, both within ~5 s", () =>
    runTest(
      Effect.gen(function* () {
        const state: BusyState = { busyLeft: 0, pragmas: [] };
        yield* withBusyStore(state, (store) =>
          Effect.gen(function* () {
            yield* store.put("tk", row("a", "1"));
            state.busyLeft = 1_000_000;
            const get = yield* Effect.forkChild(store.get("tk", "a"));
            const put = yield* Effect.forkChild(store.put("tk", row("b", "2")));
            yield* settle();
            yield* TestClock.adjust("6 seconds");
            expect(yield* Fiber.join(get)).toBeUndefined();
            yield* Fiber.join(put);
            state.busyLeft = 0;
            expect(yield* store.get("tk", "b")).toBeUndefined();
            expect((yield* store.get("tk", "a"))?.read()).toBe("1");
          }),
        );
      }),
      { clock: "test" },
    ));

  test("a put retried after a busy prune check counts its bytes once", () =>
    runTest(
      Effect.gen(function* () {
        // budget ~1 KB: a prune is due once more than ~105 bytes were written since the last one
        const state: BusyState = { busyLeft: 0, pragmas: [], match: /^SELECT value FROM meta/ };
        const pruned = yield* withBusyStore(state, (store) =>
          Effect.gen(function* () {
            yield* store.setLimits("tk", { maxMb: 1 / 1024 });
            yield* store.get("tk", "warm-up");
            state.busyLeft = 1;
            const put = yield* Effect.forkChild(store.put("tk", row("a", "x".repeat(60))));
            yield* settle();
            yield* TestClock.adjust("1 second");
            yield* Fiber.join(put);
            return yield* store.query("tk", "SELECT value FROM meta WHERE key = 'entries_pruned'").pipe(Effect.orDie);
          }),
        );
        // 60 bytes once is below the prune mark; counted twice (120) it would have pruned
        expect(pruned).toEqual([]);
      }),
      { clock: "test" },
    ));

  test("an interrupted busy wait ends at once", () =>
    runTest(
      Effect.gen(function* () {
        const state: BusyState = { busyLeft: 0, pragmas: [] };
        yield* withBusyStore(state, (store) =>
          Effect.gen(function* () {
            yield* store.get("tk", "warm-up");
            state.busyLeft = 1_000_000;
            const get = yield* Effect.forkChild(store.get("tk", "a"));
            yield* settle();
            yield* Fiber.interrupt(get);
            expect(get.pollUnsafe()?._tag).toBe("Failure");
          }),
        );
      }),
      { clock: "test" },
    ));
});

describe("opening a file another process is initialising", () => {
  test("SQLITE_BUSY on open is retried on Effect.sleep, not taken as an unusable cache", () =>
    runTest(
      Effect.gen(function* () {
        let busyOpens = 2;
        const files = Layer.effect(
          SqliteFiles,
          Effect.gen(function* () {
            const real = yield* SqliteFiles;
            return SqliteFiles.of({
              open: (file) =>
                busyOpens-- > 0
                  ? Effect.fail(new DbOpenError({ file, damaged: false, busy: true, message: "database is locked" }))
                  : real.open(file),
            });
          }),
        );
        yield* Effect.scoped(
          Effect.gen(function* () {
            const store = Context.get(yield* Layer.build(Layer.fresh(cacheStoreLayer).pipe(Layer.provide(files))), CacheStore);
            const put = yield* Effect.forkChild(store.put("tk", row("a", "1")));
            yield* TestClock.adjust("1 second");
            yield* Fiber.join(put);
            expect(busyOpens).toBeLessThan(0);
            expect((yield* store.get("tk", "a"))?.read()).toBe("1");
          }),
        );
      }),
      { clock: "test" },
    ));
});

describe("a file judged by its header while another process stamps it", () => {
  // Another process's initialise writes page 1 (auto_vacuum) before its application_id: a header read in between says
  // "unstamped". By the time this process looks with SQLite, the other one has stamped it and created its tables.
  test("the stamp SQLite sees wins over the stale header verdict: the file is used, not refused", () =>
    runTest(
      Effect.gen(function* () {
        const file = tkFile();
        // the other process mid-initialise: page 1 written, no stamp yet, no tables
        yield* Effect.promise(async () => {
          const db = await openDb(file);
          db.exec("PRAGMA auto_vacuum = INCREMENTAL");
          db.close();
        });
        let raced = false;
        const files = Layer.effect(
          SqliteFiles,
          Effect.gen(function* () {
            const real = yield* SqliteFiles;
            const config = yield* AppConfig;
            // between this store's header read and its open, the other process finishes: stamp, schema, a row
            const other = withStore((s2) => s2.put("tk", row("a", "from the other process"))).pipe(
              Effect.provideService(SqliteFiles, real),
              Effect.provideService(AppConfig, config),
            );
            return SqliteFiles.of({
              open: (f) =>
                raced
                  ? real.open(f)
                  : Effect.flatMap(
                      Effect.sync(() => (raced = true)),
                      () => Effect.andThen(other, real.open(f)),
                    ),
            });
          }),
        );
        const lines: string[] = [];
        const got = yield* Effect.scoped(
          Effect.gen(function* () {
            const store = Context.get(yield* Layer.build(Layer.fresh(cacheStoreLayer).pipe(Layer.provide(files))), CacheStore);
            return yield* store.get("tk", "a");
          }),
        ).pipe(Effect.provide(capture(lines)));
        expect(raced).toBe(true);
        expect(got?.read()).toBe("from the other process");
        expect(lines.join("\n")).not.toContain("not a dutch-data cache file");
      }),
    ));
});

describe("another process commits its schema while this one judges the file", () => {
  // The judging reads (stamp, user_version, tables) must see one snapshot. Read one by one, a commit in between makes a
  // freshly initialised file look like "version 0 with tables" (reset: the other process's live file deleted) or like
  // "unstamped with unknown tables" (refused).
  test("a commit after the first judging read: the file is used as it is, never reset or refused", () =>
    runTest(
      Effect.gen(function* () {
        const file = tkFile();
        const winners = join(world().cacheDir, "winner.db");
        // the other process's finished file (stamped, schema, one row), set aside until the seam
        yield* withStore((s) => s.put("tk", row("a", "from the other process")));
        renameSync(file, winners);
        // what this process judges first: the other process mid-initialise (page 1, no stamp, no tables)
        yield* Effect.promise(async () => {
          const db = await openDb(file);
          db.exec("PRAGMA auto_vacuum = INCREMENTAL");
          db.close();
        });
        let fired = false;
        // after this process's first read on the file, the other process's commit lands (same inode: written in place)
        function seamDb(db: SqliteDb): SqliteDb {
          function fire(): void {
            if (fired) return;
            fired = true;
            writeFileSync(file, readFileSync(winners));
          }
          return {
            exec: (sql) => db.exec(sql),
            prepare(sql) {
              const st = db.prepare(sql);
              return {
                get: (...p) => {
                  const r = st.get(...p);
                  fire();
                  return r;
                },
                all: (...p) => {
                  const r = st.all(...p);
                  fire();
                  return r;
                },
                run: (...p) => st.run(...p),
              } as SqliteStatement;
            },
            close: () => db.close(),
          };
        }
        const files = Layer.effect(
          SqliteFiles,
          Effect.gen(function* () {
            const real = yield* SqliteFiles;
            return SqliteFiles.of({ open: (f) => real.open(f).pipe(Effect.map(seamDb)) });
          }),
        );
        const lines: string[] = [];
        const got = yield* Effect.scoped(
          Effect.gen(function* () {
            const ctx = yield* Layer.build(Layer.fresh(cacheStoreLayer).pipe(Layer.provide(files)));
            return yield* Context.get(ctx, CacheStore).get("tk", "a");
          }),
        ).pipe(Effect.provide(capture(lines)));
        expect(fired).toBe(true);
        expect(got?.read()).toBe("from the other process");
        expect(lines.join("\n")).not.toContain("cache reset");
        expect(lines.join("\n")).not.toContain("not a dutch-data cache file");
      }),
    ));
});

describe("two processes resetting one stale file at once", () => {
  function move(from: string, to: string): void {
    for (const suffix of ["", "-wal", "-shm"]) if (existsSync(from + suffix)) renameSync(from + suffix, to + suffix);
  }

  /** SqliteFiles whose handles run `onVersionCheck` once, when the store reads user_version (its judging snapshot): the seam between judging the file stale and removing it. */
  function seamFiles(onVersionCheck: () => void): Layer.Layer<SqliteFiles, never, SqliteFiles> {
    let fired = false;
    function seamDb(db: SqliteDb): SqliteDb {
      return {
        exec: (sql) => db.exec(sql),
        prepare(sql) {
          const s = db.prepare(sql);
          if (!sql.includes("pragma_user_version") || fired) return s;
          return {
            get: (...p) => {
              const r = s.get(...p);
              fired = true;
              onVersionCheck();
              return r;
            },
            all: (...p) => s.all(...p),
            run: (...p) => s.run(...p),
          } as SqliteStatement;
        },
        close: () => db.close(),
      };
    }
    return Layer.effect(
      SqliteFiles,
      Effect.gen(function* () {
        const real = yield* SqliteFiles;
        return SqliteFiles.of({ open: (file) => real.open(file).pipe(Effect.map(seamDb)) });
      }),
    );
  }

  test("the loser re-checks the file's identity: the winner's new file is not removed, and is used", () =>
    runTest(
      Effect.gen(function* () {
        const file = tkFile();
        const winners = join(world().cacheDir, "winner.db");
        // the winner's freshly rebuilt file, set aside until the seam
        yield* withStore((s) => s.put("tk", row("fresh", "new file")));
        move(file, winners);
        // the stale file both processes judged: ours, but at another version
        yield* Effect.promise(async () => {
          const db = await openDb(file);
          db.exec(`PRAGMA application_id = ${CACHE_APPLICATION_ID}`);
          db.exec("PRAGMA user_version = 1");
          db.exec("CREATE TABLE old (x)");
          db.close();
        });
        const files = seamFiles(() => {
          // between our version check and our reset, the other process deleted the stale file and rebuilt it
          rmSync(file, { force: true });
          move(winners, file);
        });
        const got = yield* Effect.scoped(
          Effect.gen(function* () {
            const ctx = yield* Layer.build(Layer.fresh(cacheStoreLayer).pipe(Layer.provide(files)));
            return yield* Context.get(ctx, CacheStore).get("tk", "fresh");
          }),
        );
        expect(got?.read()).toBe("new file");
        expect((yield* Effect.promise(() => header(file))).version).toBe(CACHE_SCHEMA_VERSION);
      }),
    ));
});
