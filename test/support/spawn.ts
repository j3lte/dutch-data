/**
 * Spawned entry-point tests: run `src/main.ts` in a child process (this runtime) with a temp CACHE_DIR, to see
 * exit codes, signals and the real stdout/stderr split.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
const MAIN = join(ROOT, "src", "main.ts");

export interface Spawned {
  proc: ChildProcessWithoutNullStreams;
  cacheDir: string;
  /** Complete stdout lines so far. */
  lines(): string[];
  stdout(): string;
  stderr(): string;
  send(line: string): void;
  /** Resolves with the exit code (or 128 + signal number when killed by one). */
  exited: Promise<number>;
  /** Waits until a stdout line matches; fails after `ms`. */
  waitLine(match: (line: string) => boolean, ms?: number): Promise<string>;
  cleanup(): void;
}

const SIGNALS: Record<string, number> = { SIGINT: 2, SIGTERM: 15, SIGKILL: 9 };

/** Path of the preload that sends every fetch of the child to a local fake upstream (env FAKE_UPSTREAM). */
export const FAKE_UPSTREAM_PRELOAD = join(import.meta.dir, "fake-upstream-preload.ts");

/** Path of the preload that makes the child start its index children through a recorder (env SPAWN_RECORDER). */
export const SPAWN_RECORDER_PRELOAD = join(import.meta.dir, "spawn-recorder-preload.ts");

/**
 * Start `main.ts <args>`; env is merged over the parent's minus LOG_LEVEL / OUTPUT_FORMAT / DUTCH_DATA_INDEX_CHILD, plus a temp CACHE_DIR.
 * `runtimeArgs` go before the script (e.g. `--preload <file>`).
 */
export function spawnMain(args: readonly string[], env: Record<string, string> = {}, runtimeArgs: readonly string[] = []): Spawned {
  const cacheDir = mkdtempSync(join(tmpdir(), "dutch-data-spawn-"));
  const base: Record<string, string | undefined> = { ...process.env };
  delete base.LOG_LEVEL;
  delete base.OUTPUT_FORMAT;
  // set when the tests themselves run under an index child or a wrapper that sets it: the child would never spawn
  delete base.DUTCH_DATA_INDEX_CHILD;
  const proc = spawn(process.execPath, [...runtimeArgs, MAIN, ...args], { cwd: ROOT, env: { ...base, CACHE_DIR: cacheDir, ...env } });
  let out = "";
  let err = "";
  proc.stdout.setEncoding("utf8").on("data", (c: string) => {
    out += c;
  });
  proc.stderr.setEncoding("utf8").on("data", (c: string) => {
    err += c;
  });
  const exited = new Promise<number>((resolve) => {
    proc.on("close", (code, signal) => resolve(code ?? 128 + (signal ? (SIGNALS[signal] ?? 0) : 0)));
  });
  const lines = () => out.split("\n").slice(0, -1);
  return {
    proc,
    cacheDir,
    lines,
    stdout: () => out,
    stderr: () => err,
    send: (line) => void proc.stdin.write(`${line}\n`),
    exited,
    async waitLine(match, ms = 5000) {
      const until = Date.now() + ms;
      while (Date.now() < until) {
        const hit = lines().find(match);
        if (hit !== undefined) return hit;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`no matching stdout line within ${ms} ms; stdout:\n${out}\nstderr:\n${err}`);
    },
    cleanup: () => {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
      rmSync(cacheDir, { recursive: true, force: true });
    },
  };
}

/** Run to completion with stdin closed: exit code, stdout and stderr. */
export async function runMain(args: readonly string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const s = spawnMain(args, env);
  s.proc.stdin.end();
  try {
    const code = await s.exited;
    return { code, stdout: s.stdout(), stderr: s.stderr() };
  } finally {
    s.cleanup();
  }
}

export const INIT_2025_06 = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
});

export const INITIALIZED = JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" });

export function idIs(id: number): (line: string) => boolean {
  return (line) => {
    try {
      return (JSON.parse(line) as { id?: unknown }).id === id;
    } catch {
      return false;
    }
  };
}
