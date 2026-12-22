// Pure parts of the eval CLI. Importing it starts nothing (main only runs as the entry point).
import { describe, expect, test } from "bun:test";
import { carryOver, expandRuns, guarded, parseCli, resumeCommand, runPool, selectCases, wholeRoutingSet } from "../../scripts/eval-skills.ts";
import type { LoadedSets } from "../../scripts/evals/sets.ts";

const sets: LoadedSets = {
  triggers: new Map([
    ["cbs-data", [
      { id: "cbs-raak-01", vraag: "a", verwacht: "cbs-data", soort: "raak" },
      { id: "cbs-bijna-01", vraag: "b", verwacht: null, soort: "bijna" },
    ]],
    ["wetten", [{ id: "wet-raak-01", vraag: "c", verwacht: "wetten", soort: "raak" }]],
  ]),
  routing: [
    { id: "route-01", vraag: "d", skills: ["cbs-data"], eerste_tool: ["cbs_query"] },
    { id: "route-02", vraag: "e", skills: [], eerste_tool: ["tk_motions"] },
  ],
  errors: [],
};

const ids = (o: string[]): string[] => selectCases(sets, parseCli(o)).map((c) => c.id);

describe("parseCli", () => {
  test("defaults", () => {
    expect(parseCli([])).toEqual({
      model: "claude-haiku-5-5",
      set: "all",
      skill: null,
      ids: null,
      limit: null,
      runs: 1,
      concurrency: 3,
      timeoutSeconds: 120,
      resume: null,
      dryRun: false,
      out: ".claude/docs/evals",
      transcripts: false,
    });
  });
  test("values", () => {
    const o = parseCli(["--model", "m", "--set", "routing", "--ids", "a, b", "--limit", "4", "--runs", "2", "--timeout", "30", "--transcripts", "--dry-run"]);
    expect(o).toMatchObject({ model: "m", set: "routing", ids: ["a", "b"], limit: 4, runs: 2, timeoutSeconds: 30, transcripts: true, dryRun: true });
  });
  test.each([["--set", "x"], ["--limit", "0"], ["--runs", "-1"], ["--concurrency", "1.5"], ["--timeout", "abc"]])("bad %s %s", (flag, v) => {
    expect(() => parseCli([flag, v])).toThrow();
  });
  test("unknown flag", () => {
    expect(() => parseCli(["--nope"])).toThrow();
  });
});

describe("selectCases", () => {
  test("all", () => expect(ids([])).toEqual(["cbs-raak-01", "cbs-bijna-01", "wet-raak-01", "route-01", "route-02"]));
  test("--set", () => {
    expect(ids(["--set", "routing"])).toEqual(["route-01", "route-02"]);
    expect(ids(["--set", "triggers"])).toHaveLength(3);
  });
  test("--skill: trigger file plus routing cases listing it", () => {
    expect(ids(["--skill", "cbs-data"])).toEqual(["cbs-raak-01", "cbs-bijna-01", "route-01"]);
  });
  test("--ids", () => expect(ids(["--ids", "wet-raak-01,route-02,nope"])).toEqual(["wet-raak-01", "route-02"]));
  test("--limit applies after filters", () => expect(ids(["--skill", "cbs-data", "--limit", "2"])).toEqual(["cbs-raak-01", "cbs-bijna-01"]));
});

describe("expandRuns", () => {
  const base = selectCases(sets, parseCli(["--set", "routing"]));
  test("runs expand per case", () => {
    expect(expandRuns(base, 2, new Set()).map((j) => `${j.id}#${j.run}`)).toEqual(["route-01#1", "route-01#2", "route-02#1", "route-02#2"]);
  });
  test("resume skips id#run pairs already done", () => {
    expect(expandRuns(base, 2, new Set(["route-01#1", "route-02#2"])).map((j) => `${j.id}#${j.run}`)).toEqual(["route-01#2", "route-02#1"]);
  });
});

describe("resumeCommand / wholeRoutingSet", () => {
  test("replaces an old --resume", () => {
    expect(resumeCommand(["--set", "all", "--resume", "old.json"], "new.json")).toBe("bun run eval:skills --set all --resume new.json");
    expect(resumeCommand(["--resume=old.json"], "n.json")).toBe("bun run eval:skills --resume n.json");
  });
  test("whole set only without filters", () => {
    expect(wholeRoutingSet(parseCli([]))).toBe(true);
    for (const f of [["--skill", "x"], ["--ids", "a"], ["--limit", "3"], ["--set", "triggers"]]) expect(wholeRoutingSet(parseCli(f))).toBe(false);
  });
});

describe("carryOver", () => {
  const r = (id: string): never => ({ set: "routing", id, run: 1, model: "m", skills: [], eersteTool: null, andereTools: [], einde: "klaar", ms: 1 }) as never;
  const report = { meta: { model: "m", runs: 1 }, results: [r("route-01"), r("gone-01")] };
  const known = new Set(["route-01", "route-02"]);

  test("keeps only results whose id still exists", () => {
    expect(carryOver(report, "m", known).map((x) => x.id)).toEqual(["route-01"]);
  });
  test("a different model is refused", () => {
    expect(() => carryOver(report, "other", known)).toThrow(/model/);
  });
  test("runs may differ", () => {
    expect(() => carryOver({ ...report, meta: { model: "m", runs: 5 } }, "m", known)).not.toThrow();
  });
  test("a report without results or meta is refused", () => {
    expect(() => carryOver({}, "m", known)).toThrow();
  });
});

describe("guarded", () => {
  test("a crash in one run stops the pool and keeps the finished runs", async () => {
    let reason: string | null = null;
    const seen: number[] = [];
    const work = guarded(
      async (n: number) => {
        seen.push(n);
        if (n === 3) throw new Error("boom");
        return n;
      },
      (r) => (reason = r),
    );
    const done = await runPool([1, 2, 3, 4, 5], 1, work, () => reason !== null);
    expect(done).toEqual([1, 2]);
    expect(seen).toEqual([1, 2, 3]);
    expect(String(reason)).toBe("the runner crashed: boom");
  });
});
