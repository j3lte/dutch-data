// Pure argv for the task arms. No test starts a `claude` process.
import { describe, expect, test } from "bun:test";
import { claudeArgs, SKILL_INSTRUCTION, taskArgs } from "../../scripts/evals/claude.ts";

const TOOLS = "Skill ToolSearch Read Glob Grep mcp__plugin_dutch-data_dutch-data";

describe("taskArgs", () => {
  const natural = taskArgs("m", "/p", "natural");
  const skill = taskArgs("m", "/p", "skill");

  test("natural is claudeArgs with the wider allowed tools", () => {
    expect(natural).toEqual([...claudeArgs("m", "/p").slice(0, -1), TOOLS]);
    expect(natural.at(-2)).toBe("--allowed-tools");
  });

  test("skill adds only the system prompt pair, before --allowed-tools", () => {
    expect(SKILL_INSTRUCTION).toBe("Before you use a dutch-data tool, load the dutch-data skill that matches the question.");
    const at = natural.indexOf("--allowed-tools");
    expect(skill).toEqual([...natural.slice(0, at), "--append-system-prompt", SKILL_INSTRUCTION, ...natural.slice(at)]);
    expect(skill.at(-2)).toBe("--allowed-tools");
    expect(skill.at(-1)).toBe(TOOLS);
  });

  test("the old argv is untouched", () => {
    expect(claudeArgs("m", "/p").at(-1)).toBe("Skill ToolSearch Read Glob Grep");
  });
});
