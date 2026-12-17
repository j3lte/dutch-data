// Contract tests for the SqliteDb adapter on the current runtime (bun:sqlite under `bun test`).
// The node:sqlite driver runs the same contract in test/smoke.mjs (built dist under node).
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDamagedDbError, openDb } from "../src/db/index.ts";

const dir = mkdtempSync(join(tmpdir(), "dutch-data-db-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("SqliteDb adapter", () => {
  test("exec, prepare, get/all/run with positional params", async () => {
    const db = await openDb(join(dir, "a.db"));
    db.exec("CREATE TABLE t (k TEXT PRIMARY KEY, v INTEGER, b BLOB); CREATE INDEX t_v ON t(v);");
    const ins = db.prepare("INSERT OR REPLACE INTO t (k, v, b) VALUES (?, ?, ?)");
    expect(ins.run("a", 1, null).changes).toBe(1);
    expect(ins.run("b", 2, new Uint8Array([1, 2])).changes).toBe(1);
    expect(db.prepare("INSERT OR REPLACE INTO t (k, v, b) VALUES (?, ?, ?)")).toBe(ins); // statement cache
    expect(db.prepare("SELECT k, v FROM t WHERE k = ?").get("a")).toEqual({ k: "a", v: 1 });
    expect(db.prepare("SELECT k FROM t WHERE k = ?").get("missing")).toBeUndefined(); // not null
    expect(db.prepare("SELECT k FROM t ORDER BY k").all()).toEqual([{ k: "a" }, { k: "b" }]);
    expect(db.prepare("DELETE FROM t WHERE v > ?").run(0).changes).toBe(2);
    expect(db.prepare("SELECT json_extract(?, '$.a') AS a").get('{"a":5}')).toEqual({ a: 5 });
    db.close();
  });

  test("damaged files are recognised", async () => {
    const file = join(dir, "bad.db");
    writeFileSync(file, "x".repeat(200));
    let caught: unknown;
    try {
      const db = await openDb(file);
      db.exec("SELECT * FROM sqlite_master");
    } catch (err) {
      caught = err;
    }
    expect(isDamagedDbError(caught)).toBe(true);
    expect(isDamagedDbError(new Error("database is locked"))).toBe(false);
  });
});
