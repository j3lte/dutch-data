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
