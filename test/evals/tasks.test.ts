import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTasks, validateTasks } from "../../scripts/evals/tasks.ts";
import { loadSets, pluginSkillNames, registryToolNames, registrySourceIds } from "../../scripts/evals/sets.ts";

const skills = new Set(["cbs-data", "rechtspraak"]);
const tools = new Set(["cbs_population", "cbs_query", "rechtspraak_ruling"]);
const srcs = new Set(["cbs", "rechtspraak", "sources"]);

function good(): Record<string, unknown> {
  return {
    id: "task-cbs-01",
    vraag: "Hoeveel inwoners had Amsterdam begin 2024?",
    skills: ["cbs-data"],
    expect: { ids: ["03759ned"], values: [{ value: 1 }, { value: 12.5, tolerance: 0.1 }], tools: ["cbs_population"] },
    check: [["cbs", "population", "--region", "GM0363"]],
  };
}

const errs = (c: unknown): string[] => validateTasks([c], skills, tools, srcs);
const mod = (f: (c: Record<string, unknown>) => void): Record<string, unknown> => {
  const c = good();
  f(c);
  return c;
};

describe("validateTasks", () => {
  test("a good case and an empty array pass", () => {
    expect(errs(good())).toEqual([]);
    expect(validateTasks([], skills, tools, srcs)).toEqual([]);
  });

  test("full case with follow (string and array) and checkValues passes", () => {
    for (const id of ["ECLI:NL:HR:2024:1000", ["ECLI:A", "ECLI:B"]]) {
      const c = mod((o) => {
        o["id"] = "task-rs-01";
        o["skills"] = ["rechtspraak"];
        o["expect"] = { ids: ["/ECLI:NL:HR:\\d{4}:1000/i"], tools: ["cbs_query"], follow: { to: ["rechtspraak_ruling"], id } };
        o["checkValues"] = [{ value: 3 }];
      });
      expect(errs(c)).toEqual([]);
    }
  });

  test.each(["rdw", "pdok", "lucht", "bm", "raad", "alg", "woo", "duo", "rivm", "kies", "rce", "roo", "cbg"])("id prefix %s passes", (prefix) => {
    expect(errs(mod((o) => (o["id"] = `task-${prefix}-01`)))).toEqual([]);
  });

  test("not an array", () => expect(validateTasks({}, skills, tools, srcs)).toHaveLength(1));
  test("not an object", () => expect(errs("x")).toHaveLength(1));

  test.each([
    ["missing key", (c: Record<string, unknown>) => delete c["check"]],
    ["extra key", (c: Record<string, unknown>) => (c["extra"] = 1)],
    ["bad id", (c: Record<string, unknown>) => (c["id"] = "task-xyz-01")],
    ["bad id number", (c: Record<string, unknown>) => (c["id"] = "task-cbs-1")],
    ["empty vraag", (c: Record<string, unknown>) => (c["vraag"] = "")],
    ["vraag starts with dash", (c: Record<string, unknown>) => (c["vraag"] = "-x")],
    ["vraag too long", (c: Record<string, unknown>) => (c["vraag"] = "x".repeat(401))],
    ["empty skills", (c: Record<string, unknown>) => (c["skills"] = [])],
    ["unknown skill", (c: Record<string, unknown>) => (c["skills"] = ["nope"])],
    ["expect extra key", (c: Record<string, unknown>) => (c["expect"] = { ids: ["a"], tools: ["cbs_query"], x: 1 })],
    ["tools empty", (c: Record<string, unknown>) => (c["expect"] = { ids: ["a"], tools: [] })],
    ["tools missing", (c: Record<string, unknown>) => (c["expect"] = { ids: ["a"] })],
    ["unknown tool", (c: Record<string, unknown>) => (c["expect"] = { ids: ["a"], tools: ["nope"] })],
    ["no ids or values", (c: Record<string, unknown>) => (c["expect"] = { tools: ["cbs_query"] })],
    ["empty ids and values", (c: Record<string, unknown>) => (c["expect"] = { ids: [], values: [], tools: ["cbs_query"] })],
    ["empty id string", (c: Record<string, unknown>) => (c["expect"] = { ids: [""], tools: ["cbs_query"] })],
    ["regex does not compile", (c: Record<string, unknown>) => (c["expect"] = { ids: ["/(/"], tools: ["cbs_query"] })],
    ["value NaN-ish", (c: Record<string, unknown>) => (c["expect"] = { values: [{ value: "1" }], tools: ["cbs_query"] })],
    ["negative tolerance", (c: Record<string, unknown>) => (c["expect"] = { values: [{ value: 1, tolerance: -1 }], tools: ["cbs_query"] })],
    ["value extra key", (c: Record<string, unknown>) => (c["expect"] = { values: [{ value: 1, x: 1 }], tools: ["cbs_query"] })],
    ["follow unknown tool", (c: Record<string, unknown>) => (c["expect"] = { ids: ["a"], tools: ["cbs_query"], follow: { to: ["nope"], id: "x" } })],
    ["follow empty to", (c: Record<string, unknown>) => (c["expect"] = { ids: ["a"], tools: ["cbs_query"], follow: { to: [], id: "x" } })],
    ["follow empty id", (c: Record<string, unknown>) => (c["expect"] = { ids: ["a"], tools: ["cbs_query"], follow: { to: ["cbs_query"], id: "" } })],
    ["follow empty id array", (c: Record<string, unknown>) => (c["expect"] = { ids: ["a"], tools: ["cbs_query"], follow: { to: ["cbs_query"], id: [] } })],
    ["follow id array with empty", (c: Record<string, unknown>) => (c["expect"] = { ids: ["a"], tools: ["cbs_query"], follow: { to: ["cbs_query"], id: ["a", ""] } })],
    ["check empty", (c: Record<string, unknown>) => (c["check"] = [])],
    ["check empty argv", (c: Record<string, unknown>) => (c["check"] = [[]])],
    ["check unknown source", (c: Record<string, unknown>) => (c["check"] = [["nope", "x"]])],
    ["check non-string", (c: Record<string, unknown>) => (c["check"] = [["cbs", 1]])],
    ["checkValues bad", (c: Record<string, unknown>) => (c["checkValues"] = [{ value: "x" }])],
    ["path in vraag", (c: Record<string, unknown>) => (c["vraag"] = "Lees /Users/x/y")],
    ["session in vraag", (c: Record<string, unknown>) => (c["vraag"] = "Wat is session_abc")],
    ["email in vraag", (c: Record<string, unknown>) => (c["vraag"] = "Mail a@b.nl")],
    ["email in check", (c: Record<string, unknown>) => (c["check"] = [["cbs", "a@b.nl"]])],
    ["path in check", (c: Record<string, unknown>) => (c["check"] = [["cbs", "/Users/x"]])],
  ])("rejects: %s", (_name, f) => {
    expect(errs(mod(f)).length).toBeGreaterThan(0);
  });

  test("sources is an allowed first check item", () => {
    expect(errs(mod((c) => (c["check"] = [["sources"]])))).toEqual([]);
  });
});

describe("loadTasks", () => {
  function fixtureRoot(tasks: unknown, desc = "x"): string {
    const tmp = mkdtempSync(join(tmpdir(), "dd-tasks-"));
    mkdirSync(join(tmp, "skills", "cbs-data"), { recursive: true });
    mkdirSync(join(tmp, "evals"), { recursive: true });
    writeFileSync(join(tmp, "skills", "cbs-data", "SKILL.md"), `---\nname: cbs-data\ndescription: ${desc}\n---\n`);
    if (tasks !== undefined) writeFileSync(join(tmp, "evals", "tasks.json"), JSON.stringify(tasks));
    return tmp;
  }
  const withRoot = (tasks: unknown, desc: string | undefined, f: (root: string) => void): void => {
    const root = fixtureRoot(tasks, desc);
    try {
      f(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  test("missing file means no tasks", () => withRoot(undefined, undefined, (r) => expect(loadTasks(r, [])).toEqual({ tasks: [], errors: [] })));

  test("valid file loads", () => withRoot([good()], undefined, (r) => {
    const l = loadTasks(r, []);
    expect(l.errors).toEqual([]);
    expect(l.tasks).toHaveLength(1);
  }));

  test("duplicate vraag against another set is reported once, for the task", () => withRoot([good()], undefined, (r) => {
    const l = loadTasks(r, [{ id: "route-01", vraag: "Hoeveel inwoners had Amsterdam begin 2024?" }]);
    expect(l.errors.some((e) => e.includes("duplicate question"))).toBe(true);
  }));

  test("duplicate id against another set", () => withRoot([good()], undefined, (r) => {
    expect(loadTasks(r, [{ id: "task-cbs-01", vraag: "heel iets anders" }]).errors.some((e) => e.includes("duplicate id"))).toBe(true);
  }));

  test("duplicates among the other sets alone are not this loader's business", () => withRoot([], undefined, (r) => {
    expect(loadTasks(r, [{ id: "a", vraag: "zelfde" }, { id: "a", vraag: "zelfde" }]).errors).toEqual([]);
  }));

  test("copies a quoted description phrase", () => withRoot([good()], 'Use for "hoeveel inwoners had amsterdam begin 2024"', (r) => {
    expect(loadTasks(r, []).errors.some((e) => e.includes("copies a quoted phrase"))).toBe(true);
  }));

  test("invalid JSON is an error", () => {
    const root = fixtureRoot(undefined);
    try {
      writeFileSync(join(root, "evals", "tasks.json"), "{");
      expect(loadTasks(root, []).errors).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("evals/tasks.json (the real file)", () => {
  test("valid against the registry, skills and the other sets", () => {
    const root = join(import.meta.dirname, "..", "..");
    expect(pluginSkillNames(root).size).toBeGreaterThan(0);
    expect(registryToolNames().size).toBeGreaterThan(0);
    expect(registrySourceIds().has("cbs")).toBe(true);
    const sets = loadSets(root);
    const others = [...[...sets.triggers.values()].flat(), ...sets.routing];
    expect(loadTasks(root, others).errors).toEqual([]);
  });
});
