// Pure scoring of task runs: per-arm summary, per-case rows, arm difference and the markdown report.
import type { Einde } from "./score.ts";
import type { Verdict } from "./grade.ts";
import type { CallRecord, SkillLoad } from "./task-transcript.ts";
import type { TaskCase } from "./tasks.ts";

export type Arm = "mcp" | "skill";
export const ARMS: readonly Arm[] = ["mcp", "skill"];

export interface TaskResult {
  id: string;
  arm: Arm;
  run: number;
  model: string;
  einde: Einde;
  ms: number;
  calls: CallRecord[];
  skills: SkillLoad[];
  toolCalls: number;
  errorCalls: number;
  raw: string[];
  tokens: { in: number; out: number } | null;
  costUsd: number | null;
  turns: number | null;
  idsOk: boolean;
  valuesOk: boolean;
  toolsOk: boolean;
  followOk: boolean | null;
  followCalled: boolean;
  verdict: Verdict;
  answer: string;
  fout?: string;
}

export interface ArmSummary {
  runs: number;
  correct: number;
  wrong: number;
  noValue: number;
  notFinished: number;
  correctRate: number | null;
  callsMean: number | null;
  callsMedian: number | null;
  runsWithError: number;
  errorCallShare: number | null;
  runsWithRaw: number;
  skillBefore: number;
  skillLate: number;
  skillNever: number;
  followRuns: number;
  followed: number;
  tokensInMean: number | null;
  tokensOutMean: number | null;
}

export interface CaseRow {
  id: string;
  arm: Arm;
  correct: number;
  runs: number;
  callsMean: number | null;
  verdicts: string;
}

export interface Difference {
  mcp: { correct: number; runs: number };
  skill: { correct: number; runs: number };
}

export interface TaskSummary {
  arms: Record<Arm, ArmSummary>;
  perCase: CaseRow[];
  difference: Difference | null;
}

function mean(xs: readonly number[]): number | null {
  return xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length;
}

function median(xs: readonly number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? (s[mid] ?? null) : ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2;
}

function skillTiming(r: TaskResult, expected: readonly string[]): "before" | "late" | "never" {
  const loaded = r.skills.filter((s) => expected.includes(s.skill));
  if (loaded.some((s) => s.before)) return "before";
  return loaded.length > 0 ? "late" : "never";
}

function countVerdicts(rs: readonly TaskResult[]): Pick<ArmSummary, "correct" | "wrong" | "noValue" | "notFinished"> {
  const n = (v: Verdict): number => rs.filter((r) => r.verdict === v).length;
  return { correct: n("correct"), wrong: n("wrong"), noValue: n("no-value"), notFinished: n("not-finished") };
}

function timings(rs: readonly TaskResult[], byId: ReadonlyMap<string, TaskCase>): Pick<ArmSummary, "skillBefore" | "skillLate" | "skillNever"> {
  const t = { before: 0, late: 0, never: 0 };
  for (const r of rs) t[skillTiming(r, byId.get(r.id)?.skills ?? [])]++;
  return { skillBefore: t.before, skillLate: t.late, skillNever: t.never };
}

export function summariseArm(rs: readonly TaskResult[], cases: readonly TaskCase[]): ArmSummary {
  const byId = new Map(cases.map((c) => [c.id, c]));
  const finished = rs.filter((r) => r.einde === "klaar");
  const calls = finished.map((r) => r.toolCalls);
  const totalCalls = rs.reduce((a, r) => a + r.toolCalls, 0);
  const follow = rs.filter((r) => r.followOk !== null);
  const tokens = rs.flatMap((r) => (r.tokens ? [r.tokens] : []));
  return {
    runs: rs.length,
    ...countVerdicts(rs),
    correctRate: rs.length === 0 ? null : rs.filter((r) => r.verdict === "correct").length / rs.length,
    callsMean: mean(calls),
    callsMedian: median(calls),
    runsWithError: rs.filter((r) => r.errorCalls > 0).length,
    errorCallShare: totalCalls === 0 ? null : rs.reduce((a, r) => a + r.errorCalls, 0) / totalCalls,
    runsWithRaw: rs.filter((r) => r.raw.length > 0).length,
    ...timings(rs, byId),
    followRuns: follow.length,
    followed: follow.filter((r) => r.followOk === true).length,
    tokensInMean: mean(tokens.map((t) => t.in)),
    tokensOutMean: mean(tokens.map((t) => t.out)),
  };
}

function caseRows(results: readonly TaskResult[]): CaseRow[] {
  const groups = new Map<string, TaskResult[]>();
  for (const r of results) {
    const key = `${r.id}\t${r.arm}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  return [...groups]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, rs]) => {
      const first = rs[0] as TaskResult;
      const v = countVerdicts(rs);
      const verdicts = [`${v.correct} correct`, `${v.wrong} wrong`, `${v.noValue} no value`, `${v.notFinished} not finished`]
        .filter((s) => !s.startsWith("0 "))
        .join(", ");
      return { id: first.id, arm: first.arm, correct: v.correct, runs: rs.length, callsMean: mean(rs.filter((r) => r.einde === "klaar").map((r) => r.toolCalls)), verdicts };
    });
}

export function summariseTasks(results: readonly TaskResult[], cases: readonly TaskCase[]): TaskSummary {
  const by = (arm: Arm): TaskResult[] => results.filter((r) => r.arm === arm);
  const arms = { mcp: summariseArm(by("mcp"), cases), skill: summariseArm(by("skill"), cases) };
  const both = arms.mcp.runs > 0 && arms.skill.runs > 0;
  return {
    arms,
    perCase: caseRows(results),
    difference: both
      ? {
          mcp: { correct: arms.mcp.correct, runs: arms.mcp.runs },
          skill: { correct: arms.skill.correct, runs: arms.skill.runs },
        }
      : null,
  };
}

// --- markdown ---------------------------------------------------------------------------------------------------

function table(header: readonly string[], rows: readonly (readonly (string | number)[])[]): string[] {
  return [`| ${header.join(" | ")} |`, `| ${header.map(() => "---").join(" | ")} |`, ...rows.map((r) => `| ${r.join(" | ")} |`)];
}

function fmt(n: number | null, digits = 2): string {
  return n === null ? "-" : String(Math.round(n * 10 ** digits) / 10 ** digits);
}

function pct(n: number | null): string {
  return n === null ? "-" : `${Math.round(n * 1000) / 10}%`;
}

/** The skill rows mean nothing for the mcp arm (no plugin, no skills): shown as n/a. */
function forSkillArm(f: (s: ArmSummary) => number): (s: ArmSummary, arm: Arm) => string | number {
  return (s, arm) => (arm === "mcp" ? "n/a" : f(s));
}

const SUMMARY_ROWS: readonly [string, (s: ArmSummary, arm: Arm) => string | number][] = [
  ["runs", (s) => s.runs],
  ["correct", (s) => s.correct],
  ["wrong value", (s) => s.wrong],
  ["no value", (s) => s.noValue],
  ["not finished", (s) => s.notFinished],
  ["correct rate", (s) => pct(s.correctRate)],
  ["dutch-data calls per run, mean (finished)", (s) => fmt(s.callsMean)],
  ["dutch-data calls per run, median (finished)", (s) => fmt(s.callsMedian)],
  ["runs with an error call", (s) => s.runsWithError],
  ["share of calls that errored", (s) => pct(s.errorCallShare)],
  ["runs using a raw tool", (s) => s.runsWithRaw],
  ["expected skill loaded before the first tool", forSkillArm((s) => s.skillBefore)],
  ["expected skill loaded late", forSkillArm((s) => s.skillLate)],
  ["expected skill never loaded", forSkillArm((s) => s.skillNever)],
  ["follow: followed / runs", (s) => `${s.followed}/${s.followRuns}`],
  ["tokens in, mean", (s) => fmt(s.tokensInMean, 0)],
  ["tokens out, mean", (s) => fmt(s.tokensOutMean, 0)],
];

function differenceLines(d: Difference | null): string[] {
  if (d === null) return ["Only one arm has runs: no difference to show (one arm only).", ""];
  const rate = (x: { correct: number; runs: number }): number => (x.runs === 0 ? 0 : x.correct / x.runs);
  const diff = Math.round((rate(d.skill) - rate(d.mcp)) * 1000) / 10;
  return [
    `skill minus mcp: ${diff >= 0 ? "+" : ""}${diff} percentage points`,
    `(skill ${d.skill.correct}/${d.skill.runs}, mcp ${d.mcp.correct}/${d.mcp.runs})`,
    "",
  ];
}

export function renderTaskMarkdown(s: TaskSummary): string {
  const summary = table(["", "mcp", "skill"], SUMMARY_ROWS.map(([label, f]) => [label, f(s.arms.mcp, "mcp"), f(s.arms.skill, "skill")]));
  const cases = table(
    ["id", "arm", "correct/runs", "mean calls", "verdicts"],
    s.perCase.map((c) => [c.id, c.arm, `${c.correct}/${c.runs}`, fmt(c.callsMean), c.verdicts]),
  );
  return ["## Summary per arm", "", ...summary, "", "## Per case", "", ...cases, "", "## Arm difference", "", ...differenceLines(s.difference)].join("\n");
}
