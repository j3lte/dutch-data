import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkMcpArmIsolation, checkToolNames } from "../../scripts/evals/isolation.ts";
import { parseTranscript, type InitInfo, type Transcript } from "../../scripts/evals/transcript.ts";

const SKILLS: ReadonlySet<string> = new Set(["cbs-data", "dutch-data"]);
const OPTS = { personalSkills: new Set(["my-skill"]) };
const SERVER = "plugin_dutch-data_dutch-data";

function mcpTranscript(change: (i: InitInfo, t: Transcript) => void = () => undefined): Transcript {
  const lines = readFileSync(join(import.meta.dirname, "..", "fixtures", "evals", "skill-then-tool.jsonl"), "utf8").split("\n");
  const t = parseTranscript(lines, SKILLS);
  if (!t.init) throw new Error("no init");
  t.init.mcpServers = [{ name: SERVER, status: "connected" }];
  t.init.plugins = t.init.plugins.filter((p) => p.path === "builtin");
  t.init.skills = t.init.skills.filter((s) => !s.startsWith("dutch-data:"));
  change(t.init, t);
  return t;
}

const problems = (c?: (i: InitInfo, t: Transcript) => void): string => checkMcpArmIsolation(mcpTranscript(c), OPTS).join("\n");

describe("checkMcpArmIsolation", () => {
  test("a clean mcp run", () => expect(checkMcpArmIsolation(mcpTranscript(), OPTS)).toEqual([]));
  test("no init", () => expect(checkMcpArmIsolation(parseTranscript([], SKILLS), OPTS)).toHaveLength(1));
  test("wrong server name", () => expect(problems((i) => (i.mcpServers = [{ name: "plugin:dutch-data:dutch-data", status: "connected" }]))).toContain("mcp servers"));
  test("extra server", () => expect(problems((i) => i.mcpServers.push({ name: "x", status: "connected" }))).toContain("mcp servers"));
  test("not connected", () => expect(problems((i) => (i.mcpServers = [{ name: SERVER, status: "failed" }]))).toContain("connected"));
  test("an external plugin", () => expect(problems((i) => i.plugins.push({ name: "dutch-data", path: "/p", source: "dutch-data@inline" }))).toContain("plugin"));
  test("a dutch-data skill", () => expect(problems((i) => i.skills.push("dutch-data:cbs-data"))).toContain("dutch-data:cbs-data"));
  test("a foreign namespaced skill", () => expect(problems((i) => i.skills.push("other:s"))).toContain("other:s"));
  test("a personal skill", () => expect(problems((i) => i.skills.push("my-skill"))).toContain("my-skill"));
  test("memory paths", () => expect(problems((i) => (i.memoryPaths = { a: "/x" }))).toContain("memory"));
  test("hook events", () => expect(problems((_i, t) => (t.hookEvents = 2))).toContain("hook"));
});

describe("checkToolNames", () => {
  const init = (tools: string[] | undefined): InitInfo => ({ ...(mcpTranscript().init as InitInfo), ...(tools ? { tools } : {}) });

  test("dutch-data and claude-code-remote tools are fine, so are built-ins", () => {
    expect(checkToolNames(init(["Read", "mcp__plugin_dutch-data_dutch-data__cbs_query", "mcp__claude-code-remote__list_events"]))).toEqual([]);
  });
  test("the fixture's tools are clean", () => expect(checkToolNames(mcpTranscript().init as InitInfo)).toEqual([]));
  test("a connector tool is a problem", () => {
    const p = checkToolNames(init(["Read", "mcp__claude_ai_Google_Drive__search_files", "mcp__plugin_dutch-data_dutch-data__x"]));
    expect(p).toHaveLength(1);
    expect(p[0]).toContain("mcp__claude_ai_Google_Drive__search_files");
  });
  test("a lookalike prefix is a problem", () => {
    expect(checkToolNames(init(["mcp__plugin_dutch-data_dutch-data2__x"]))).toHaveLength(1);
  });
  test("no tools list: nothing to check", () => expect(checkToolNames(init(undefined))).toEqual([]));
});
