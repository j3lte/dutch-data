// Pure: turns finished task reports (one per model) into evals/baseline-tasks.json. Numbers only: no answers, no paths.
import { summariseArm, type Arm, type ArmSummary, type TaskResult } from "./task-score.ts";
import type { TaskCase } from "./tasks.ts";

export interface TaskReport {
  meta: { date: string; model: string; pluginVersion: string; runs: number; claudeVersion: string; set?: string; [k: string]: unknown };
  results: TaskResult[];
}

export interface TaskModelBaseline {
  arms: Record<Arm, ArmSummary>;
  perCase: Record<string, Partial<Record<Arm, [number, number]>>>;
}

export interface TaskBaseline {
  created: string;
  pluginVersion: string;
  claudeVersion: string;
  runsPerCase: number;
  cases: number;
  models: Record<string, TaskModelBaseline>;
}

function round(n: number | null): number | null {
  return n === null ? null : Math.round(n * 1000) / 1000;
}

function roundSummary(s: ArmSummary): ArmSummary {
  const out: Record<string, number | null> = { ...s };
  for (const k of Object.keys(out)) out[k] = round(out[k] ?? null);
  return out as unknown as ArmSummary;
}

function perCase(results: readonly TaskResult[]): TaskModelBaseline["perCase"] {
  const out: TaskModelBaseline["perCase"] = {};
  for (const r of results) {
    const entry = (out[r.id] ??= {});
    const counts = (entry[r.arm] ??= [0, 0]);
    counts[1]++;
    if (r.verdict === "correct") counts[0]++;
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

function buildModel(results: readonly TaskResult[], cases: readonly TaskCase[]): TaskModelBaseline {
  const arm = (a: Arm): ArmSummary => roundSummary(summariseArm(results.filter((r) => r.arm === a), cases));
  return { arms: { natural: arm("natural"), skill: arm("skill") }, perCase: perCase(results) };
}

function checkReports(reports: readonly TaskReport[]): void {
  const first = reports[0];
  if (!first) throw new Error("no reports given");
  const models = new Set<string>();
  for (const r of reports) {
    if (r.meta.set !== "tasks") throw new Error(`${r.meta.model}: not a tasks report (set is ${String(r.meta.set)}, expected tasks)`);
    if (models.has(r.meta.model)) throw new Error(`two reports for the same model: ${r.meta.model}`);
    models.add(r.meta.model);
    if (r.meta.runs !== first.meta.runs) throw new Error(`reports disagree on runs: ${first.meta.model} has ${first.meta.runs}, ${r.meta.model} has ${r.meta.runs}`);
  }
}

export function buildTaskBaseline(reports: readonly TaskReport[], cases: readonly TaskCase[]): TaskBaseline {
  checkReports(reports);
  const newest = [...reports].sort((a, b) => Date.parse(b.meta.date) - Date.parse(a.meta.date))[0];
  if (!newest) throw new Error("no reports given");
  const models = [...reports].sort((a, b) => a.meta.model.localeCompare(b.meta.model));
  return {
    created: new Date(newest.meta.date).toISOString(),
    pluginVersion: newest.meta.pluginVersion,
    claudeVersion: newest.meta.claudeVersion,
    runsPerCase: newest.meta.runs,
    cases: cases.length,
    models: Object.fromEntries(models.map((r) => [r.meta.model, buildModel(r.results, cases)])),
  };
}
