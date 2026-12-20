// Pure parts of task mode in the eval CLI. Nothing here starts a process.
import { describe, expect, test } from "bun:test";
import { parseCli, resumeCommand, selectCases } from "../../scripts/eval-skills.ts";
import { carryOverTasks, expandTaskRuns, selectTasks, taskKey } from "../../scripts/evals/task-run.ts";
import type { TaskResult } from "../../scripts/evals/task-score.ts";
import type { TaskCase } from "../../scripts/evals/tasks.ts";

const t = (id: string, skills: string[]): TaskCase => ({ id, vraag: id, skills, expect: { ids: ["x"], tools: ["a"] }, check: [["cbs", "x"]] });
const tasks = [t("task-cbs-01", ["cbs-data"]), t("task-rs-01", ["rechtspraak"]), t("task-mix-01", ["cbs-data", "rechtspraak"])];

describe("parseCli in task mode", () => {
  test("old defaults are unchanged and carry no arm", () => {
    const o = parseCli([]);
    expect(o.timeoutSeconds).toBe(120);
    expect(o.set).toBe("all");
    expect(o.arm).toBeUndefined();
  });

  test("tasks: default timeout 300, explicit timeout wins", () => {
    expect(parseCli(["--set", "tasks"])).toMatchObject({ set: "tasks", timeoutSeconds: 300 });
    expect(parseCli(["--set", "tasks", "--timeout", "30"]).timeoutSeconds).toBe(30);
    expect(parseCli(["--set", "routing"]).timeoutSeconds).toBe(120);
  });

  test("--arm", () => {
    expect(parseCli(["--set", "tasks", "--arm", "skill"]).arm).toBe("skill");
    expect(parseCli(["--arm", "natural"]).arm).toBe("natural");
    expect(() => parseCli(["--arm", "both"])).toThrow();
  });

  test("--set all and old selection never include tasks", () => {
    const sets = { triggers: new Map(), routing: [{ id: "route-01", vraag: "q", skills: [], eerste_tool: ["a"] }], errors: [] };
    expect(selectCases(sets, parseCli(["--set", "all"])).map((c) => c.id)).toEqual(["route-01"]);
    expect(selectCases(sets, parseCli(["--set", "tasks"]))).toEqual([]);
  });
});

describe("selectTasks", () => {
  const ids = (a: string[]): string[] => selectTasks(tasks, parseCli(["--set", "tasks", ...a])).map((c) => c.id);
  test("all", () => expect(ids([])).toHaveLength(3));
  test("--skill selects tasks whose skills contain it", () => expect(ids(["--skill", "cbs-data"])).toEqual(["task-cbs-01", "task-mix-01"]));
  test("--ids then --limit", () => {
    expect(ids(["--ids", "task-rs-01,task-mix-01"])).toEqual(["task-rs-01", "task-mix-01"]);
    expect(ids(["--limit", "2"])).toEqual(["task-cbs-01", "task-rs-01"]);
  });
});

describe("expandTaskRuns", () => {
  const one = [tasks[0] as TaskCase];
  const key = (j: { id: string; arm: string; run: number }): string => `${j.id}#${j.arm}#${j.run}`;
  test("both arms by default, per run", () => {
    expect(expandTaskRuns(one, 2, ["natural", "skill"], new Set()).map(key)).toEqual([
      "task-cbs-01#natural#1", "task-cbs-01#skill#1", "task-cbs-01#natural#2", "task-cbs-01#skill#2",
    ]);
  });
  test("one arm and resume keys", () => {
    expect(expandTaskRuns(one, 2, ["skill"], new Set(["task-cbs-01#skill#1"])).map(key)).toEqual(["task-cbs-01#skill#2"]);
  });
  test("taskKey", () => expect(taskKey({ id: "a", arm: "skill", run: 3 })).toBe("a#skill#3"));
});

describe("carryOverTasks", () => {
  const r = (id: string): TaskResult => ({ id, arm: "natural", run: 1 }) as TaskResult;
  const report = { meta: { model: "m", runs: 1, set: "tasks" }, results: [r("task-cbs-01"), r("gone")] };
  const known = new Set(["task-cbs-01"]);
  test("keeps known ids", () => expect(carryOverTasks(report, "m", known).map((x) => x.id)).toEqual(["task-cbs-01"]));
  test("other model refused", () => expect(() => carryOverTasks(report, "x", known)).toThrow(/model/));
  test("a non-task report refused", () => {
    expect(() => carryOverTasks({ ...report, meta: { model: "m", runs: 1, set: "all" } }, "m", known)).toThrow(/tasks/);
    expect(() => carryOverTasks({ meta: { model: "m" } }, "m", known)).toThrow();
  });
});

describe("resumeCommand", () => {
  test("keeps --set tasks", () => {
    expect(resumeCommand(["--set", "tasks", "--arm", "skill", "--resume", "old.json"], "n.json")).toBe(
      "bun run eval:skills --set tasks --arm skill --resume n.json",
    );
  });
});
