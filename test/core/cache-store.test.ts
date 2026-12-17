import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context, Effect, Layer } from "effect";
import { AppConfig } from "../../src/core/config.ts";
import { CACHE_APPLICATION_ID, CACHE_SCHEMA_VERSION, CacheStore, cacheStoreLayer, type Row } from "../../src/core/cache/store.ts";
import { SqliteFiles } from "../../src/core/db.ts";
import { loggerLayer } from "../../src/core/log.ts";
import { openDb } from "../../src/db/index.ts";
import { V020Cache } from "../fixtures/cache-v020.ts";
import { runTest, world } from "../support/effect.ts";

type Store = Context.Service.Shape<typeof CacheStore>;
const HOUR = 3_600_000;

function row(key: string, body: string, o: Partial<Row> = {}): Row {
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
        expect(got?.body).toBe('{"x":1}');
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

  test("get skips rows past stale_until; stats counts stale-usable rows", () =>
    runTest(
      Effect.gen(function* () {
        const store = yield* CacheStore;
        const now = Date.now();
        yield* store.put("tk", row("stale", "1", { freshUntil: now - 1, staleUntil: now + HOUR }));
        yield* store.put("tk", row("dead", "2", { freshUntil: now - 2, staleUntil: now - 1 }));
        expect((yield* store.get("tk", "stale"))?.body).toBe("1");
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
        expect((yield* store.get("tk", "b"))?.body).toBe("2");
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
        expect((yield* store.get("tk", "b"))?.body).toBe("2");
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
        expect((yield* store.get("tk", "a"))?.body).toBe("1");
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
        expect((yield* store.get("tk", "k"))?.body).toBe("ok");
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
  test("a 0.2.x file (user_version 0) is deleted and recreated at version 2, logged as cache reset", () => {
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
        expect(h.version).toBe(2);
        expect(h.tables).toEqual(["entries", "meta"]);
        const reset = lines.find((l) => l.includes("cache reset"));
        expect(reset).toContain(" INFO ");
        expect(reset).toContain("source=tk");
        expect(reset).toContain("from=0");
        expect(reset).toContain("to=2");
      }).pipe(Effect.provide(capture(lines))),
    );
  });

  test("a file at user_version 3 is reset to 2", () =>
    runTest(
      Effect.gen(function* () {
        const file = tkFile();
        yield* withStore((s) => s.put("tk", row("a", "1")));
        yield* Effect.promise(async () => {
          const db = await openDb(file);
          db.exec("PRAGMA user_version = 3");
          db.close();
        });
        const store = yield* CacheStore;
        expect(yield* store.get("tk", "a")).toBeUndefined();
        expect((yield* Effect.promise(() => header(file))).version).toBe(2);
      }),
    ));

  test("a file at version 2 keeps its rows", () =>
    runTest(
      Effect.gen(function* () {
        yield* withStore((s) => s.put("tk", row("a", "1")));
        const store = yield* CacheStore;
        expect((yield* store.get("tk", "a"))?.body).toBe("1");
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
        expect((yield* store.get("tk", "k"))?.body).toBe('"new"');
        expect(yield* store.get("tk", "k2")).toBeUndefined();
        expect((yield* Effect.promise(() => header(tkFile()))).version).toBe(2);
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
            return (yield* s.get("tk", `${tag}-${i}`))?.body;
          });
        }
        const results = yield* Effect.all(
          [...ids.map((i) => work(a, "a", i)), ...ids.map((i) => work(b, "b", i))],
          { concurrency: "unbounded" },
        );
        expect(results.every((r) => r !== undefined)).toBe(true);
        for (const s of [a, b]) {
          for (const tag of ["a", "b"]) {
            for (const i of ids) expect((yield* s.get("tk", `${tag}-${i}`))?.body).toBe(JSON.stringify({ tag, i }));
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
