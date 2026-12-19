import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { DbOpenError, SqliteFiles } from "../../src/core/db.ts";
import { openDb } from "../../src/db/index.ts";
import { runTest } from "../support/effect.ts";

function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "dutch-data-db-"));
  return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

describe("SqliteFiles", () => {
  test("opens a file and round-trips rows", () =>
    withTempDir(async (dir) => {
      const rows = await runTest(
        Effect.gen(function* () {
          const files = yield* SqliteFiles;
          const db = yield* files.open(join(dir, "ok.db"));
          db.exec("CREATE TABLE t (id INTEGER, name TEXT)");
          db.prepare("INSERT INTO t VALUES (?, ?)").run(1, "a");
          const all = db.prepare("SELECT id, name FROM t").all<{ id: number; name: string }>();
          db.close();
          return all;
        }),
      );
      expect(rows).toEqual([{ id: 1, name: "a" }]);
    }));

  test("a Uint8Array binds as a BLOB and comes back as bytes", () =>
    withTempDir(async (dir) => {
      const bytes = new Uint8Array([0, 1, 2, 255, 0, 128]);
      const got = await runTest(
        Effect.gen(function* () {
          const files = yield* SqliteFiles;
          const db = yield* files.open(join(dir, "blob.db"));
          db.exec("CREATE TABLE t (id INTEGER, b BLOB)");
          db.prepare("INSERT INTO t VALUES (?, ?)").run(1, bytes);
          const row = db.prepare("SELECT b, typeof(b) AS type, length(b) AS len FROM t WHERE id = ?").get<{ b: Uint8Array; type: string; len: number }>(1);
          db.close();
          return row;
        }),
      );
      expect(got?.type).toBe("blob");
      expect(got?.len).toBe(6);
      expect(got?.b).toBeInstanceOf(Uint8Array);
      expect(Array.from(got?.b ?? [])).toEqual(Array.from(bytes));
    }));

  test("a file of random bytes fails with damaged: true", () =>
    withTempDir(async (dir) => {
      const file = join(dir, "junk.db");
      writeFileSync(file, crypto.getRandomValues(new Uint8Array(4096)));
      const err = await runTest(Effect.flip(openVia(file)));
      expect(err).toBeInstanceOf(DbOpenError);
      expect(err.damaged).toBe(true);
      expect(err.file).toBe(file);
    }));

  test("a file another connection holds exclusively fails with busy: true (the probe meets SQLITE_BUSY)", () =>
    withTempDir(async (dir) => {
      const file = join(dir, "locked.db");
      const holder = await openDb(file);
      try {
        holder.exec("CREATE TABLE t (id INTEGER)");
        holder.exec("BEGIN EXCLUSIVE");
        const err = await runTest(Effect.flip(openVia(file)));
        expect(err).toBeInstanceOf(DbOpenError);
        expect(err.busy).toBe(true);
        expect(err.damaged).toBe(false);
      } finally {
        holder.exec("ROLLBACK");
        holder.close();
      }
    }));

  test("an uncreatable path fails with damaged: false", () =>
    withTempDir(async (dir) => {
      const file = join(dir, "missing", "deeper", "x.db");
      const err = await runTest(Effect.flip(openVia(file)));
      expect(err).toBeInstanceOf(DbOpenError);
      expect(err.damaged).toBe(false);
      expect(err.busy).toBe(false);
    }));
});

function openVia(file: string) {
  return Effect.gen(function* () {
    const files = yield* SqliteFiles;
    return yield* files.open(file);
  });
}
