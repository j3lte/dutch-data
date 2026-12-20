import { describe, expect, test } from "bun:test";
import { checkOutputs, selectVerifyCases } from "../../scripts/evals/task-verify.ts";
import type { TaskCase } from "../../scripts/evals/tasks.ts";

function task(over: Partial<TaskCase> & { expect?: TaskCase["expect"] }): TaskCase {
  return { id: "task-cbs-01", vraag: "q", skills: ["cbs-data"], expect: { ids: ["03759ned"], tools: ["t"] }, check: [["cbs", "x"]], ...over };
}

describe("checkOutputs", () => {
  test("ok: an id and every value present", () => {
    const t = task({ expect: { ids: ["a-1", "03759NED"], values: [{ value: 374238 }], tools: ["t"] } });
    expect(checkOutputs(t, "tabel 03759ned: 374.238")).toEqual({ ok: true, missing: [] });
  });

  test("drift: id missing", () => {
    const r = checkOutputs(task({}), "niets");
    expect(r.ok).toBe(false);
    expect(r.missing).toEqual(["id (any of 03759ned)"]);
  });

  test("drift: a value missing", () => {
    const t = task({ expect: { values: [{ value: 5 }, { value: 7 }], tools: ["t"] } });
    expect(checkOutputs(t, "5").missing).toEqual(["value 7"]);
  });

  test("checkValues replace expect.values", () => {
    const t = task({ expect: { values: [{ value: 1 }], tools: ["t"] }, checkValues: [{ value: 9, tolerance: 0.5 }] });
    expect(checkOutputs(t, "9,3").ok).toBe(true);
    expect(checkOutputs(t, "1").ok).toBe(false);
  });

  test("regex id", () => {
    const t = task({ expect: { ids: ["/ECLI:NL:HR:\\d+/"], tools: ["t"] } });
    expect(checkOutputs(t, "ECLI:NL:HR:2024").ok).toBe(true);
  });
});

describe("selectVerifyCases", () => {
  const all = [task({ id: "task-cbs-01" }), task({ id: "task-cbs-02" })];
  test("all or by ids", () => {
    expect(selectVerifyCases(all, null)).toHaveLength(2);
    expect(selectVerifyCases(all, ["task-cbs-02"]).map((c) => c.id)).toEqual(["task-cbs-02"]);
  });
});

import { spawnOutcome, verifyCase } from "../../scripts/evals/task-verify.ts";

describe("spawnOutcome", () => {
  const ok = { stdout: "out", stderr: "", status: 0, signal: null, error: undefined };

  test("a clean run", () => expect(spawnOutcome(["cbs", "x"], ok)).toEqual({ output: "out", error: null }));

  test("non-zero exit with the tail of stderr", () => {
    const r = spawnOutcome(["cbs", "x"], { ...ok, stdout: "partial", status: 2, stderr: `${"a".repeat(500)}END` });
    expect(r.output).toBe("partial");
    expect(r.error).toContain("cbs x");
    expect(r.error).toContain("exit 2");
    expect(r.error).toEndWith("END");
    expect(r.error?.length).toBeLessThan(450);
  });

  test("killed by a signal (timeout)", () => {
    expect(spawnOutcome(["a"], { ...ok, status: null, signal: "SIGTERM" }).error).toContain("SIGTERM");
  });

  test("failed to spawn", () => {
    expect(spawnOutcome(["a"], { ...ok, stdout: "", status: null, error: new Error("spawn node ENOENT") }).error).toContain("ENOENT");
  });

  test("missing stdout becomes empty output", () => {
    expect(spawnOutcome(["a"], { ...ok, stdout: null, status: 1 }).output).toBe("");
  });
});

describe("verifyCase", () => {
  const t = task({});
  test("ok when output satisfies and no errors", () => {
    expect(verifyCase(t, [{ output: "03759NED", error: null }])).toEqual({ ok: true, missing: [], errors: [] });
  });
  test("a failed command is drift even when the output would satisfy", () => {
    const r = verifyCase(t, [{ output: "03759NED", error: "cbs x: exit 1" }]);
    expect(r.ok).toBe(false);
    expect(r.errors).toEqual(["cbs x: exit 1"]);
    expect(r.missing).toEqual([]);
  });
  test("outputs are joined across commands", () => {
    const two = task({ expect: { values: [{ value: 1 }, { value: 2 }], tools: ["t"] } });
    expect(verifyCase(two, [{ output: "1", error: null }, { output: "2", error: null }]).ok).toBe(true);
  });
});
