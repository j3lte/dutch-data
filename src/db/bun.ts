// bun:sqlite is imported dynamically inside loadDriver(): a static import would be hoisted into the single-file
// bundle and break loading under Node (ERR_UNSUPPORTED_ESM_URL_SCHEME).
import type { Database, Statement } from "bun:sqlite";
import type { OpenDb, SqlValue, SqliteDb, SqliteStatement } from "./types.ts";

class BunStatement implements SqliteStatement {
  constructor(readonly stmt: Statement) {}

  get<T>(...params: SqlValue[]): T | undefined {
    // bun:sqlite returns null for "no row"; the adapter contract is undefined
    return (this.stmt.get(...params) as T | null) ?? undefined;
  }

  all<T>(...params: SqlValue[]): T[] {
    return this.stmt.all(...params) as T[];
  }

  run(...params: SqlValue[]): { changes: number } {
    return { changes: this.stmt.run(...params).changes };
  }
}

class BunDb implements SqliteDb {
  private readonly statements = new Map<string, BunStatement>();

  constructor(private readonly db: Database) {}

  exec(sql: string): void {
    this.db.run(sql); // run() executes every statement in the string
  }

  prepare(sql: string): SqliteStatement {
    let s = this.statements.get(sql);
    if (!s) {
      s = new BunStatement(this.db.prepare(sql));
      this.statements.set(sql, s);
    }
    return s;
  }

  close(): void {
    for (const s of this.statements.values()) s.stmt.finalize();
    this.statements.clear();
    this.db.close(false);
  }
}

export async function loadDriver(): Promise<OpenDb> {
  const { Database: BunDatabase } = await import("bun:sqlite");
  return function openDb(path: string): SqliteDb {
    return new BunDb(new BunDatabase(path, { create: true, strict: false }));
  };
}
