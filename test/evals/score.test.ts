import { describe, expect, test } from "bun:test";
import {
  renderMarkdown,
  scoreRouting,
  scoreTriggers,
  summarise,
  unreachedTools,
  uncoveredTools,
  type EvalResult,
} from "../../scripts/evals/score.ts";
import type { RoutingCase, TriggerCase } from "../../scripts/evals/sets.ts";

function res(over: Partial<EvalResult>): EvalResult {
  return {
    set: "triggers",
    id: "x",
    run: 1,
    model: "m",
    skills: [],
    eersteTool: null,
    andereTools: [],
    einde: "klaar",
    ms: 1,
    ...over,
  };
}

const T = (id: string, verwacht: string | null, soort: "raak" | "bijna" = "raak"): TriggerCase => ({
  id,
  vraag: id,
  verwacht,
  soort,
});

const SKILLS = ["cbs-data", "tweede-kamer", "dutch-data"];

describe("scoreTriggers", () => {
  const cases = [T("c1", "cbs-data"), T("c2", "cbs-data"), T("n1", null, "bijna"), T("d1", "dutch-data"), T("t1", "tweede-kamer")];

  type Row = { raak: number; gemist: number; vals: number; fout: number };
  const row = (results: EvalResult[], skill: string): Row => {
    const found = scoreTriggers(results, cases, SKILLS).find((r) => r.skill === skill);
    if (!found) throw new Error("no row");
    return found;
  };

  test("raak and gemist", () => {
    const r = [res({ id: "c1", skills: ["cbs-data"] }), res({ id: "c2", skills: [] })];
    expect(row(r, "cbs-data")).toMatchObject({ raak: 1, gemist: 1, vals: 0, fout: 0 });
  });

  test("vals: skill loaded on a case that expects another skill or null", () => {
    const r = [res({ id: "t1", skills: ["cbs-data"] }), res({ id: "n1", skills: ["cbs-data"] })];
    expect(row(r, "cbs-data").vals).toBe(2);
  });

  test("router alongside is vals only when verwacht is null", () => {
    const r = [
      res({ id: "c1", skills: ["dutch-data", "cbs-data"] }),
      res({ id: "n1", skills: ["dutch-data"] }),
    ];
    expect(row(r, "dutch-data").vals).toBe(1);
    expect(row(r, "cbs-data")).toMatchObject({ raak: 1, vals: 0 });
  });

  test("data skill on a router case is not vals", () => {
    const r = [res({ id: "d1", skills: ["dutch-data", "cbs-data"] })];
    expect(row(r, "cbs-data").vals).toBe(0);
    expect(row(r, "dutch-data").raak).toBe(1);
  });

  test("failed run counts only on the verwacht skill's row; null verwacht goes to the (geen) row", () => {
    const r = [res({ id: "c1", einde: "fout" }), res({ id: "n1", einde: "timeout" })];
    const rows = scoreTriggers(r, cases, SKILLS);
    expect(rows.filter((x) => x.fout > 0).map((x) => [x.skill, x.fout])).toEqual([
      ["cbs-data", 1],
      ["(geen)", 1],
    ]);
  });

  test("fout and timeout counted separately and excluded", () => {
    const r = [res({ id: "c1", einde: "fout" }), res({ id: "c2", einde: "timeout", skills: ["cbs-data"] })];
    expect(row(r, "cbs-data")).toMatchObject({ raak: 0, gemist: 0, vals: 0, fout: 2 });
  });

  test("routing results and unknown ids are ignored", () => {
    const r = [res({ set: "routing", id: "c1", skills: ["cbs-data"] }), res({ id: "zzz", skills: ["cbs-data"] })];
    expect(row(r, "cbs-data")).toMatchObject({ raak: 0, gemist: 0, vals: 0, fout: 0 });
  });
});

describe("scoreRouting", () => {
  const cases: RoutingCase[] = [
    { id: "route-01", vraag: "a", skills: [], eerste_tool: ["cbs_population", "cbs_query"] },
    { id: "route-02", vraag: "b", skills: [], eerste_tool: ["tk_motions"] },
    { id: "route-03", vraag: "c", skills: [], eerste_tool: ["dutch_data_sources"] },
  ];
  const r = (id: string, eersteTool: string | null, einde: EvalResult["einde"] = "tool"): EvalResult =>
    res({ set: "routing", id, eersteTool, einde });

  test("goed, fout, geen per family and total", () => {
    const rows = scoreRouting(
      [r("route-01", "cbs_query"), r("route-01", "tk_votes"), r("route-02", null, "klaar"), r("route-03", "dutch_data_sources")],
      cases,
    );
    const by = Object.fromEntries(rows.map((x) => [x.family, x]));
    expect(by["cbs"]).toMatchObject({ goed: 1, fout: 1, geen: 0 });
    expect(by["tk"]).toMatchObject({ goed: 0, fout: 0, geen: 1 });
    expect(by["dutch-data"]).toMatchObject({ goed: 1 });
    expect(by["totaal"]).toMatchObject({ goed: 2, fout: 1, geen: 1 });
  });

  test("skillsOk: every case skill loaded; empty skills are ok", () => {
    const withSkills: RoutingCase[] = [
      { id: "route-01", vraag: "a", skills: ["cbs-data", "dutch-data"], eerste_tool: ["cbs_query"] },
      { id: "route-02", vraag: "b", skills: [], eerste_tool: ["tk_motions"] },
    ];
    const run = (id: string, skills: string[], tool: string): EvalResult => res({ set: "routing", id, skills, eersteTool: tool, einde: "tool" });
    const rows = scoreRouting(
      [run("route-01", ["cbs-data", "dutch-data"], "cbs_query"), run("route-01", ["cbs-data"], "cbs_query"), run("route-02", [], "tk_motions")],
      withSkills,
    );
    const by = Object.fromEntries(rows.map((x) => [x.family, x]));
    expect(by["cbs"]).toMatchObject({ skillsOk: 1 });
    expect(by["tk"]).toMatchObject({ skillsOk: 1 });
    expect(by["totaal"]).toMatchObject({ skillsOk: 2 });
  });

  test("errored runs are excluded", () => {
    const rows = scoreRouting([r("route-01", null, "fout")], cases);
    expect(rows.find((x) => x.family === "totaal")).toMatchObject({ goed: 0, fout: 0, geen: 0 });
  });
});

describe("coverage", () => {
  const registry = ["cbs_population", "cbs_query", "tk_motions"];
  const cases: RoutingCase[] = [{ id: "route-01", vraag: "a", skills: [], eerste_tool: ["cbs_population"] }];
  test("uncoveredTools", () => {
    expect(uncoveredTools(registry, cases)).toEqual(["cbs_query", "tk_motions"]);
  });
  test("unreachedTools", () => {
    expect(unreachedTools(registry, [res({ eersteTool: "tk_motions" }), res({ eersteTool: null })])).toEqual(["cbs_population", "cbs_query"]);
  });
});

describe("renderMarkdown", () => {
  test("tables with headers and rows", () => {
    const md = renderMarkdown(
      summarise(
        [res({ id: "c1", skills: ["cbs-data"] }), res({ set: "routing", id: "route-01", eersteTool: "cbs_query", einde: "tool" })],
        [T("c1", "cbs-data")],
        [{ id: "route-01", vraag: "a", skills: [], eerste_tool: ["cbs_query"] }],
        SKILLS,
      ),
    );
    expect(md).toContain("| skill | raak | gemist | vals | fout |");
    expect(md).toContain("| cbs-data | 1 | 0 | 0 | 0 |");
    expect(md).toContain("| routing family | goed | fout | geen | skills ok |");
    expect(md).toContain("| cbs | 1 | 0 | 0 | 1 |");
    expect(md).toContain("Runs: 2, failed: 0");
  });
});
