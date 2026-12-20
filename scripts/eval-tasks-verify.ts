/**
 * Task set check against today's data: runs each case's `check` commands with `node dist/dutch-data.js` and tests
 * whether the output still holds the expected ids and values. Live upstream requests, one at a time. Never in CI.
 *
 *   bun run eval:tasks:verify [--ids task-cbs-01,task-rs-02]
 *
 * Exit 1 when any case drifted.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { loadSets } from "./evals/sets.ts";
import { checkOutputs, selectVerifyCases } from "./evals/task-verify.ts";
import { loadTasks, type TaskCase } from "./evals/tasks.ts";

const root = join(import.meta.dirname, "..");
const CHECK_TIMEOUT_MS = 180_000;

function runCheck(argv: readonly string[], cacheDir: string): string {
  const r = spawnSync("node", ["dist/dutch-data.js", ...argv], {
    cwd: root,
    encoding: "utf8",
    timeout: CHECK_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, CACHE_DIR: cacheDir, WETTEN_INDEX: "off" },
  });
  return r.stdout ?? "";
}

function verifyOne(task: TaskCase, cacheDir: string): boolean {
  const output = task.check.map((argv) => runCheck(argv, cacheDir)).join("\n");
  const r = checkOutputs(task, output);
  console.log(`${r.ok ? "ok   " : "DRIFT"} ${task.id}${r.ok ? "" : `: missing ${r.missing.join("; ")}`}`);
  return r.ok;
}

function main(argv: readonly string[]): number {
  const { values } = parseArgs({ args: [...argv], strict: true, options: { ids: { type: "string" } } });
  const sets = loadSets(root);
  const loaded = loadTasks(root, [...[...sets.triggers.values()].flat(), ...sets.routing]);
  const errors = [...sets.errors, ...loaded.errors];
  if (errors.length > 0) {
    for (const e of errors) console.error(e);
    return 1;
  }
  const ids = values.ids ? values.ids.split(",").map((s) => s.trim()).filter(Boolean) : null;
  const cases = selectVerifyCases(loaded.tasks, ids);
  if (cases.length === 0) {
    console.log("no cases selected");
    return 0;
  }
  const cacheDir = mkdtempSync(join(tmpdir(), "dd-eval-verify-cache-"));
  try {
    const results = cases.map((c) => verifyOne(c, cacheDir));
    return results.every(Boolean) ? 0 : 1;
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  }
}
