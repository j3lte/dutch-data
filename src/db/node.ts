// node:sqlite is imported dynamically inside loadDriver(): it stays off the Bun path, and Node only prints its
// ExperimentalWarning (22.x) when a cache is actually opened.
import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { OpenDb, SqlValue, SqliteDb, SqliteStatement } from "./types.ts";

// node:sqlite types its params as SQLInputValue; ours are a subset.
type NodeParams = Parameters<StatementSync["get"]>;

class NodeStatement implements SqliteStatement {
  constructor(private readonly stmt: StatementSync) {}

  get<T>(...params: SqlValue[]): T | undefined {
    return this.stmt.get(...(params as NodeParams)) as T | undefined;
  }

  all<T>(...params: SqlValue[]): T[] {
    return this.stmt.all(...(params as NodeParams)) as T[];
  }

  run(...params: SqlValue[]): { changes: number } {
    return { changes: Number(this.stmt.run(...(params as NodeParams)).changes) };
  }
}

class NodeDb implements SqliteDb {
  // node:sqlite has no statement cache of its own
  private readonly statements = new Map<string, NodeStatement>();

  constructor(private readonly db: DatabaseSync) {}

  exec(sql: string): void {
    this.db.exec(sql);
  }

  prepare(sql: string): SqliteStatement {
    let s = this.statements.get(sql);
    if (!s) {
      s = new NodeStatement(this.db.prepare(sql));
      this.statements.set(sql, s);
    }
    return s;
  }

  close(): void {
    this.statements.clear();
    this.db.close();
  }
}

// Older Bun (1.2.x, 1.3.0) resolves a literal import("node:sqlite") when it loads the bundle and refuses to start ("Could not
// resolve"), although the Bun path never calls this. A computed specifier is resolved only when the call runs (Node).
function importNodeSqlite(): Promise<typeof import("node:sqlite")> {
  const specifier = ["node", "sqlite"].join(":");
  return import(specifier) as Promise<typeof import("node:sqlite")>;
}

export async function loadDriver(): Promise<OpenDb> {
  const { DatabaseSync: NodeDatabase } = await importNodeSqlite();
  return function openDb(path: string): SqliteDb {
    return new NodeDb(new NodeDatabase(path));
  };
}
