// CLI: bun run eval:baseline <report.json>... turns finished eval reports (one per model) into evals/baseline.json.
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildBaseline, type EvalReport } from "./evals/baseline.ts";
import { loadSets } from "./evals/sets.ts";

const root = join(import.meta.dirname, "..");

function main(files: readonly string[]): number {
  if (files.length === 0) {
    console.error("usage: bun run eval:baseline <report.json>...");
    return 1;
  }
  const sets = loadSets(root);
  if (sets.errors.length > 0) {
    for (const e of sets.errors) console.error(e);
    return 1;
  }
  const reports = files.map((f) => JSON.parse(readFileSync(resolve(f), "utf8")) as EvalReport);
  const baseline = buildBaseline(reports, sets);
  writeFileSync(join(root, "evals", "baseline.json"), `${JSON.stringify(baseline, null, 2)}\n`);
  console.error(`wrote evals/baseline.json (${Object.keys(baseline.models).join(", ")})`);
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
