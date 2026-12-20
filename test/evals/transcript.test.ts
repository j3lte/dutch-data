import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { lineEndsRun, parseTranscript } from "../../scripts/evals/transcript.ts";

const PLUGIN_SKILLS: ReadonlySet<string> = new Set(["cbs-data", "tweede-kamer", "dutch-data"]);

function fixture(name: string): string[] {
  return readFileSync(join(import.meta.dirname, "..", "fixtures", "evals", name), "utf8").split("\n");
}

const PREFIX = "mcp__plugin_dutch-data_dutch-data__";

function toolLine(name: string, input: unknown = {}): string {
  return JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name, input }] } });
}

describe("parseTranscript", () => {
  test("skill then tool", () => {
    const t = parseTranscript(fixture("skill-then-tool.jsonl"), PLUGIN_SKILLS);
    expect(t.skills).toEqual(["tweede-kamer"]);
    expect(t.eersteTool).toBe("tk_motions");
    expect(t.andereTools).toEqual([]);
    expect(t.init?.mcpServers[0]?.name).toBe("plugin:dutch-data:dutch-data");
    expect(t.hookEvents).toBe(0);
    expect(t.result).toBeNull();
  });

  test("tool without skill", () => {
    const t = parseTranscript(fixture("tool-without-skill.jsonl"), PLUGIN_SKILLS);
    expect(t.skills).toEqual([]);
    expect(t.eersteTool).toBe("cbs_population");
  });

  test("no tool: result line parsed", () => {
    const t = parseTranscript(fixture("no-tool.jsonl"), PLUGIN_SKILLS);
    expect(t.eersteTool).toBeNull();
    expect(t.result?.isError).toBe(false);
    expect(t.result?.text.length).toBeGreaterThan(0);
  });

  test("blank and non-JSON lines are ignored", () => {
    const t = parseTranscript(["", "not json", "[1]", "null", toolLine(`${PREFIX}cbs_codes`)], PLUGIN_SKILLS);
    expect(t.eersteTool).toBe("cbs_codes");
    expect(t.init).toBeNull();
  });

  test("skills: prefix stripped, unknown ignored, unique, in order, also after the first tool", () => {
    const lines = [
      toolLine("Skill", { skill: "dutch-data:dutch-data" }),
      toolLine("Skill", { skill: "cbs-data" }),
      toolLine("Skill", { skill: "dutch-data:cbs-data" }),
      toolLine("Skill", { skill: "deep-research" }),
      toolLine(`${PREFIX}cbs_codes`),
      toolLine("Skill", { skill: "dutch-data:tweede-kamer" }),
    ];
    expect(parseTranscript(lines, PLUGIN_SKILLS).skills).toEqual(["dutch-data", "cbs-data", "tweede-kamer"]);
  });

  test("andereTools: only before the first dutch-data tool, unique, no Skill/ToolSearch", () => {
    const lines = [
      toolLine("ToolSearch"),
      toolLine("WebSearch"),
      toolLine("Skill", { skill: "cbs-data" }),
      toolLine("Bash"),
      toolLine("WebSearch"),
      toolLine(`${PREFIX}cbs_codes`),
      toolLine("Read"),
    ];
    const t = parseTranscript(lines, PLUGIN_SKILLS);
    expect(t.andereTools).toEqual(["WebSearch", "Bash"]);
    expect(t.eersteTool).toBe("cbs_codes");
  });

  test("hook events counted by subtype prefix", () => {
    const hook = (subtype: string): string => JSON.stringify({ type: "system", subtype });
    const t = parseTranscript([hook("hook_started"), hook("hook_response"), hook("other")], PLUGIN_SKILLS);
    expect(t.hookEvents).toBe(2);
  });

  test("rate limit events: only rejected counts", () => {
    const ev = (status: string): string => JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status } });
    expect(parseTranscript([ev("allowed")], PLUGIN_SKILLS).rateLimited).toBe(false);
    expect(parseTranscript([ev("allowed_warning")], PLUGIN_SKILLS).rateLimited).toBe(false);
    expect(parseTranscript([ev("allowed"), ev("rejected")], PLUGIN_SKILLS).rateLimited).toBe(true);
    expect(parseTranscript(["{\"type\":\"rate_limit_event\"}"], PLUGIN_SKILLS).rateLimited).toBe(false);
  });

  test("error result", () => {
    const line = JSON.stringify({ type: "result", is_error: true, result: "Usage limit reached" });
    expect(parseTranscript([line], PLUGIN_SKILLS).result).toEqual({ isError: true, text: "Usage limit reached" });
  });
});

describe("lineEndsRun", () => {
  test("first dutch-data tool use ends with tool", () => {
    expect(lineEndsRun(JSON.parse(toolLine(`${PREFIX}tk_votes`)))).toBe("tool");
  });
  test("other tools and Skill do not end the run", () => {
    expect(lineEndsRun(JSON.parse(toolLine("Skill", { skill: "x" })))).toBeNull();
    expect(lineEndsRun(JSON.parse(toolLine("ToolSearch")))).toBeNull();
  });
  test("result ends with result", () => {
    expect(lineEndsRun({ type: "result", is_error: false, result: "x" })).toBe("result");
  });
  test("junk is null", () => {
    expect(lineEndsRun(null)).toBeNull();
    expect(lineEndsRun("x")).toBeNull();
    expect(lineEndsRun({ type: "system" })).toBeNull();
  });
});
