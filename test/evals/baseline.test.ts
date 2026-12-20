import { describe, expect, test } from "bun:test";
import { buildBaseline, type EvalReport } from "../../scripts/evals/baseline.ts";
import type { EvalResult } from "../../scripts/evals/score.ts";
import type { RoutingCase, TriggerCase } from "../../scripts/evals/sets.ts";

function res(over: Partial<EvalResult>): EvalResult {
  return { set: "triggers", id: "x", run: 1, model: "m", skills: [], eersteTool: null, andereTools: [], einde: "klaar", ms: 1, ...over };
}

function report(model: string, results: EvalResult[], over: Record<string, unknown> = {}): EvalReport {
  return {
    meta: {
      date: "2026-12-01T10:00:00.000Z",
      model,
      pluginVersion: "0.5.1",
      runs: 3,
      concurrency: 4,
      claudeVersion: "2.1.353 (Claude Code)",
      argv: ["claude", "/abs/path"],
      ...over,
    },
    results,
  };
}

const T = (id: string, verwacht: string | null, soort: "raak" | "bijna"): TriggerCase => ({ id, vraag: id, verwacht, soort });
const R = (id: string, skills: string[], eerste: string[]): RoutingCase => ({ id, vraag: id, skills, eerste_tool: eerste });

const sets = {
  triggers: new Map<string, TriggerCase[]>([
    ["cbs-data", [T("cbs-raak-01", "cbs-data", "raak"), T("cbs-bijna-01", "politie-data", "bijna"), T("cbs-bijna-02", null, "bijna")]],
    ["politie-data", [T("politie-raak-01", "politie-data", "raak")]],
  ]),
  routing: [R("route-01", ["cbs-data"], ["cbs_query", "cbs_table_info"]), R("route-02", [], ["tk_search"])],
};

const results: EvalResult[] = [
  res({ id: "cbs-raak-01", run: 1, skills: ["cbs-data"] }),
  res({ id: "cbs-raak-01", run: 2, skills: [] }),
  res({ id: "cbs-raak-01", run: 3, einde: "timeout" }),
  res({ id: "cbs-bijna-01", run: 1, skills: ["politie-data"] }),
  res({ id: "cbs-bijna-01", run: 2, skills: ["cbs-data"] }),
  res({ id: "cbs-bijna-02", run: 1, skills: ["cbs-data"] }),
  res({ id: "politie-raak-01", run: 1, skills: ["politie-data"] }),
  res({ set: "routing", id: "route-01", run: 1, eersteTool: "cbs_query", skills: ["cbs-data"] }),
  res({ set: "routing", id: "route-01", run: 2, eersteTool: "tk_search" }),
  res({ set: "routing", id: "route-02", run: 1, eersteTool: null }),
];

describe("buildBaseline", () => {
  const b = buildBaseline([report("sonnet", results)], sets);
  const m = b.models["sonnet"];

  test("header", () => {
    expect(b.created).toBe("2026-12-01T10:00:00.000Z");
    expect(b.pluginVersion).toBe("0.5.1");
    expect(b.claudeVersion).toBe("2.1.353 (Claude Code)");
    expect(b.runsPerCase).toBe(3);
    expect(b.cases).toEqual({ triggers: 4, routing: 2 });
  });

  test("runs, failed and trigger rates", () => {
    expect(m?.runs).toBe(10);
    expect(m?.failed).toBe(1);
    expect(m?.triggers["cbs-data"]).toEqual({ raak: 1, gemist: 1, vals: 2, fout: 1, rate: 0.5 });
    expect(m?.triggers["politie-data"]?.rate).toBe(0.67);
    expect(m?.triggers["rws"]?.rate).toBeNull();
  });

  test("bijna per file", () => {
    expect(m?.bijna["cbs-data"]).toEqual({ runs: 3, fileSkillLoaded: 2, expectedLoaded: 1 });
  });

  test("routing families", () => {
    expect(m?.routing["cbs"]).toEqual({ goed: 1, fout: 1, geen: 0, skillsOk: 1, accuracy: 0.5 });
    expect(m?.routing["tk"]?.accuracy).toBe(0);
    expect(m?.routing["totaal"]).toEqual({ goed: 1, fout: 1, geen: 1, skillsOk: 2, accuracy: 0.33 });
    expect(m?.routing["rws"]).toBeUndefined();
  });

  test("perCase counts failed runs as not ok", () => {
    expect(m?.perCase["cbs-raak-01"]).toEqual([1, 3]);
    expect(m?.perCase["cbs-bijna-01"]).toEqual([1, 2]);
    expect(m?.perCase["cbs-bijna-02"]).toEqual([0, 1]);
    expect(m?.perCase["route-01"]).toEqual([1, 2]);
    expect(m?.perCase["route-02"]).toEqual([0, 1]);
  });

  test("output has only the documented fields", () => {
    const text = JSON.stringify(b);
    expect(text).not.toContain("/abs/path");
    expect(text).not.toContain("argv");
    expect(text).not.toContain("concurrency");
  });

  test("newest date wins, several models", () => {
    const two = buildBaseline(
      [report("a", [], { date: "2026-12-02T00:00:00.000Z" }), report("b", [], { date: "2026-12-01T00:00:00.000Z" })],
      sets,
    );
    expect(two.created).toBe("2026-12-02T00:00:00.000Z");
    expect(Object.keys(two.models).sort()).toEqual(["a", "b"]);
  });

  test("refuses duplicate model, differing runs, no reports", () => {
    expect(() => buildBaseline([report("a", []), report("a", [])], sets)).toThrow(/same model|duplicate/i);
    expect(() => buildBaseline([report("a", []), report("b", [], { runs: 5 })], sets)).toThrow(/runs/);
    expect(() => buildBaseline([], sets)).toThrow();
  });
});
