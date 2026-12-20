// Only the pure argv builder is tested: no test may start a `claude` process.
import { describe, expect, test } from "bun:test";
import { claudeArgs } from "../../scripts/evals/claude.ts";

describe("claudeArgs", () => {
  const args = claudeArgs("claude-haiku-5-5", "/plugin");

  test("exact argv", () => {
    expect(args).toEqual([
      "-p",
      "--model",
      "claude-haiku-5-5",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-hook-events",
      "--no-session-persistence",
      "--setting-sources",
      "",
      "--plugin-dir",
      "/plugin",
      "--permission-mode",
      "dontAsk",
      "--allowed-tools",
      "Skill ToolSearch Read Glob Grep",
    ]);
  });

  test("the question is not in argv (stdin only)", () => {
    expect(args.some((a) => a.includes("?"))).toBe(false);
  });
});
