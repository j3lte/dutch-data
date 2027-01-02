// A registry source (bronnen.ts) whose tools need an API key: what overheid_sources, overheid_route, overheid_get's
// 401/403 hint and its size refusal say. No real Bron has a key yet, so a fake one with fake variable names proves it.
import { describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { loadConfig, type Config, type SourceEnvName } from "../../../src/core/config.ts";
import { ToolInputError, UpstreamError } from "../../../src/core/errors.ts";
import { howToSetKey, type KeyInfo } from "../../../src/core/keys.ts";
import type { ToolDef, ToolServices } from "../../../src/core/tool.ts";
import { BRONNEN, type Bron } from "../../../src/sources/overheid/bronnen.ts";
import { getText, keyHint } from "../../../src/sources/overheid/http.ts";
import { source } from "../../../src/sources/overheid/index.ts";
import { advise, bronRow, bronView } from "../../../src/sources/overheid/routing.ts";
import { json, runTest, text, type TestOptions } from "../../support/effect.ts";

const ONE = "FAKE_API_KEY" as SourceEnvName;
const TWO = "FAKE_PLANS_API_KEY" as SourceEnvName;
const VALUE = "fake-key-0123456789";

const KEY_ONE: KeyInfo = { name: ONE, header: "x-api-key", hosts: ["api.example.org"], unlocks: "the fake tools", request: "https://example.org/request" };
const KEY_TWO: KeyInfo = { name: TWO, header: "x-api-key", hosts: ["plans.example.org"], unlocks: "the fake plan tools", request: "https://example.org/plans" };

function fakeTool(name: string, requiresEnv: SourceEnvName[], raw = false): ToolDef {
  return { name, requiresEnv, ...(raw ? { raw } : {}) } as unknown as ToolDef;
}

function oneOfTool(name: string, requiresOneOf: SourceEnvName[]): ToolDef {
  return { name, requiresOneOf } as unknown as ToolDef;
}

const FAKE: Bron = {
  id: "fake",
  naam: "Nepregister",
  beheerder: "Niemand",
  wat: "Nep.",
  trefwoorden: ["nep"],
  skill: { naam: "fake-data", tools: "fake_*", voorbeelden: ["fake_search '<woorden>'", "fake_plans bij een adres"] },
  api: { type: "REST", basis: "https://api.example.org/", sleutel: "ja: gratis" },
  keyed: { keys: [KEY_ONE, KEY_TWO], tools: [fakeTool("fake_search", [ONE]), fakeTool("fake_plans", [TWO])] },
  geverifieerd: "docs",
  let: "Gebruik de fake-tools.",
};

type Held = "none" | "one" | "both" | "proxy";

function cfg(held: Held, o: Partial<Config> = {}): Config {
  const set: Record<Held, SourceEnvName[]> = { none: [], one: [ONE], both: [ONE, TWO], proxy: [] };
  return {
    ...loadConfig({}),
    sourceEnv: Object.fromEntries(set[held].map((n) => [n, VALUE])) as Config["sourceEnv"],
    keysFromProxy: held === "proxy" ? [ONE] : [],
    ...o,
  };
}

const NONE_ONE = "FAKE_API_KEY: hier niet ingesteld; aanvragen: https://example.org/request";
const NONE_TWO = "FAKE_PLANS_API_KEY: hier niet ingesteld; aanvragen: https://example.org/plans";
const SLEUTEL: Record<Held, string> = {
  none: `${NONE_ONE} · ${NONE_TWO}`,
  one: `FAKE_API_KEY: ingesteld · ${NONE_TWO}`,
  both: "FAKE_API_KEY: ingesteld · FAKE_PLANS_API_KEY: ingesteld",
  proxy: `FAKE_API_KEY: ingesteld via een proxy · ${NONE_TWO}`,
};
const USABLE = ["one", "both", "proxy"] as const;
const EXAMPLES = FAKE.skill!.voorbeelden;
/** What is usable per state: the tools text, the examples kept and the advice. */
const PART = { tools: "fake_search", voorbeelden: [EXAMPLES[0]!], tip: "Gedekt door skill fake-data (tools fake_search): fake_search 'nep'" };
const SHOWN: Record<(typeof USABLE)[number], typeof PART> = {
  one: PART,
  proxy: PART,
  both: { tools: "fake_*", voorbeelden: EXAMPLES, tip: "Gedekt door skill fake-data (tools fake_*): fake_search 'nep'" },
};
const NEEDS_ONE = "FAKE_API_KEY is not set here. It unlocks the fake tools. Request it at https://example.org/request.";
const NEEDS_TWO = "FAKE_PLANS_API_KEY is not set here. It unlocks the fake plan tools. Request it at https://example.org/plans.";

function locked(config: Config): string {
  return `Nepregister needs an API key, but not every tool needs all of these: ${NEEDS_ONE} ${NEEDS_TWO} ${howToSetKey(config)}`;
}

function tips(b: Bron, config: Config): string[] {
  return advise([{ bron: b, score: 2, op: ["nep"] }], [], [], ["nep"], config);
}

describe("a source with keys", () => {
  test.each([...USABLE])("%s: the state per key, and only the usable tools", (held) => {
    const { tools, voorbeelden, tip } = SHOWN[held];
    const view = bronView(FAKE, cfg(held));
    expect(view).toMatchObject({ tools, voorbeelden, let: FAKE.let });
    expect((view.api as { sleutel: string }).sleutel).toBe(SLEUTEL[held]);
    expect(bronRow(FAKE, cfg(held))).toMatchObject({ tools, sleutel: SLEUTEL[held] });
    expect(tips(FAKE, cfg(held))[0]).toBe(tip);
  });

  test.each([{}, { processMode: "server" }, { processMode: "server", hosted: true }] as const)("no key %o: variables, request pages and how to set them, no tools", (o) => {
    const config = cfg("none", o);
    const view = bronView(FAKE, config);
    expect(view).toMatchObject({ skill: "fake-data", tools: null, voorbeelden: null, let: `${locked(config)} ${FAKE.let}` });
    expect((view.api as { sleutel: string }).sleutel).toBe(SLEUTEL.none);
    expect(bronRow(FAKE, config)).toMatchObject({ tools: null, sleutel: SLEUTEL.none });
    expect(tips(FAKE, config)[0]).toBe(locked(config));
    expect(tips(FAKE, config).join(" ")).not.toContain("fake_");
  });

  test("no example starts with a usable tool: the advice names the tools only", () => {
    const b: Bron = { ...FAKE, skill: { ...FAKE.skill!, voorbeelden: ["zoek plannen met fake_search", "fake_searching", "fake_plans hier"] } };
    expect(bronView(b, cfg("one"))).toMatchObject({ tools: "fake_search", voorbeelden: null });
    expect(tips(b, cfg("one"))[0]).toBe("Gedekt door skill fake-data (tools fake_search)");
  });

  test("RAW_TOOLS=false: a source with only a usable raw tool is locked, and a hidden raw tool hides nothing", () => {
    const b: Bron = { ...FAKE, keyed: { keys: [KEY_ONE, KEY_TWO], tools: [fakeTool("fake_search", [TWO]), fakeTool("fake_raw", [ONE], true)] } };
    expect(bronView(b, cfg("one"))).toMatchObject({ tools: "fake_raw" });
    expect(bronView(b, cfg("one", { rawTools: false }))).toMatchObject({ tools: null });
    const open: Bron = { ...FAKE, keyed: { keys: [KEY_ONE, KEY_TWO], tools: [fakeTool("fake_search", [ONE]), fakeTool("fake_raw", [TWO], true)] } };
    expect(bronView(open, cfg("one", { rawTools: false }))).toMatchObject({ tools: "fake_*" });
  });

  test("a source that needs both keys asks for what is missing", () => {
    const b: Bron = { ...FAKE, keyed: { keys: [KEY_ONE, KEY_TWO], requiresEnv: [ONE, TWO], tools: [fakeTool("fake_search", [])] } };
    expect(bronView(b, cfg("none")).let).toStartWith(`Nepregister needs an API key: ${NEEDS_ONE} ${NEEDS_TWO}`);
    expect(bronView(b, cfg("one")).let).toStartWith(`Nepregister needs an API key: ${NEEDS_TWO}`);
  });

  test.each<[string, ToolDef[], boolean, string]>([
    ["every tool works with either key", [oneOfTool("fake_search", [ONE, TWO]), oneOfTool("fake_plans", [ONE, TWO])], true, `, one of these is enough: ${NEEDS_ONE} ${NEEDS_TWO}`],
    ["one tool works with either, one needs a certain key", [oneOfTool("fake_search", [ONE, TWO]), fakeTool("fake_plans", [TWO])], true, `, but not every tool needs all of these: ${NEEDS_ONE} ${NEEDS_TWO}`],
    ["the second key does nothing without the first", [fakeTool("fake_search", [ONE]), fakeTool("fake_plans", [ONE, TWO])], true, `, but not every tool needs all of these: ${NEEDS_ONE} ${NEEDS_TWO}`],
    ["every tool needs both", [fakeTool("fake_search", [ONE, TWO])], true, `: ${NEEDS_ONE} ${NEEDS_TWO}`],
    ["the second key is for a hidden raw tool", [fakeTool("fake_search", [ONE]), fakeTool("fake_raw", [TWO], true)], false, `: ${NEEDS_ONE}`],
  ])("which keys a locked source asks for: %s", (_name, tools, rawTools, text) => {
    const b: Bron = { ...FAKE, keyed: { keys: [KEY_ONE, KEY_TWO], tools } };
    const config = cfg("none", { rawTools });
    expect(tips(b, config)[0]).toBe(`Nepregister needs an API key${text} ${howToSetKey(config)}`);
  });

  test("only raw tools and RAW_TOOLS=false: no tools, no example and no key to ask for", () => {
    const b: Bron = { ...FAKE, keyed: { keys: [KEY_ONE], tools: [fakeTool("fake_raw", [ONE], true)] } };
    expect(bronView(b, cfg("none", { rawTools: false }))).toMatchObject({ tools: null, voorbeelden: null, let: FAKE.let });
  });

  test("RAW_TOOLS=false: the state of a key that only a raw tool needs is left out", () => {
    const b: Bron = { ...FAKE, keyed: { keys: [KEY_ONE, KEY_TWO], tools: [fakeTool("fake_search", [ONE]), fakeTool("fake_raw", [TWO], true)] } };
    expect(bronRow(b, cfg("one"))).toMatchObject({ sleutel: SLEUTEL.one });
    expect(bronRow(b, cfg("one", { rawTools: false }))).toMatchObject({ sleutel: "FAKE_API_KEY: ingesteld" });
  });

  test("the key set is that of every other source", () => {
    const real = Object.keys(bronView(BRONNEN[0]!, cfg("none")));
    for (const held of ["none", "both"] as const) expect(Object.keys(bronView(FAKE, cfg(held)))).toEqual(real);
  });

  test("a source without a skill: its API as usual with a key, the key sentence without one", () => {
    const { skill: _skill, let: _let, ...bare } = FAKE;
    expect(tips(bare, cfg("both"))[0]).toBe(`Bron: Nepregister — REST https://api.example.org/ (sleutel: ${SLEUTEL.both})`);
    expect(tips(bare, cfg("none"))[0]).toBe(locked(cfg("none")));
    expect(bronView(bare, cfg("none")).let).toBe(locked(cfg("none")));
  });

  test("no key value in anything", () => {
    const config = cfg("both");
    expect(JSON.stringify([bronView(FAKE, config), bronRow(FAKE, config), tips(FAKE, config), keyHint("https://api.example.org/a", 401, config, [FAKE])])).not.toContain(VALUE);
  });
});

describe("sources without keys", () => {
  test("say what the registry says, whatever is configured", () => {
    for (const b of BRONNEN.filter((x) => x.id !== "dso" && x.id !== "kadaster")) {
      expect(b.keyed, b.id).toBeUndefined();
      for (const config of [cfg("none"), cfg("both", { hosted: true, processMode: "server" })]) {
        expect(bronView(b, config)).toMatchObject({ tools: b.skill?.tools ?? null, voorbeelden: b.skill?.voorbeelden ?? null, let: b.let ?? null, api: { sleutel: b.api.sleutel } });
        expect(bronRow(b, config)).toEqual({ id: b.id, naam: b.naam, skill: b.skill?.naam ?? null, tools: b.skill?.tools ?? null, api: b.api.type, sleutel: b.api.sleutel, wat: b.wat });
      }
    }
  });

  test("name no tool that a missing key can hide", () => {
    const hidden = BRONNEN.flatMap((b) => b.keyed?.tools.map((t) => t.name) ?? []);
    expect(hidden.length).toBeGreaterThan(0);
    const said = BRONNEN.filter((b) => !b.keyed).map((b) => [b.id, hidden.filter((name) => `${b.wat} ${b.let ?? ""}`.includes(name))]);
    expect(said.filter(([, names]) => names?.length)).toEqual([]);
  });
});

describe("keyHint for a source with keys", () => {
  const NEVER = " — this API needs a key, which overheid_get never sends";

  test.each([
    ["one", "fake_search", "FAKE_API_KEY is set"],
    ["both", "fake_*", "FAKE_API_KEY is set"],
    ["proxy", "fake_search", "FAKE_API_KEY is set through a proxy"],
  ] as const)("%s: use the source's usable tools", (held, tools, state) => {
    for (const status of [401, 403]) expect(keyHint("https://api.example.org/a", status, cfg(held), [FAKE])).toBe(`${NEVER}: use the Nepregister tools (${tools}). ${state}.`);
  });

  test("a key for the host but no usable tool: no tools called out", () => {
    const b: Bron = { ...FAKE, keyed: { keys: [KEY_ONE, KEY_TWO], requiresEnv: [ONE, TWO], tools: [fakeTool("fake_search", [])] } };
    const hint = keyHint("https://api.example.org/a", 401, cfg("one"), [b]);
    expect(hint).toBe(`${NEVER}, and FAKE_API_KEY is set. ${howToSetKey(cfg("one"))}`);
  });

  test("no key for that host: how to get one, not the tools", () => {
    const config = cfg("one", { hosted: true });
    const hint = keyHint("https://plans.example.org/a", 401, config, [FAKE]);
    expect(hint).toBe(`${NEVER}, and FAKE_PLANS_API_KEY is not set here (request it at https://example.org/plans). ${howToSetKey(config)}`);
    expect(hint).not.toContain("fake_");
  });

  test("another host, another status or plain http: nothing", () => {
    for (const [url, status] of [["https://other.example.org/a", 401], ["https://api.example.org/a", 404], ["http://api.example.org/a", 401]] as const)
      expect(keyHint(url, status, cfg("none"), [FAKE])).toBe("");
  });

  test("the unsupported hosts keep their text", () => {
    expect(keyHint("https://api.kvk.nl/x", 401, cfg("none"), [FAKE])).toContain("which dutch-data does not support (yet)");
  });

  test("a failed request carries the hint", async () => {
    const err = await runTest(Effect.flip(getText("https://api.kvk.nl/x", { trusted: true, retries: 0 })), { route: () => text("no", 401) });
    expect((err as UpstreamError).message).toContain("does not support (yet)");
  });
});

describe("overheid_get: the size refusal", () => {
  const URL_ = "https://93.184.216.34/big.json";
  const BIG = { big: "y".repeat(600 * 1024) };
  const get = source.tools.find((t) => t.name === "overheid_get")!;

  async function refusal(input: { url: string; body?: string }, o: TestOptions): Promise<string> {
    const decoded = Schema.decodeUnknownEffect(get.parameters)(input) as Effect.Effect<never, Schema.SchemaError>;
    const call = Effect.flatMap(decoded, (i) => get.handler(i) as Effect.Effect<unknown, unknown, ToolServices>);
    const err = await runTest(Effect.flip(call), { ...o, route: () => json(BIG) });
    expect(err).toBeInstanceOf(ToolInputError);
    return (err as ToolInputError).hint ?? "";
  }

  const NARROW = "Narrow the request with the API's own paging/limit parameters (e.g. $limit, rows, size, page). Need all of it? ";
  const CMD = `dutch-data overheid get '${URL_}'`;

  test("CLI: the command", async () => {
    expect(await refusal({ url: URL_ }, {})).toBe(`${NARROW}From a shell: ${CMD} --full > /tmp/reply.json, then read parts of the file (jq, head).`);
  });

  test("server, GET: the URL first, the command last and only for who has a shell", async () => {
    expect(await refusal({ url: URL_ }, { processMode: "server" })).toBe(
      `${NARROW}Open or download it directly: ${URL_} (in a browser or with any download tool). Or, with a shell and dutch-data installed: ${CMD} --full > /tmp/reply.json, then read parts of the file (jq, head).`,
    );
  });

  test("server, POST: no plain link", async () => {
    expect(await refusal({ url: URL_, body: "{}" }, { processMode: "server" })).toBe(
      `${NARROW}A POST request has no plain download link. With a shell and dutch-data installed: ${CMD} --body '{}' --full > /tmp/reply.json, then read parts of the file (jq, head).`,
    );
  });
});

describe("the registry entry of dso", () => {
  const dsoBron = BRONNEN.find((b) => b.id === "dso")!;

  test.each([
    ["https://service.omgevingswet.overheid.nl/publiek/x", "DSO_API_KEY"],
    ["https://ruimte.omgevingswet.overheid.nl/ruimtelijke-plannen/x", "DSO_PLANNEN_API_KEY"],
  ])("overheid_get refused by %s points at the dso tools or the key", (url, name) => {
    const config = cfg("none");
    const without = keyHint(url, 401, config);
    expect(without).toContain(`${name} is not set here`);
    expect(without).not.toContain("dso_rules");
    const held = keyHint(url, 401, { ...config, sourceEnv: { DSO_API_KEY: "fake-presenteren-key", DSO_PLANNEN_API_KEY: "fake-plannen-key" } } as never);
    expect(held).toContain("(dso_*)");
    expect(held).toContain(`${name} is set.`);
  });

  test("without keys no tool is named", () => {
    expect(JSON.stringify(bronView(dsoBron, cfg("none")))).not.toContain("dso_");
  });
});
