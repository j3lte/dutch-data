import { describe, expect, test } from "bun:test";
import { parseTaskTranscript } from "../../scripts/evals/task-transcript.ts";

const P = "mcp__plugin_dutch-data_dutch-data__";
const SKILLS: ReadonlySet<string> = new Set(["cbs-data", "rechtspraak", "dutch-data"]);

const use = (id: string, name: string, input: unknown = {}) => ({ type: "tool_use", id, name, input });
const assistant = (...c: unknown[]) => JSON.stringify({ type: "assistant", message: { content: c } });
const user = (...c: unknown[]) => JSON.stringify({ type: "user", message: { content: c } });
const res = (id: string, content: unknown, isError?: boolean) => ({
  type: "tool_result",
  tool_use_id: id,
  content,
  ...(isError === undefined ? {} : { is_error: isError }),
});
const final = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: "result",
    is_error: false,
    result: "Antwoord 42",
    num_turns: 4,
    total_cost_usd: 0.0123,
    usage: { input_tokens: 10, cache_creation_input_tokens: 20, cache_read_input_tokens: 30, output_tokens: 7 },
    ...extra,
  });

describe("parseTaskTranscript", () => {
  const lines = [
    assistant(use("s1", "Skill", { skill: "dutch-data:cbs-data" })),
    user(res("s1", "skill text")),
    assistant(use("t1", "ToolSearch", { query: "x" })),
    user(res("t1", "ok")),
    assistant(use("c1", `${P}cbs_population`, { region: "GM0344" }), use("c2", `${P}cbs_raw`, { a: 1 })),
    user(res("c1", [{ type: "text", text: "tabel 03759ned" }]), res("c2", "kapot", true)),
    assistant(use("c3", `${P}rechtspraak_search`, {}), use("r1", "Read", { file_path: "x" })),
    user(res("c3", "ECLI:NL:HR:2024:1000", false)),
    assistant(use("s2", "Skill", { skill: "rechtspraak" }), use("c4", `${P}overheid_get`, {})),
    final(),
  ];
  const t = parseTaskTranscript(lines, SKILLS);

  test("ordered calls with isError from the matching result", () => {
    expect(t.calls).toEqual([
      { tool: "Skill", isError: false },
      { tool: "ToolSearch", isError: false },
      { tool: "cbs_population", isError: false },
      { tool: "cbs_raw", isError: true },
      { tool: "rechtspraak_search", isError: false },
      { tool: "Read", isError: null },
      { tool: "Skill", isError: null },
      { tool: "overheid_get", isError: null },
    ]);
  });

  test("counts and raw tools", () => {
    expect(t.toolCalls).toBe(4);
    expect(t.errorCalls).toBe(1);
    expect(t.raw).toEqual(["cbs_raw", "overheid_get"]);
  });

  test("skills before and after the first dutch-data call", () => {
    expect(t.skills).toEqual([
      { skill: "cbs-data", before: true },
      { skill: "rechtspraak", before: false },
    ]);
  });

  test("result line", () => {
    expect(t.answer).toBe("Antwoord 42");
    expect(t.resultError).toBe(false);
    expect(t.tokens).toEqual({ in: 60, out: 7 });
    expect(t.costUsd).toBe(0.0123);
    expect(t.turns).toBe(4);
  });

  test("trace: dutch-data calls and results in order, string and array content", () => {
    expect(t.trace).toEqual([
      { kind: "call", tool: "cbs_population", input: JSON.stringify({ region: "GM0344" }) },
      { kind: "call", tool: "cbs_raw", input: JSON.stringify({ a: 1 }) },
      { kind: "result", text: "tabel 03759ned" },
      { kind: "result", text: "kapot" },
      { kind: "call", tool: "rechtspraak_search", input: "{}" },
      { kind: "result", text: "ECLI:NL:HR:2024:1000" },
      { kind: "call", tool: "overheid_get", input: "{}" },
    ]);
  });

  test("no result line: nulls and empty answer", () => {
    const e = parseTaskTranscript([assistant(use("c1", `${P}tk_motions`))], SKILLS);
    expect(e).toMatchObject({ answer: "", resultError: false, tokens: null, costUsd: null, turns: null, toolCalls: 1 });
    expect(e.calls).toEqual([{ tool: "tk_motions", isError: null }]);
  });

  test("result error and missing usage", () => {
    const e = parseTaskTranscript([final({ is_error: true, usage: undefined, total_cost_usd: undefined })], SKILLS);
    expect(e.resultError).toBe(true);
    expect(e.tokens).toBeNull();
    expect(e.costUsd).toBeNull();
  });

  test("garbage lines and unknown skills are ignored", () => {
    const e = parseTaskTranscript(["", "not json", assistant(use("s", "Skill", { skill: "other:thing" }))], SKILLS);
    expect(e.skills).toEqual([]);
    expect(e.calls).toEqual([{ tool: "Skill", isError: null }]);
  });

  test("a skill loaded twice counts once, as first loaded", () => {
    const e = parseTaskTranscript(
      [assistant(use("a", "Skill", { skill: "cbs-data" })), assistant(use("b", `${P}cbs_query`)), assistant(use("c", "Skill", { skill: "cbs-data" }))],
      SKILLS,
    );
    expect(e.skills).toEqual([{ skill: "cbs-data", before: true }]);
  });
});
