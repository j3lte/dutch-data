import { describe, expect, test } from "bun:test";
import { Cause, Effect, Exit } from "effect";
import { Cache } from "../../src/core/cache/cache.ts";
import { AppConfig, loadConfig, type Config, type SourceEnvName } from "../../src/core/config.ts";
import { isCounted, isFallbackEligible, ToolInputError, UpstreamError } from "../../src/core/errors.ts";
import { Upstream, type RequestSpec } from "../../src/core/http/upstream.ts";
import { howToSetKey, keyGap, keyGapReason, keyNeeded, keyRefused, keyState, keyUsable, optionalKeyNames, withKey, withOptionalKey, type KeyInfo } from "../../src/core/keys.ts";
import { json, runTest, runTestExit, testSession, text, world } from "../support/effect.ts";

const NAME = "FAKE_API_KEY" as SourceEnvName;
const VALUE = "fake-key-0123456789";
const KEY: KeyInfo = { name: NAME, header: "x-api-key", hosts: ["api.example.org"], unlocks: "the fake tools", request: "https://example.org/request" };
const OTHER: KeyInfo = { name: "OTHER_API_KEY" as SourceEnvName, header: "x-other", hosts: ["api.example.org"], unlocks: "the other tools", request: "https://example.org/other" };
const SPEC: RequestSpec = { source: "fake", url: "https://api.example.org/a", headers: { accept: "text/csv" } };

const PROXY_HINT = "If a proxy adds the key to the requests, name the variable in KEYS_FROM_PROXY.";
const OWNER = "Only the owner of this server can";

const STATES = ["set", "proxy", "not set"] as const;
const PLACES = ["hosted", "server", "cli"] as const;
type State = (typeof STATES)[number];
type Place = (typeof PLACES)[number];

function cfg(state: State, place: Place = "cli"): Config {
  return {
    ...loadConfig({}),
    sourceEnv: (state === "set" ? { [NAME]: VALUE } : {}) as Config["sourceEnv"],
    keysFromProxy: state === "proxy" ? [NAME] : [],
    hosted: place === "hosted",
    processMode: place === "cli" ? "cli" : "server",
  };
}

const CASES = STATES.flatMap((s) => PLACES.map((p) => [s, p] as const));

function using<A, E, R>(config: Config, e: Effect.Effect<A, E, R>) {
  return e.pipe(Effect.provideService(AppConfig, config));
}

function defectText<A, E>(exit: Exit.Exit<A, E>): string {
  if (Exit.isSuccess(exit)) throw new Error("expected a defect");
  expect(exit.cause.reasons.map((r) => r._tag)).toEqual(["Die"]);
  return Cause.pretty(exit.cause);
}

describe("keyState and keyUsable", () => {
  test.each([...STATES])("%s", (state) => {
    expect(keyState(cfg(state), NAME)).toBe(state);
    expect(keyUsable(cfg(state), NAME)).toBe(state !== "not set");
  });
  test("set wins over proxy", () => {
    expect(keyState({ ...cfg("set"), keysFromProxy: [NAME] }, NAME)).toBe("set");
  });
});

describe("howToSetKey", () => {
  test("hosted: only the server's owner", () => {
    const s = howToSetKey(cfg("not set", "hosted"));
    expect(s).toContain(OWNER);
    expect(s).toContain("does not belong in this chat");
    expect(s).toContain("can set a key");
    expect(s).not.toContain("KEYS_FROM_PROXY");
  });
  test("local server: the client's settings", () => {
    const s = howToSetKey(cfg("not set", "server"));
    expect(s).toStartWith("Set a key in the settings of the dutch-data plugin");
    expect(s).toContain("env block");
    expect(s).toContain("restart the client");
    expect(s.endsWith(PROXY_HINT)).toBe(true);
  });
  test("cli: the environment or --env-file", () => {
    const s = howToSetKey(cfg("not set", "cli"));
    expect(s).toStartWith("Set a key in the environment");
    expect(s).toContain("--env-file <file>");
    expect(s.endsWith(PROXY_HINT)).toBe(true);
  });
});

describe("keyNeeded", () => {
  test.each([...PLACES])("%s: names the variable, what it unlocks and where to request it", (place) => {
    const e = keyNeeded(cfg("not set", place), [KEY], "fake_get");
    expect(e).toBeInstanceOf(ToolInputError);
    expect(e.message).toBe("fake_get needs an API key: FAKE_API_KEY is not set here. It unlocks the fake tools. Request it at https://example.org/request.");
    expect(e.hint).toBe(howToSetKey(cfg("not set", place)));
  });
  test("several keys: one sentence per key", () => {
    const m = keyNeeded(cfg("not set"), [KEY, OTHER], "fake_get").message;
    expect(m).toContain("FAKE_API_KEY is not set here. It unlocks the fake tools.");
    expect(m).toContain("OTHER_API_KEY is not set here. It unlocks the other tools. Request it at https://example.org/other.");
  });
});

describe("keyNeeded for one of several keys", () => {
  test("says that one of them is enough", () => {
    const m = keyNeeded(cfg("not set"), [KEY, OTHER], "fake_get", "one").message;
    expect(m).toStartWith("fake_get needs an API key, one of these is enough: FAKE_API_KEY is not set here.");
    expect(m).toContain("OTHER_API_KEY is not set here.");
  });
  test("with a single key it reads as usual", () => {
    expect(keyNeeded(cfg("not set"), [KEY], "fake_get", "one").message).toBe(keyNeeded(cfg("not set"), [KEY], "fake_get").message);
  });
});

describe("keyGapReason", () => {
  test("is the why of a gap, empty for a key that is there", () => {
    const config = cfg("not set");
    expect(keyGap(config, KEY, "X")).toBe(`Not checked: X. ${keyGapReason(config, KEY)}`);
    expect(keyGapReason(cfg("set"), KEY)).toBe("");
  });
});

describe("keyGap", () => {
  test.each([...PLACES])("%s: what is not checked, why and how to set the key", (place) => {
    const config = cfg("not set", place);
    expect(keyGap(config, KEY, "The fake register")).toBe(
      `Not checked: The fake register. FAKE_API_KEY is not set here. It unlocks the fake tools. Request it at https://example.org/request. ${howToSetKey(config)}`,
    );
  });
  test.each(["set", "proxy"] as const)("a key that is %s: only the gap, nothing about setting it", (state) => {
    expect(keyGap(cfg(state), KEY, "The fake register")).toBe("Not checked: The fake register.");
  });
});

test("optionalKeyNames: neither an all-of nor a one-of name is optional", () => {
  const optional = "OPTIONAL_KEY" as SourceEnvName;
  const source = { keys: [KEY, OTHER, { ...KEY, name: optional }], tools: [{ requiresOneOf: [NAME, OTHER.name] }] } as unknown as Parameters<typeof optionalKeyNames>[0];
  expect(optionalKeyNames(source)).toEqual([optional]);
});

const SET_LOCAL = "the API refused the key in FAKE_API_KEY (HTTP 401): check it, or request a new one at https://example.org/request.";
const PROXY = "the API answered HTTP 401: no valid key arrived. KEYS_FROM_PROXY says a proxy adds FAKE_API_KEY; this program cannot see whether it did or whether the API refused the key.";
const NOT_SET = "FAKE_API_KEY is not set here (HTTP 401). It unlocks the fake tools. Request it at https://example.org/request.";
const CLI_WHERE = "Set a key in the environment, or put NAME=value in a file and pass --env-file <file>.";
const SERVER_WHERE = "Set a key in the settings of the dutch-data plugin, or in the env block of this server in the MCP client's configuration, then restart the client; a key does not belong in this chat.";

const REFUSAL: Readonly<Record<State, Readonly<Record<Place, (config: Config) => string>>>> = {
  set: {
    hosted: () => "the API refused the key in FAKE_API_KEY (HTTP 401). Only the owner of this server can replace it (request page: https://example.org/request).",
    server: () => `${SET_LOCAL} ${SERVER_WHERE}`,
    cli: () => `${SET_LOCAL} ${CLI_WHERE}`,
  },
  proxy: {
    hosted: () => `${PROXY} Only the owner of this server can check it (request page: https://example.org/request).`,
    server: () => `${PROXY} Key request: https://example.org/request. Check the proxy, or set the key here. ${SERVER_WHERE}`,
    cli: () => `${PROXY} Key request: https://example.org/request. Check the proxy, or set the key here. ${CLI_WHERE}`,
  },
  "not set": {
    hosted: (c) => `${NOT_SET} ${howToSetKey(c)}`,
    server: (c) => `${NOT_SET} ${howToSetKey(c)}`,
    cli: (c) => `${NOT_SET} ${howToSetKey(c)}`,
  },
};

describe("keyRefused", () => {
  test.each(CASES)("%s, %s", (state, place) => {
    const config = cfg(state, place);
    const e = keyRefused(config, KEY, SPEC, 401);
    expect(e).toBeInstanceOf(UpstreamError);
    expect([e.source, e.status, e.url, e.reason]).toEqual(["fake", 401, SPEC.url, "refused"]);
    expect(isCounted(e)).toBe(false);
    expect(isFallbackEligible(e)).toBe(false);
    expect(e.message).toBe(REFUSAL[state][place](config));
  });

  test.each(CASES)("%s, %s: a source's note comes last", (state, place) => {
    const config = cfg(state, place);
    expect(keyRefused(config, KEY, SPEC, 401, "It also works without.").message).toBe(`${REFUSAL[state][place](config).replace(/\.?$/, ".")} It also works without.`);
  });

  test("after one request: not retried, and a stored value does not stand in", async () => {
    const s = testSession({ clock: "test", route: () => text("no", 401) });
    try {
      const route = { source: "fake", key: "k", ttlSeconds: 0, staleSeconds: 3600 };
      await s.run(Cache.use((c) => c.cached(route, Effect.succeed("old"))));
      const fetch = Effect.gen(function* () {
        const res = yield* (yield* Upstream).request({ ...SPEC, allowStatus: [401] });
        return yield* Effect.fail(keyRefused(cfg("set"), KEY, SPEC, res.status));
      }).pipe(Effect.scoped);
      const exit = await s.runExit(Cache.use((c) => c.cached(route, fetch)));
      expect(Exit.isFailure(exit) && Cause.pretty(exit.cause)).toContain("refused the key in FAKE_API_KEY");
      expect(s.world.calls).toHaveLength(1);
    } finally {
      await s.dispose();
    }
  });
});

describe("withKey", () => {
  test.each([...PLACES])("set, %s: header and secret, the rest kept", async (place) => {
    const spec = await runTest(using(cfg("set", place), withKey({ ...SPEC, cache: { key: "c", ttlSeconds: 1 } }, KEY)));
    expect(spec.headers).toEqual({ accept: "text/csv", "x-api-key": VALUE });
    expect(spec.secret).toBe(VALUE);
    expect(spec.cache).toEqual({ key: "c", ttlSeconds: 1 });
  });

  test.each([...PLACES])("proxy, %s: the spec as it is", async (place) => {
    expect(await runTest(using(cfg("proxy", place), withKey(SPEC, KEY)))).toBe(SPEC);
  });

  test.each([...PLACES])("not set, %s: keyNeeded", async (place) => {
    const config = cfg("not set", place);
    const e = await runTest(using(config, Effect.flip(withKey(SPEC, KEY))));
    expect(e).toBeInstanceOf(ToolInputError);
    expect(e.message).toContain("FAKE_API_KEY is not set here");
    expect(e.hint).toBe(howToSetKey(config));
  });

  const BAD = ["https://evil.example/a", "http://api.example.org/a", "https://api.example.org:8443/a", "https://api.example.org.evil.example/a", "https://api.example.org@evil.example/a", "not a url"];

  test.each(STATES.flatMap((s) => BAD.map((url) => [s, url] as const)))("%s, %s: a defect without the value", async (state, url) => {
    for (const make of [withKey, withOptionalKey]) {
      const message = defectText(await runTestExit(using(cfg(state), make({ ...SPEC, url }, KEY))));
      expect(message).toContain("FAKE_API_KEY");
      expect(message).not.toContain(VALUE);
    }
  });

  test("a redirect to another origin drops the key header", async () => {
    const call = withKey(SPEC, KEY).pipe(Effect.flatMap((spec) => Upstream.use((u) => u.json(spec))));
    await runTest(using(cfg("set"), call), {
      route: (url) => (url.hostname === "api.example.org" ? new Response(null, { status: 302, headers: { location: "https://cdn.other.example/b" } }) : json({})),
    });
    const [first, second] = world().calls;
    expect(first?.headers["x-api-key"]).toBe(VALUE);
    expect(second?.url).toBe("https://cdn.other.example/b");
    expect(second?.headers["x-api-key"]).toBeUndefined();
  });
});

describe("withOptionalKey", () => {
  test("set: header and secret", async () => {
    const spec = await runTest(using(cfg("set"), withOptionalKey(SPEC, KEY)));
    expect(spec.headers?.["x-api-key"]).toBe(VALUE);
    expect(spec.secret).toBe(VALUE);
  });
  test.each(["proxy", "not set"] as const)("%s: the spec as it is", async (state) => {
    expect(await runTest(using(cfg(state), withOptionalKey(SPEC, KEY)))).toBe(SPEC);
  });
});
