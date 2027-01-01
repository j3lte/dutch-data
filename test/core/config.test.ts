import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { Effect, Exit } from "effect";
import { AppConfig, checkServeConfig, configFromEnv, configLayer, isUnset, loadConfig, parseFormatFlags, publicBase, readKeysFromProxy, readSourceEnv, SOURCE_ENV, withoutSecrets } from "../../src/core/config.ts";
import { ConfigError } from "../../src/core/errors.ts";

type Env = Record<string, string | undefined>;

const read = (env: Env, o?: Parameters<typeof configFromEnv>[1]) =>
  Effect.runPromise(Effect.service(AppConfig).pipe(Effect.provide(configFromEnv(env, o))));
const readExit = (env: Env) => Effect.runPromiseExit(Effect.service(AppConfig).pipe(Effect.provide(configFromEnv(env))));

describe("configFromEnv", () => {
  test("defaults", async () => {
    const c = await read({});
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
    expect(c.keysFromProxy).toEqual([]);
    expect(c.hosted).toBe(false);
    expect(Object.isFrozen(c)).toBe(true);
  });

  test("cache dir precedence", async () => {
    expect((await read({ XDG_CACHE_HOME: "/x" })).cacheDir).toBe(join("/x", "dutch-data"));
    expect((await read({ XDG_CACHE_HOME: "/x", DUTCH_DATA_CACHE_DIR: "/d" })).cacheDir).toBe("/d");
    expect((await read({ DUTCH_DATA_CACHE_DIR: "/d", CACHE_DIR: "/c" })).cacheDir).toBe("/c");
  });

  test("parses values", async () => {
    const c = await read({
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

  test("SOURCE_ENV is the four source keys: DUTCH_DATA_ prefix wins, unknown keys and blanks are ignored", async () => {
    expect(SOURCE_ENV).toEqual(["RDW_APP_TOKEN", "DSO_API_KEY", "DSO_PLANNEN_API_KEY", "KADASTER_BAG_API_KEY"]);
    expect((await read({ EXAMPLE_KEY: "k", DUTCH_DATA_EXAMPLE_KEY: "p" })).sourceEnv).toEqual({});
    expect((await read({ RDW_APP_TOKEN: "plain" })).sourceEnv).toEqual({ RDW_APP_TOKEN: "plain" });
    expect((await read({ RDW_APP_TOKEN: "plain", DUTCH_DATA_RDW_APP_TOKEN: "prefixed" })).sourceEnv).toEqual({ RDW_APP_TOKEN: "prefixed" });
    expect((await read({ RDW_APP_TOKEN: "  ", DUTCH_DATA_RDW_APP_TOKEN: "" })).sourceEnv).toEqual({});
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
  ])("invalid %p fails with a ConfigError naming the variable", async (env, name) => {
    const exit = await readExit(env);
    expect(Exit.isFailure(exit)).toBe(true);
    const err = Exit.isFailure(exit) ? exit.cause.reasons.map((r) => (r as { error?: unknown }).error)[0] : undefined;
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as ConfigError).message).toContain(name);
  });

  test("CACHE_MAX_MB: unset is undefined, a positive whole number is taken", async () => {
    expect((await read({})).cacheMaxMb).toBeUndefined();
    expect((await read({ CACHE_MAX_MB: "" })).cacheMaxMb).toBeUndefined();
    expect((await read({ CACHE_MAX_MB: "75" })).cacheMaxMb).toBe(75);
  });

  test.each(["0", "-5", "1.5", "abc", "12MB", "1e3"])("CACHE_MAX_MB=%p is refused with the exact message", async (raw) => {
    const exit = await readExit({ CACHE_MAX_MB: raw });
    const err = Exit.isFailure(exit) ? (exit.cause.reasons[0] as { error?: ConfigError }).error : undefined;
    expect(err).toBeInstanceOf(ConfigError);
    expect(err?.message).toBe(`CACHE_MAX_MB must be a positive whole number of megabytes, got "${raw}"`);
  });

  test("OUTPUT_FORMAT=xml message is today's", async () => {
    const exit = await readExit({ OUTPUT_FORMAT: "xml" });
    const err = Exit.isFailure(exit) ? (exit.cause.reasons[0] as { error?: ConfigError }).error : undefined;
    expect(err?.message).toBe('OUTPUT_FORMAT must be toon or json, got "xml"');
  });

  test("OUTPUT_FORMAT=json gives json; the outputFormat override wins", async () => {
    expect((await read({ OUTPUT_FORMAT: "json" })).outputFormat).toBe("json");
    const c = await read({ OUTPUT_FORMAT: "json" }, { outputFormat: "toon" });
    expect(c.outputFormat).toBe("toon");
    expect(Object.isFrozen(c)).toBe(true);
  });

  test("processMode defaults to cli; the processMode override sets server", async () => {
    expect((await read({})).processMode).toBe("cli");
    const c = await read({}, { processMode: "server" });
    expect(c.processMode).toBe("server");
    expect(Object.isFrozen(c)).toBe(true);
  });

  test.each<[string | undefined, boolean]>([
    [undefined, true],
    ["", true],
    ["on", true],
    ["true", true],
    ["off", false],
    ["false", false],
    ["0", false],
    ["OFF", false],
  ])("WETTEN_INDEX=%p → wettenIndex %p", async (value, expected) => {
    expect((await read(value === undefined ? {} : { WETTEN_INDEX: value })).wettenIndex).toBe(expected);
  });

  test("WETTEN_INDEX=maybe is a ConfigError naming the variable", async () => {
    const exit = await readExit({ WETTEN_INDEX: "maybe" });
    const err = Exit.isFailure(exit) ? (exit.cause.reasons[0] as { error?: ConfigError }).error : undefined;
    expect(err?.message).toBe('WETTEN_INDEX must be true or false, got "maybe"');
  });

  test("configLayer provides the given config", async () => {
    const config = loadConfig({ PORT: "1234" });
    const c = await Effect.runPromise(Effect.service(AppConfig).pipe(Effect.provide(configLayer(config))));
    expect(c).toBe(config);
  });
});

describe("parseFormatFlags", () => {
  test("--json / --toon", () => {
    expect(parseFormatFlags(["--json"])).toEqual({ format: "json", rest: [] });
    expect(parseFormatFlags(["a", "--toon", "b"])).toEqual({ format: "toon", rest: ["a", "b"] });
    expect(parseFormatFlags(["--json", "--json"])).toEqual({ format: "json", rest: [] });
  });
  test("both is an error", () => {
    expect(parseFormatFlags(["--json", "--toon"])).toEqual({ error: "use either --toon or --json, not both" });
    expect(parseFormatFlags(["--toon", "--json"])).toEqual({ error: "use either --toon or --json, not both" });
  });
  test("unknown flags stay in rest", () => {
    expect(parseFormatFlags(["--x"])).toEqual({ format: undefined, rest: ["--x"] });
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

describe("a malformed key", () => {
  const NAMES = ["EXAMPLE_KEY"] as const;
  test.each(["EXAMPLE_KEY", "DUTCH_DATA_EXAMPLE_KEY"])("%s is named, its value is not", (name) => {
    expect(() => readSourceEnv({ [name]: "fake key" }, NAMES)).toThrow(`${name}: the value has a space`);
    expect(() => readSourceEnv({ [name]: "fake key" }, NAMES)).not.toThrow("fake key");
  });
});

test("withoutSecrets: no source key in either form, no AUTH_TOKEN or MCP_PATH, the rest as it is", () => {
  const env = { PATH: "/bin", KEYS_FROM_PROXY: "RDW_APP_TOKEN", AUTH_TOKEN: "fake", MCP_PATH: "/fake", ...Object.fromEntries(SOURCE_ENV.flatMap((n) => [[n, "fake"], [`DUTCH_DATA_${n}`, "fake"]])) };
  expect(withoutSecrets(env)).toEqual({ PATH: "/bin", KEYS_FROM_PROXY: "RDW_APP_TOKEN" });
  expect(env.AUTH_TOKEN).toBe("fake");
});

describe("isUnset", () => {
  test.each([[undefined], [""], ["  "], ["${user_config.x}"], [" ${X} "]])("%p is unset", (v) => {
    expect(isUnset(v)).toBe(true);
  });
  test.each([["x"], ["${x}y"]])("%p is set", (v) => {
    expect(isUnset(v)).toBe(false);
  });
});

describe("a key value that cannot travel in a header", () => {
  test.each([["fake key-0123456789"], ["fake-key\n0123456789"], ["fake-key\t0123456789"], ["fake-këy-0123456789"], ["fake-key-\u{1f511}"], ["fake-key\u00000123"]])("%j", (value) => {
    for (const env of [{ RDW_APP_TOKEN: value }, { DUTCH_DATA_RDW_APP_TOKEN: value }]) {
      let message = "";
      try {
        loadConfig(env);
      } catch (e) {
        expect(e).toBeInstanceOf(ConfigError);
        message = (e as ConfigError).message;
      }
      // the variable that was read
      expect(message).toBe(`${Object.keys(env)[0]}: the value has a space, line break or other character that an API key cannot have`);
    }
  });
  test("surrounding whitespace is trimmed, every printable ASCII character is accepted", () => {
    const all = Array.from({ length: 0x7e - 0x20 }, (_, i) => String.fromCharCode(0x21 + i)).join("");
    expect(loadConfig({ RDW_APP_TOKEN: ` ${all}\n` }).sourceEnv.RDW_APP_TOKEN).toBe(all);
  });
});

describe("KEYS_FROM_PROXY", () => {
  const NAMES = ["EXAMPLE_KEY", "EXAMPLE_SECRET"] as const;
  test.each([
    ["EXAMPLE_KEY", ["EXAMPLE_KEY"]],
    ["example_key, DUTCH_DATA_Example_Secret", ["EXAMPLE_KEY", "EXAMPLE_SECRET"]],
    [" ,EXAMPLE_KEY,,dutch_data_example_key, ", ["EXAMPLE_KEY"]],
    ["", []],
    ["${KEYS_FROM_PROXY}", []],
  ])("%j", (raw, expected) => {
    expect(readKeysFromProxy({ KEYS_FROM_PROXY: raw }, NAMES)).toEqual(expected as ("EXAMPLE_KEY" | "EXAMPLE_SECRET")[]);
  });
  test("an unknown name lists the known ones and does not repeat the entry (it may be a pasted key)", () => {
    expect(() => readKeysFromProxy({ KEYS_FROM_PROXY: "EXAMPLE_KEY,fake-key-0123456789" }, NAMES)).toThrow(
      new ConfigError({ message: "KEYS_FROM_PROXY: entry 2 is not a known name (known: EXAMPLE_KEY, EXAMPLE_SECRET)" }),
    );
    try {
      readKeysFromProxy({ KEYS_FROM_PROXY: "fake-key-0123456789" }, NAMES);
    } catch (e) {
      expect((e as ConfigError).message).not.toContain("fake-key");
    }
  });
  test("loadConfig reads it; the hosted override applies", async () => {
    expect(loadConfig({ KEYS_FROM_PROXY: "rdw_app_token" }).keysFromProxy).toEqual(["RDW_APP_TOKEN"]);
    expect((await read({}, { hosted: true })).hosted).toBe(true);
  });
});

describe("PUBLIC_URL", () => {
  test.each([
    [{}, undefined],
    [{ PUBLIC_URL: "  " }, undefined],
    [{ PUBLIC_URL: "${user_config.public_url}" }, undefined],
    [{ PUBLIC_URL: " https://mcp.example.org/ " }, "https://mcp.example.org/"],
    // another program's PUBLIC_URL: only `serve` judges it
    [{ PUBLIC_URL: "." }, "."],
  ])("loadConfig keeps %j as set", (env: Env, expected) => {
    expect(loadConfig(env).publicUrl).toBe(expected);
  });

  test.each([
    ["https://mcp.example.org", "https://mcp.example.org"],
    ["https://mcp.example.org/", "https://mcp.example.org"],
    ["https://mcp.example.org/dutch-data/", "https://mcp.example.org/dutch-data"],
    ["https://mcp.example.org/dutch-data//", "https://mcp.example.org/dutch-data"],
    ["https://mcp.example.org:8443/a", "https://mcp.example.org:8443/a"],
    ["http://localhost:3000", "http://localhost:3000"],
    ["http://127.0.0.1:3000/", "http://127.0.0.1:3000"],
    ["http://127.9.8.7", "http://127.9.8.7"],
    ["http://[::1]:3000", "http://[::1]:3000"],
  ])("publicBase(%j)", (raw, expected) => {
    expect(publicBase(raw)).toBe(expected);
  });

  test.each([
    ".",
    "mcp.example.org",
    "ftp://x",
    "http://mcp.example.org",
    "http://127.0.0.1.example.org",
    "http://localhost.example.org",
    "https://u:p@example.org",
    "https://u@example.org",
    "https://example.org/?a=1",
    "https://example.org/?",
    "https://example.org/#x",
    "https://example.org/#",
  ])("publicBase refuses %j", (raw) => {
    expect(() => publicBase(raw)).toThrow(ConfigError);
    expect(() => publicBase(raw)).toThrow(/^PUBLIC_URL /);
  });

  test.each(["https://user:hunter2@example.org", "ftp://user:hunter2@example.org", "http://user:hunter2@[bad"])("never echoes credentials: %j", (raw) => {
    expect(() => publicBase(raw)).toThrow(ConfigError);
    expect(() => publicBase(raw)).not.toThrow(/hunter2/);
  });

  const TOKEN = "made-up-token-0123456789";

  test.each([{}, { AUTH_TOKEN: TOKEN }])("checkServeConfig refuses a bad PUBLIC_URL with %j", (env: Env) => {
    const config = loadConfig({ ...env, PUBLIC_URL: "." });
    expect(() => checkServeConfig(config)).toThrow(ConfigError);
    expect(() => checkServeConfig(config)).toThrow("PUBLIC_URL");
  });

  test.each(["/download", "/download/mcp"])("MCP_PATH %j is refused while PUBLIC_URL is set", (MCP_PATH) => {
    const config = loadConfig({ MCP_PATH, PUBLIC_URL: "https://mcp.example.org" });
    expect(() => checkServeConfig(config)).toThrow(ConfigError);
    expect(() => checkServeConfig(config)).toThrow("MCP_PATH cannot be under /download while PUBLIC_URL is set");
  });

  test.each<[string, string]>([
    ["/mcp", "https://mcp.example.org/mcp"],
    ["/mcp", "https://mcp.example.org/mcp/"],
    ["/mcp/", "https://mcp.example.org/mcp"],
    ["/made-up-secret-path", "https://mcp.example.org/made-up-secret-path"],
    ["/made-up-secret-path", "https://mcp.example.org/base/made-up-secret-path//"],
    ["/a/made-up", "https://mcp.example.org/a/made-up"],
    ["/made up", "https://mcp.example.org/made%20up"],
  ])("MCP_PATH %j at the end of PUBLIC_URL %j is refused, without repeating either", (MCP_PATH, PUBLIC_URL) => {
    const config = loadConfig({ MCP_PATH, PUBLIC_URL });
    expect(() => checkServeConfig(config)).toThrow(ConfigError);
    expect(() => checkServeConfig(config)).toThrow(/^PUBLIC_URL is the address in front of MCP_PATH: leave MCP_PATH out of it$/);
  });

  test.each<[Env]>([
    [{ PUBLIC_URL: "https://mcp.example.org/mcp/base" }],
    [{ PUBLIC_URL: "https://mcp.example.org/xmcp" }],
    [{ PUBLIC_URL: "https://mcp.example.org/dutch-mcp" }],
    [{ PUBLIC_URL: "https://mcp.example.org/a", MCP_PATH: "/b/a" }],
    [{ PUBLIC_URL: "https://mcp.example.org", MCP_PATH: "/" }],
    [{ MCP_PATH: "/download" }],
    [{ MCP_PATH: "/downloads", PUBLIC_URL: "https://mcp.example.org" }],
    [{ PUBLIC_URL: "https://mcp.example.org" }],
  ])("checkServeConfig accepts %j", (env) => {
    expect(() => checkServeConfig(loadConfig(env))).not.toThrow();
  });
});
