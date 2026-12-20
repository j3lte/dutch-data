// Pure argv for the task arms. No test starts a `claude` process.
import { describe, expect, test } from "bun:test";
import { claudeArgs, mcpConfigJson, SKILL_INSTRUCTION, taskArgs } from "../../scripts/evals/claude.ts";

const TOOLS = "Skill ToolSearch Read Glob Grep mcp__plugin_dutch-data_dutch-data";

describe("taskArgs", () => {
  const mcp = taskArgs("m", "/p", "mcp", "/tmp/c/mcp.json");
  const skill = taskArgs("m", "/p", "skill");

  test("mcp: claudeArgs with --plugin-dir replaced by --mcp-config, wider allowed tools", () => {
    const old = claudeArgs("m", "/p");
    const at = old.indexOf("--plugin-dir");
    expect(mcp).toEqual([...old.slice(0, at), "--mcp-config", "/tmp/c/mcp.json", ...old.slice(at + 2, -1), TOOLS]);
    expect(mcp).not.toContain("--plugin-dir");
    expect(mcp).not.toContain("--strict-mcp-config");
    expect(mcp.at(-2)).toBe("--allowed-tools");
  });

  test("mcp without a file shows a placeholder", () => {
    expect(taskArgs("m", "/p", "mcp")).toContain("<mcp-config>");
  });

  test("skill: plugin argv plus only the system prompt pair, before --allowed-tools", () => {
    expect(SKILL_INSTRUCTION).toBe("Before you use a dutch-data tool, load the dutch-data skill that matches the question.");
    const base = [...claudeArgs("m", "/p").slice(0, -1), TOOLS];
    const at = base.indexOf("--allowed-tools");
    expect(skill).toEqual([...base.slice(0, at), "--append-system-prompt", SKILL_INSTRUCTION, ...base.slice(at)]);
    expect(skill.at(-1)).toBe(TOOLS);
    expect(skill).toContain("--plugin-dir");
  });

  test("the old argv is untouched", () => {
    expect(claudeArgs("m", "/p").at(-1)).toBe("Skill ToolSearch Read Glob Grep");
  });
});

describe("mcpConfigJson", () => {
  test("the server alone, named like the plugin's, with the plugin's defaults", () => {
    expect(JSON.parse(mcpConfigJson("/repo"))).toEqual({
      mcpServers: {
        "plugin_dutch-data_dutch-data": {
          command: "bun",
          args: ["/repo/dist/dutch-data.js", "mcp"],
          env: { OUTPUT_FORMAT: "toon", RAW_TOOLS: "true", SOURCES: "" },
        },
      },
    });
  });
});
