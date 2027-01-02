/**
 * The file functions of `heldFiles` under test: the real ones on a folder the test made itself, with every open and
 * close counted and with hooks that make one of them fail or behave oddly.
 */
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { FileOps, Handle } from "../../src/app/http/files.ts";

export interface Hooks {
  mkdtemp?: FileOps["mkdtemp"];
  /** Runs before the real open; may put something in the way. */
  beforeOpen?(path: string): void;
  unlink?: FileOps["unlink"];
  rmdir?: FileOps["rmdir"];
  statfs?: FileOps["statfs"];
  /** In place of the real write; `real` does what was asked. */
  write?(real: Handle["write"], ...args: Parameters<Handle["write"]>): ReturnType<Handle["write"]>;
  /** In place of the real read. */
  read?(real: Handle["read"], ...args: Parameters<Handle["read"]>): ReturnType<Handle["read"]>;
}

export interface FileLog {
  opens: number;
  closes: number;
  /** Closes of each opened handle, in the order of the opens. */
  perHandle: number[];
  /** Permission bits of each file and of its folder, as they were when it was opened. */
  modes: [number, number][];
}

export interface TestFolder {
  dir: string;
  log: FileLog;
  hooks: Hooks;
  fs: FileOps;
  /** What is in the folder: nothing, unless a test or a failure left it there. */
  left(): string[];
  /** Every handle that was opened is closed, each exactly once. */
  allClosed(): boolean;
  remove(): void;
}

/** A disk with room to spare, of a type that is not in memory. */
export const ROOMY = { type: 0x1a, bsize: 4096, blocks: 1_000_000, bavail: 1_000_000 };

export function testFolder(hooks: Hooks = {}): TestFolder {
  const dir = mkdtempSync(join(tmpdir(), "dutch-data-files-test-"));
  const log: FileLog = { opens: 0, closes: 0, perHandle: [], modes: [] };
  const wrap = (handle: fs.FileHandle): Handle => {
    const at = log.opens++;
    log.perHandle[at] = 0;
    const write: Handle["write"] = (...args) => handle.write(...args);
    const read: Handle["read"] = (...args) => handle.read(...args);
    return {
      write: (...args) => (folder.hooks.write ? folder.hooks.write(write, ...args) : write(...args)),
      read: (...args) => (folder.hooks.read ? folder.hooks.read(read, ...args) : read(...args)),
      close: async () => {
        log.closes++;
        log.perHandle[at] = (log.perHandle[at] ?? 0) + 1;
        await handle.close();
      },
    };
  };
  const folder: TestFolder = {
    dir,
    log,
    hooks,
    fs: {
      mkdtemp: (prefix) => (folder.hooks.mkdtemp ?? ((p) => fs.mkdtemp(p)))(prefix),
      open: async (path, flags, mode) => {
        folder.hooks.beforeOpen?.(path);
        const handle = await fs.open(path, flags, mode);
        log.modes.push([statSync(path).mode & 0o777, statSync(dirname(path)).mode & 0o777]);
        return wrap(handle);
      },
      unlink: (path) => (folder.hooks.unlink ?? ((p) => fs.unlink(p)))(path),
      rmdir: (path) => (folder.hooks.rmdir ?? ((p) => fs.rmdir(p)))(path),
      // not the disk the test happens to run on
      statfs: (path) => (folder.hooks.statfs ?? (() => Promise.resolve(ROOMY)))(path),
    },
    left: () => readdirSync(dir),
    allClosed: () => log.closes === log.opens && log.perHandle.every((n) => n === 1),
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
  return folder;
}
