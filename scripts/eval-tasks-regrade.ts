/**
 * Grades finished task reports again with the current grader and task set, from the transcripts the runner kept
 * (`--transcripts`, in the directory next to the report with the report's name without extension).
 *
 *   bun run eval:tasks:regrade <report.json>...
 *
 * Rewrites the report .json (meta.regraded = date) and .md in place. Exit 1 when a transcript is missing.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadSets, pluginSkillNames } from "./evals/sets.ts";
import { regradeReport } from "./evals/task-regrade.ts";
import { renderTaskMarkdown, summariseTasks, type TaskResult } from "./evals/task-score.ts";
import { loadTasks } from "./evals/tasks.ts";

const root = join(import.meta.dirname, "..");

interface Report {
  meta: Record<string, unknown>;
  results: TaskResult[];
}

function regradeFile(file: string, tasks: ReturnType<typeof loadTasks>["tasks"]): boolean {
  const path = resolve(file);
  const stem = path.replace(/\.json$/, "");
  const report = JSON.parse(readFileSync(path, "utf8")) as Report;
  const readLines = (id: string, arm: string, run: number): string[] | null => {
    const f = join(stem, `${id}-${arm}-${run}.jsonl`);
    return existsSync(f) ? readFileSync(f, "utf8").split("\n") : null;
  };
  const out = regradeReport(report.results, new Map(tasks.map((t) => [t.id, t])), readLines, pluginSkillNames(root));
  console.log(`${file}: ${out.changes.length} verdict(s) changed`);
  for (const c of out.changes) console.log(`  ${c}`);
  for (const s of out.skipped) console.log(`  skipped (task no longer in the set): ${s}`);
  if (out.missing.length > 0) {
    console.error(`${file}: transcript missing for ${out.missing.join(", ")}; report not rewritten`);
    return false;
  }
  report.meta["regraded"] = new Date().toISOString();
  writeFileSync(path, `${JSON.stringify({ meta: report.meta, results: out.results }, null, 2)}\n`);
  writeFileSync(`${stem}.md`, renderTaskMarkdown(summariseTasks(out.results, tasks)));
  return true;
}

function main(files: readonly string[]): number {
  if (files.length === 0) {
    console.error("usage: bun run eval:tasks:regrade <report.json>...");
    return 1;
  }
  const sets = loadSets(root);
  const loaded = loadTasks(root, [...[...sets.triggers.values()].flat(), ...sets.routing]);
  const errors = [...sets.errors, ...loaded.errors];
  if (errors.length > 0) {
    for (const e of errors) console.error(e);
    return 1;
  }
  const ok = files.map((f) => regradeFile(f, loaded.tasks));
  return ok.every(Boolean) ? 0 : 1;
}

if (import.meta.main) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  }
}
