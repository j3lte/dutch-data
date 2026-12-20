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

export interface SpawnLike {
  stdout: string | null;
  stderr: string | null;
  status: number | null;
  signal: string | null;
  error?: Error | undefined;
}

export interface CommandOutcome {
  output: string;
  error: string | null;
}

const STDERR_TAIL = 300;

/** A spawn result as output plus an error text: a non-zero exit, a signal (timeout) or a spawn failure is an error. */
export function spawnOutcome(argv: readonly string[], r: SpawnLike): CommandOutcome {
  const output = r.stdout ?? "";
  const label = `dutch-data ${argv.join(" ")}`;
  const tail = (r.stderr ?? "").trim().slice(-STDERR_TAIL);
  const detail = tail === "" ? "" : `: ${tail}`;
  if (r.error) return { output, error: `${label}: ${r.error.message}${detail}` };
  if (r.signal !== null) return { output, error: `${label}: killed by ${r.signal}${detail}` };
  if (r.status !== 0) return { output, error: `${label}: exit ${String(r.status)}${detail}` };
  return { output, error: null };
}

export interface CaseVerdict extends VerifyResult {
  errors: string[];
}

/** A case holds when every command ran clean and the joined output satisfies it. */
export function verifyCase(task: TaskCase, outcomes: readonly CommandOutcome[]): CaseVerdict {
  const errors = outcomes.flatMap((o) => (o.error === null ? [] : [o.error]));
  const r = checkOutputs(task, outcomes.map((o) => o.output).join("\n"));
  return { ok: r.ok && errors.length === 0, missing: r.missing, errors };
}
