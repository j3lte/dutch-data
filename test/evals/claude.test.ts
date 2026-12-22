// Only the pure argv builder is tested: no test may start a `claude` process.
import { describe, expect, test } from "bun:test";
import { childEnv, claudeArgs, killGroup } from "../../scripts/evals/claude.ts";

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

describe("childEnv", () => {
  test("sets the four fixed keys", () => {
    const env = childEnv({}, "/cache");
    expect(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
    expect(env.ENABLE_CLAUDEAI_MCP_SERVERS).toBe("false");
    expect(env.WETTEN_INDEX).toBe("off");
    expect(env.CACHE_DIR).toBe("/cache");
  });

  test("fixed values override the base", () => {
    const env = childEnv(
      {
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: "0",
        ENABLE_CLAUDEAI_MCP_SERVERS: "true",
        WETTEN_INDEX: "on",
        CACHE_DIR: "/other",
      },
      "/cache",
    );
    expect(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
    expect(env.ENABLE_CLAUDEAI_MCP_SERVERS).toBe("false");
    expect(env.WETTEN_INDEX).toBe("off");
    expect(env.CACHE_DIR).toBe("/cache");
  });

  test("keeps unrelated base keys", () => {
    expect(childEnv({ HOME: "/h", PATH: "/bin" }, "/c")).toMatchObject({ HOME: "/h", PATH: "/bin" });
  });
});

describe("killGroup", () => {
  function failing(code: string): () => never {
    return () => {
      throw Object.assign(new Error(`kill() failed: ${code}`), { code });
    };
  }

  test("signals the group, not the process", () => {
    const calls: [number, string][] = [];
    killGroup(42, "SIGTERM", (pid, signal) => calls.push([pid, signal]));
    expect(calls).toEqual([[-42, "SIGTERM"]]);
  });

  test.each(["ESRCH", "EPERM"])("a group that is gone (%s) is fine", (code) => {
    expect(() => killGroup(42, "SIGKILL", failing(code))).not.toThrow();
  });

  test("any other failure is thrown", () => {
    expect(() => killGroup(42, "SIGKILL", failing("EINVAL"))).toThrow("EINVAL");
  });
});
