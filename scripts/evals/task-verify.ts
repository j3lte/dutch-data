// Pure part of eval:tasks:verify: does the concatenated CLI output of a case's `check` commands still satisfy it?
import { idMatches, valueMatches } from "./grade.ts";
import type { TaskCase } from "./tasks.ts";

export interface VerifyResult {
  ok: boolean;
  missing: string[];
}

export function checkOutputs(task: TaskCase, output: string): VerifyResult {
  const missing: string[] = [];
  const ids = task.expect.ids ?? [];
  if (ids.length > 0 && !ids.some((id) => idMatches(output, id))) missing.push(`id (any of ${ids.join(", ")})`);
  for (const v of task.checkValues ?? task.expect.values ?? []) {
    if (!valueMatches(output, v)) missing.push(`value ${v.value}`);
  }
  return { ok: missing.length === 0, missing };
}

export function selectVerifyCases(tasks: readonly TaskCase[], ids: readonly string[] | null): TaskCase[] {
  return ids === null ? [...tasks] : tasks.filter((t) => ids.includes(t.id));
}
