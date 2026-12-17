import { afterAll, describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { checkServeConfig, ConfigError, loadConfig, readSourceEnv } from "../src/config.ts";
import { startHttpServer } from "../src/mcp/serve.ts";
import { cleanupTempDirs, useTempConfig } from "./helpers.ts";

afterAll(() => cleanupTempDirs());

describe("loadConfig", () => {
  test("defaults", () => {
    const c = loadConfig({});
    expect(c.host).toBe("127.0.0.1");
    expect(c.port).toBe(3000);
    expect(c.mcpPath).toBe("/mcp");
    expect(c.authToken).toBeUndefined();
    expect(c.allowedOrigins).toEqual([]);
    expect(c.rateLimitPerMin).toBe(60);
    expect(c.trustProxy).toBe(false);
    expect(c.trustedProxyHops).toBe(1);
    expect(c.cacheDir).toBe(join(homedir(), ".cache", "dutch-data"));
    expect(c.cacheDisabled).toBe(false);
    expect(c.logLevel).toBe("info");
    expect(c.logLevelSet).toBe(false);
    expect(c.outputFormat).toBe("toon");
    expect(c.rawTools).toBe(true);
    expect(c.sources).toBeUndefined();
    expect(c.sourceEnv).toEqual({});
    expect(Object.isFrozen(c)).toBe(true);
  });

  test("cache dir precedence", () => {
    expect(loadConfig({ XDG_CACHE_HOME: "/x" }).cacheDir).toBe(join("/x", "dutch-data"));
    expect(loadConfig({ XDG_CACHE_HOME: "/x", DUTCH_DATA_CACHE_DIR: "/d" }).cacheDir).toBe("/d");
    expect(loadConfig({ DUTCH_DATA_CACHE_DIR: "/d", CACHE_DIR: "/c" }).cacheDir).toBe("/c");
  });

  test("parses values", () => {
    const c = loadConfig({
      HOST: "0.0.0.0",
      PORT: "8080",
      MCP_PATH: "/s3cr3t",
      AUTH_TOKEN: "tok",
      ALLOWED_ORIGINS: "https://claude.ai, https://chatgpt.com/",
      RATE_LIMIT_PER_MIN: "0",
      TRUST_PROXY: "yes",
      TRUSTED_PROXY_HOPS: "2",
      CACHE_DISABLED: "1",
      LOG_LEVEL: "DEBUG",
      OUTPUT_FORMAT: "json",
    });
    expect(c.port).toBe(8080);
    expect(c.mcpPath).toBe("/s3cr3t");
    expect(c.allowedOrigins).toEqual(["https://claude.ai", "https://chatgpt.com"]);
    expect(c.rateLimitPerMin).toBe(0);
    expect(c.trustProxy).toBe(true);
    expect(c.trustedProxyHops).toBe(2);
    expect(c.cacheDisabled).toBe(true);
    expect(c.logLevel).toBe("debug");
    expect(c.logLevelSet).toBe(true);
    expect(c.outputFormat).toBe("json");
  });

  test("no source keys are read today (SOURCE_ENV is empty)", () => {
    expect(loadConfig({ EXAMPLE_KEY: "k", DUTCH_DATA_EXAMPLE_KEY: "p" }).sourceEnv).toEqual({});
  });

  test.each([
    [{ PORT: "abc" }, "PORT"],
    [{ PORT: "70000" }, "PORT"],
    [{ MCP_PATH: "mcp" }, "MCP_PATH"],
    [{ MCP_PATH: "/healthz" }, "MCP_PATH"],
    [{ TRUSTED_PROXY_HOPS: "0" }, "TRUSTED_PROXY_HOPS"],
    [{ LOG_LEVEL: "loud" }, "LOG_LEVEL"],
    [{ CACHE_DISABLED: "maybe" }, "CACHE_DISABLED"],
    [{ ALLOWED_ORIGINS: "not a url" }, "ALLOWED_ORIGINS"],
    [{ OUTPUT_FORMAT: "xml" }, "OUTPUT_FORMAT"],
    [{ RAW_TOOLS: "sometimes" }, "RAW_TOOLS"],
    [{ RATE_LIMIT_PER_MIN: "-1" }, "RATE_LIMIT_PER_MIN"],
  ])("invalid %p fails naming the variable", (env, name) => {
    expect(() => loadConfig(env)).toThrow(ConfigError);
    expect(() => loadConfig(env)).toThrow(name);
  });
});

// stdio and CLI runs never use the token, so a launcher that left ${AUTH_TOKEN} unexpanded must not stop them
describe("AUTH_TOKEN is checked by serve only", () => {
  test.each(["${user_config.auth_token}", " ${AUTH_TOKEN} ", "short"])("loadConfig (mcp, CLI) accepts %p", (token) => {
    expect(() => loadConfig({ AUTH_TOKEN: token })).not.toThrow();
  });

  test.each([
    ["${user_config.auth_token}", "unexpanded placeholder"],
    [" ${AUTH_TOKEN} ", "unexpanded placeholder"],
    ["short-token", "at least 16 characters"],
    ["0123456789abcde", "at least 16 characters"],
  ])("serve refuses %p", (token, message) => {
    const config = loadConfig({ AUTH_TOKEN: token });
    expect(() => checkServeConfig(config)).toThrow(ConfigError);
    expect(() => checkServeConfig(config)).toThrow("AUTH_TOKEN");
    expect(() => checkServeConfig(config)).toThrow(message);
  });

  test("the short-token refusal suggests a generator and never echoes the token", () => {
    let message = "";
    try {
      checkServeConfig(loadConfig({ AUTH_TOKEN: "hunter2" }));
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain("openssl rand -hex 32");
    expect(message).not.toContain("hunter2");
  });

  test("serve accepts 16 or more characters, or no token", () => {
    expect(() => checkServeConfig(loadConfig({ AUTH_TOKEN: " 0123456789abcdef " }))).not.toThrow();
    expect(() => checkServeConfig(loadConfig({}))).not.toThrow();
    expect(() => checkServeConfig(loadConfig({ AUTH_TOKEN: "" }))).not.toThrow();
  });

  test("startHttpServer refuses a short token before it listens", async () => {
    useTempConfig({ AUTH_TOKEN: "short", PORT: "0" });
    await expect(startHttpServer()).rejects.toBeInstanceOf(ConfigError);
  });
});

// The key plumbing stays for future keyed sources; tested with a local list of names.
describe("readSourceEnv", () => {
  const NAMES = ["EXAMPLE_KEY", "EXAMPLE_SECRET"] as const;
  test("reads <NAME>; empty string = unset; unlisted names are ignored", () => {
    expect(readSourceEnv({ EXAMPLE_KEY: "k", EXAMPLE_SECRET: "", OTHER_KEY: "x" }, NAMES)).toEqual({ EXAMPLE_KEY: "k" });
  });
  test("plugin-prefixed keys win; unexpanded placeholders are unset", () => {
    const env = {
      EXAMPLE_KEY: "shell",
      DUTCH_DATA_EXAMPLE_KEY: "plugin",
      DUTCH_DATA_EXAMPLE_SECRET: "${user_config.example_secret}",
      EXAMPLE_SECRET: "shell",
    };
    expect(readSourceEnv(env, NAMES)).toEqual({ EXAMPLE_KEY: "plugin", EXAMPLE_SECRET: "shell" });
    expect(readSourceEnv({ EXAMPLE_KEY: "${user_config.example_key}" }, NAMES)).toEqual({});
  });
});
