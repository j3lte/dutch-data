/**
 * openDb(path): loads the driver for the current runtime once (dynamic import, so the Node path never touches
 * bun:sqlite and vice versa), then opens synchronously.
 */
import { isBun } from "../runtime/index.ts";
import type { OpenDb, SqliteDb } from "./types.ts";

export type { SqlValue, SqliteDb, SqliteStatement } from "./types.ts";
export { isBusyDbError, isDamagedDbError } from "./types.ts";

let driver: Promise<OpenDb> | undefined;

function loadDriver(): Promise<OpenDb> {
  driver ??= isBun() ? import("./bun.ts").then((m) => m.loadDriver()) : import("./node.ts").then((m) => m.loadDriver());
  return driver;
}

export async function openDb(path: string): Promise<SqliteDb> {
  const open = await loadDriver();
  return open(path);
}
