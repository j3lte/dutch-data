import { describe, expect, test } from "bun:test";
import { regradeReport, regradeResult } from "../../scripts/evals/task-regrade.ts";
import type { TaskResult } from "../../scripts/evals/task-score.ts";
import type { TaskCase } from "../../scripts/evals/tasks.ts";

const P = "mcp__plugin_dutch-data_dutch-data__";
const SKILLS: ReadonlySet<string> = new Set(["cbs-data"]);
const task: TaskCase = { id: "task-ndw-01", vraag: "q", skills: ["cbs-data"], expect: { values: [{ value: 10 }], tools: ["ndw_matrix_signs"] }, check: [["ndw", "x"]] };

const lines = (answer: string): string[] => [
  JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "a", name: `${P}ndw_matrix_signs`, input: {} }] } }),
  JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", content: "x" }] } }),
  JSON.stringify({ type: "result", is_error: false, result: answer }),
];

const old: TaskResult = {
  id: task.id, arm: "mcp", run: 1, model: "m", einde: "klaar", ms: 7, calls: [], skills: [], toolCalls: 99, errorCalls: 0, raw: [],
  tokens: { in: 1, out: 1 }, costUsd: 0.1, turns: 2, idsOk: true, valuesOk: false, toolsOk: false, followOk: null, followCalled: false,
  verdict: "wrong", answer: "Ten gantries",
};

describe("regradeResult", () => {
  test("only the grade fields change", () => {
    const r = regradeResult(old, task, lines("Ten gantries"), SKILLS);
    expect(r).toMatchObject({ valuesOk: true, toolsOk: true, verdict: "correct", toolCalls: 99, ms: 7, answer: "Ten gantries", tokens: { in: 1, out: 1 } });
  });

  test("einde from the stored result is kept (not finished stays not finished)", () => {
    expect(regradeResult({ ...old, einde: "timeout" }, task, lines("Ten gantries"), SKILLS).verdict).toBe("not-finished");
  });

  test("the answer is read from the transcript", () => {
    expect(regradeResult(old, task, lines("Geen idee, 5"), SKILLS).verdict).toBe("wrong");
  });
});

describe("regradeReport", () => {
  const b: TaskResult = { ...old, run: 2, verdict: "correct", valuesOk: true, toolsOk: true };
  const read = (id: string, arm: string, run: number): string[] | null => (run === 3 ? null : lines("Ten gantries"));

  test("lists changed verdicts and keeps the rest", () => {
    const out = regradeReport([old, b], new Map([[task.id, task]]), read, SKILLS);
    expect(out.changes).toEqual(["task-ndw-01#mcp#1 wrong -> correct"]);
    expect(out.missing).toEqual([]);
    expect(out.results.map((r) => r.verdict)).toEqual(["correct", "correct"]);
  });

  test("a missing transcript is reported", () => {
    const out = regradeReport([{ ...old, run: 3 }], new Map([[task.id, task]]), read, SKILLS);
    expect(out.missing).toEqual(["task-ndw-01#mcp#3"]);
  });

  test("a task that no longer exists keeps its result untouched", () => {
    const out = regradeReport([old], new Map(), read, SKILLS);
    expect(out.results).toEqual([old]);
    expect(out.skipped).toEqual(["task-ndw-01#mcp#1"]);
  });
});
