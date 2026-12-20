import { describe, expect, test } from "bun:test";
import { buildTaskBaseline, type TaskReport } from "../../scripts/evals/task-baseline.ts";
import type { TaskResult } from "../../scripts/evals/task-score.ts";
import type { TaskCase } from "../../scripts/evals/tasks.ts";

const cases: TaskCase[] = [
  { id: "task-cbs-01", vraag: "q", skills: ["cbs-data"], expect: { ids: ["x"], tools: ["t"] }, check: [["cbs", "x"]] },
];

function res(over: Partial<TaskResult>): TaskResult {
  return {
    id: "task-cbs-01", arm: "mcp", run: 1, model: "m", einde: "klaar", ms: 1, calls: [], skills: [], toolCalls: 1, errorCalls: 0,
    raw: [], tokens: { in: 10, out: 2 }, costUsd: 0.5, turns: 2, idsOk: true, valuesOk: true, toolsOk: true, followOk: null,
    followCalled: false, verdict: "correct", answer: "SECRET ANSWER /Users/x", ...over,
  };
}

function report(model: string, date: string, results: TaskResult[]): TaskReport {
  return {
    meta: { date, model, pluginVersion: "1.0.0", runs: 2, claudeVersion: "9.9", set: "tasks", argv: { mcp: ["/Users/x"], skill: [] } },
    results,
  };
}

describe("buildTaskBaseline", () => {
  const reports = [
    report("zz", "2026-12-01T00:00:00Z", [res({}), res({ arm: "skill", verdict: "wrong" })]),
    report("aa", "2026-12-02T00:00:00Z", [res({ run: 1 }), res({ run: 2, verdict: "wrong" })]),
  ];
  const b = buildTaskBaseline(reports, cases);

  test("metadata from the newest report, models sorted", () => {
    expect(b.created).toBe("2026-12-02T00:00:00.000Z");
    expect(b.pluginVersion).toBe("1.0.0");
    expect(b.models["aa"]?.runsPerCase).toBe(2);
    expect(b.cases).toBe(1);
    expect(Object.keys(b.models)).toEqual(["aa", "zz"]);
  });

  test("per model, per arm summary and per case [correct, runs]", () => {
    expect(b.models["aa"]?.arms.mcp).toMatchObject({ runs: 2, correct: 1, wrong: 1 });
    expect(b.models["aa"]?.perCase["task-cbs-01"]).toEqual({ mcp: [1, 2] });
    expect(b.models["zz"]?.perCase["task-cbs-01"]).toEqual({ mcp: [1, 1], skill: [0, 1] });
  });

  test("numbers only: no answers, no paths", () => {
    const text = JSON.stringify(b);
    expect(text).not.toContain("SECRET");
    expect(text).not.toContain("/Users");
  });

  test("reports with different run counts are accepted, each model keeps its own", () => {
    const r3 = report("cc", "2026-12-03T00:00:00Z", [res({})]);
    r3.meta.runs = 3;
    const x = buildTaskBaseline([...reports, r3], cases);
    expect(x.models["cc"]?.runsPerCase).toBe(3);
    expect(x.models["aa"]?.runsPerCase).toBe(2);
    expect("runsPerCase" in x).toBe(false);
  });

  test("two reports for one model are refused", () => {
    expect(() => buildTaskBaseline([reports[0] as TaskReport, reports[0] as TaskReport], cases)).toThrow(/same model/);
  });

  test("no reports", () => expect(() => buildTaskBaseline([], cases)).toThrow());

  test("not a task report", () => {
    const bad = { ...reports[0], meta: { ...(reports[0] as TaskReport).meta, set: "all" } } as unknown as TaskReport;
    expect(() => buildTaskBaseline([bad], cases)).toThrow(/tasks/);
  });
});
