// Pure core of eval:tasks:regrade: grade a finished run again from its stored transcript with the current grader and
// the current task set. Only the grade fields change; everything else in the result stays.
import { gradeRun } from "./grade.ts";
import { taskKey } from "./task-run.ts";
import type { TaskResult } from "./task-score.ts";
import { parseTaskTranscript } from "./task-transcript.ts";
import type { TaskCase } from "./tasks.ts";

export function regradeResult(r: TaskResult, task: TaskCase, lines: readonly string[], pluginSkills: ReadonlySet<string>): TaskResult {
  const tt = parseTaskTranscript(lines, pluginSkills);
  const grade = gradeRun({
    expect: task.expect,
    einde: r.einde,
    answer: tt.answer,
    resultError: tt.resultError,
    calledTools: tt.trace.flatMap((e) => (e.kind === "call" ? [e.tool] : [])),
    trace: tt.trace,
  });
  return { ...r, ...grade };
}

export interface RegradeOutcome {
  results: TaskResult[];
  /** `id#arm#run old -> new` for each changed verdict. */
  changes: string[];
  /** Runs without a transcript. */
  missing: string[];
  /** Runs whose task is no longer in the set: kept as they are. */
  skipped: string[];
}

export function regradeReport(
  results: readonly TaskResult[],
  tasks: ReadonlyMap<string, TaskCase>,
  readLines: (id: string, arm: string, run: number) => string[] | null,
  pluginSkills: ReadonlySet<string>,
): RegradeOutcome {
  const out: RegradeOutcome = { results: [], changes: [], missing: [], skipped: [] };
  for (const r of results) {
    const task = tasks.get(r.id);
    const lines = task ? readLines(r.id, r.arm, r.run) : null;
    if (!task) out.skipped.push(taskKey(r));
    else if (!lines) out.missing.push(taskKey(r));
    if (!task || !lines) {
      out.results.push(r);
      continue;
    }
    const next = regradeResult(r, task, lines, pluginSkills);
    if (next.verdict !== r.verdict) out.changes.push(`${taskKey(r)} ${r.verdict} -> ${next.verdict}`);
    out.results.push(next);
  }
  return out;
}
