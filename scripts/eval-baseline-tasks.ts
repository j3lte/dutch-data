// CLI: bun run eval:baseline:tasks <report.json>... turns finished task reports (one per model) into evals/baseline-tasks.json.
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildTaskBaseline, type TaskReport } from "./evals/task-baseline.ts";
import { loadSets } from "./evals/sets.ts";
import { loadTasks } from "./evals/tasks.ts";

const root = join(import.meta.dirname, "..");

function main(files: readonly string[]): number {
  if (files.length === 0) {
    console.error("usage: bun run eval:baseline:tasks <report.json>...");
    return 1;
  }
  const sets = loadSets(root);
  const loaded = loadTasks(root, [...[...sets.triggers.values()].flat(), ...sets.routing]);
  const errors = [...sets.errors, ...loaded.errors];
  if (errors.length > 0) {
    for (const e of errors) console.error(e);
    return 1;
  }
  const reports = files.map((f) => JSON.parse(readFileSync(resolve(f), "utf8")) as TaskReport);
  const baseline = buildTaskBaseline(reports, loaded.tasks);
  writeFileSync(join(root, "evals", "baseline-tasks.json"), `${JSON.stringify(baseline, null, 2)}\n`);
  console.error(`wrote evals/baseline-tasks.json (${Object.keys(baseline.models).join(", ")})`);
  return 0;
}

if (import.meta.main) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  }
}
