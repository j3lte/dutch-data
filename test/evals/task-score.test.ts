import { describe, expect, test } from "bun:test";
import { renderTaskMarkdown, summariseArm, summariseTasks, type TaskResult } from "../../scripts/evals/task-score.ts";
import type { TaskCase } from "../../scripts/evals/tasks.ts";

function task(id: string, skills: string[], follow = false): TaskCase {
  return {
    id,
    vraag: id,
    skills,
    expect: { ids: ["x"], tools: ["t"], ...(follow ? { follow: { to: ["t"], id: "e" } } : {}) },
    check: [["cbs", "x"]],
  };
}
const cases = [task("task-cbs-01", ["cbs-data"]), task("task-rs-01", ["rechtspraak"], true)];

function r(over: Partial<TaskResult>): TaskResult {
  return {
    id: "task-cbs-01",
    arm: "mcp",
    run: 1,
    model: "m",
    einde: "klaar",
    ms: 1,
    calls: [],
    skills: [],
    toolCalls: 2,
    errorCalls: 0,
    raw: [],
    tokens: { in: 100, out: 10 },
    costUsd: 0.1,
    turns: 3,
    idsOk: true,
    valuesOk: true,
    toolsOk: true,
    followOk: null,
    followCalled: false,
    verdict: "correct",
    answer: "a",
    ...over,
  };
}

const results: TaskResult[] = [
  r({ skills: [{ skill: "cbs-data", before: true }] }),
  r({ run: 2, verdict: "wrong", toolCalls: 4, errorCalls: 2, raw: ["cbs_raw"], skills: [{ skill: "cbs-data", before: false }] }),
  r({ run: 3, verdict: "no-value", toolCalls: 0, tokens: null }),
  r({ run: 4, verdict: "not-finished", einde: "timeout", toolCalls: 9 }),
  r({ id: "task-rs-01", followOk: true, followCalled: true, toolCalls: 3 }),
  r({ id: "task-rs-01", run: 2, followOk: false, followCalled: true, verdict: "wrong", toolCalls: 3 }),
  r({ arm: "skill", skills: [{ skill: "cbs-data", before: true }], tokens: { in: 300, out: 30 } }),
];

describe("summariseArm", () => {
  const s = summariseArm(results.filter((x) => x.arm === "mcp"), cases);

  test("verdict counts and rate", () => {
    expect(s).toMatchObject({ runs: 6, correct: 2, wrong: 2, noValue: 1, notFinished: 1 });
    expect(s.correctRate).toBeCloseTo(2 / 6, 5);
  });

  test("calls mean and median over finished runs", () => {
    // finished: 2, 4, 0, 3, 3
    expect(s.callsMean).toBeCloseTo(2.4, 5);
    expect(s.callsMedian).toBe(3);
  });

  test("errors and raw", () => {
    expect(s.runsWithError).toBe(1);
    expect(s.errorCallShare).toBeCloseTo(2 / 21, 5);
    expect(s.runsWithRaw).toBe(1);
  });

  test("expected skill before, late, never", () => {
    expect(s).toMatchObject({ skillBefore: 1, skillLate: 1, skillNever: 4 });
  });

  test("follow", () => expect(s).toMatchObject({ followRuns: 2, followed: 1 }));

  test("tokens mean over runs that have them", () => expect(s).toMatchObject({ tokensInMean: 100, tokensOutMean: 10 }));

  test("empty arm", () => {
    expect(summariseArm([], cases)).toMatchObject({ runs: 0, correctRate: null, callsMean: null, callsMedian: null, tokensInMean: null });
  });
});

describe("summariseTasks / renderTaskMarkdown", () => {
  const sum = summariseTasks(results, cases);

  test("arm difference", () => {
    expect(sum.arms.skill.runs).toBe(1);
    expect(sum.difference).toMatchObject({ mcp: { correct: 2, runs: 6 }, skill: { correct: 1, runs: 1 } });
  });

  test("per case rows", () => {
    const row = sum.perCase.find((c) => c.id === "task-cbs-01" && c.arm === "mcp");
    expect(row).toMatchObject({ correct: 1, runs: 4 });
  });

  test("markdown has the sections", () => {
    const md = renderTaskMarkdown(sum);
    for (const h of ["## Summary per arm", "## Per case", "## Arm difference", "task-cbs-01"]) expect(md).toContain(h);
  });

  test("skill rows are n/a in the mcp column only", () => {
    const md = renderTaskMarkdown(sum);
    expect(md).toContain("| expected skill loaded before the first tool | n/a | 1 |");
    expect(md).toContain("skill minus mcp");
  });

  test("no difference with one arm only", () => {
    const only = summariseTasks(results.filter((x) => x.arm === "mcp"), cases);
    expect(only.difference).toBeNull();
    expect(renderTaskMarkdown(only)).toContain("one arm only");
  });
});
