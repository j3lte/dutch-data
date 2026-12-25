import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cause, Effect, Exit, Fiber, Runtime, Schema } from "effect";
import { DISCLAIMER } from "../../src/app/disclaimer.ts";
import { CliError, cliMain, helpText, parseToolArgs, processModeOf, runCli, splitFlag, takePositional, type CliIO, stdoutFailed } from "../../src/app/cli.ts";
import { makeMetaSource, sources } from "../../src/app/registry.ts";
import { Cache } from "../../src/core/cache/cache.ts";
import { AppConfig, loadConfig, type SourceEnvName } from "../../src/core/config.ts";
import { howToSetKey, keyNeeded } from "../../src/core/keys.ts";
import { SpawnChild, type Spawner } from "../../src/sources/wetten/spawn.ts";
import { openDb } from "../../src/db/index.ts";
import { ToolInputError, UpstreamError } from "../../src/core/errors.ts";
import { Upstream } from "../../src/core/http/upstream.ts";
import { boolDefault, intDefault, oneOf, optInt, optStr, optStrList, str } from "../../src/core/schema.ts";
import { defineTool, type Source, type SourceCommandEntry, type ToolDef } from "../../src/core/tool.ts";
import { source as wetten } from "../../src/sources/wetten/index.ts";
import { VERSION } from "../../src/version.ts";
import { runTest, runTestExit } from "../support/effect.ts";
import { idIs, INIT_2025_06, INITIALIZED, runMain, spawnMain } from "../support/spawn.ts";

function fixture(positional: readonly string[]): ToolDef {
  return defineTool({
    name: "test_cli",
    description: "argument parsing fixture",
    parameters: Schema.Struct({
      first: optStr("first word"),
      rest: optStr("the remaining words"),
      codes: optStrList("codes"),
      ids: Schema.optionalKey(Schema.Array(Schema.Finite).annotate({ description: "numeric ids" })),
      top: optInt("rows"),
      ascending: Schema.optionalKey(Schema.Boolean.annotate({ description: "sort order" })),
    }),
    readOnly: true,
    positional,
    handler: (input) => Effect.succeed(input),
  });
}

const person = defineTool({
  name: "fake_person",
  title: "Find a person",
  description: "Look up a person by name.",
  parameters: Schema.Struct({ name: str("Name or part of it."), limit: intDefault("Hits.", 20, { min: 1, max: 100 }), active: boolDefault("Only active.", false) }),
  readOnly: true,
  positional: ["name"],
  handler: (input) => Effect.succeed(input),
});

const raw = defineTool({
  name: "fake_raw",
  description: "Raw passthrough.",
  parameters: Schema.Struct({ path: str("Path.") }),
  readOnly: true,
  raw: true,
  positional: ["path"],
  handler: (input) => Effect.succeed(input),
});

const parties = defineTool({
  name: "fake_parties",
  description: "Parties. From upstream.",
  parameters: Schema.Struct({}),
  readOnly: true,
  handler: () => Upstream.use((u) => u.json({ source: "fake", url: "https://fake.example/parties", retries: 0 })),
});

const staleTool = defineTool({
  name: "fake_stale",
  description: "Stale.",
  parameters: Schema.Struct({}),
  readOnly: true,
  handler: () =>
    Cache.use((c) =>
      c.cached({ source: "fake", key: "k", ttlSeconds: 600 }, Effect.fail(new UpstreamError({ source: "fake", status: 503, message: "503: down", reason: "status" }))),
    ),
});

const FAKE: Source = {
  id: "fake",
  name: "Fake open data",
  homepage: "https://fake.example",
  description: "A fake source for CLI tests",
  defaultTtlSeconds: 60,
  tools: [person, raw, parties, staleTool],
};
const LIST: readonly Source[] = [makeMetaSource([FAKE]), FAKE];

function cli(sourceId: string, argv: readonly string[]) {
  return runCli(sourceId, argv, LIST).pipe(Effect.map((r) => r.text));
}

async function cliError(sourceId: string, argv: readonly string[], env: Record<string, string> = {}): Promise<CliError> {
  const exit = await runTestExit(cli(sourceId, argv), { env });
  if (Exit.isSuccess(exit)) throw new Error("expected a CliError");
  return Cause.squash(exit.cause) as CliError;
}

describe("splitFlag", () => {
  test.each<[string, string, string | undefined]>([
    ["--top", "top", undefined],
    ["--top=5", "top", "5"],
    ["--q=a=b", "q", "a=b"],
    ["--q=", "q", ""],
  ])("%s", (arg, flag, value) => {
    expect(splitFlag(arg)).toEqual({ flag, value });
  });
});

describe("takePositional", () => {
  test.each<[string, boolean, string, string, string[]]>([
    ["one word when not last", false, "string", "a", ["b", "c"]],
    ["the rest as text when last", true, "string", "a b c", []],
    ["the rest as array items when last", true, "array", "a,b,c", []],
  ])("%s", (_, last, type, taken, left) => {
    const positionals = ["a", "b", "c"];
    expect(takePositional(positionals, last, type)).toBe(taken);
    expect(positionals).toEqual(left);
  });
});

describe("parseToolArgs", () => {
  test.each<[string, readonly string[], string[], Record<string, unknown>]>([
    ["the last positional takes the remaining words", ["first", "rest"], ["a", "b", "c"], { first: "a", rest: "b c" }],
    ["an array positional takes every remaining item", ["codes"], ["A", "B,C"], { codes: ["A", "B", "C"] }],
    ["a flag wins over the positional for the same property", ["first"], ["--first", "x", "y"], { first: "x" }],
    ["everything after -- is positional", ["first", "rest"], ["a", "--", "--top", "5"], { first: "a", rest: "--top 5" }],
    ["camelCase and kebab-case flag names", [], ["--top=3", "--ascending=false"], { top: 3, ascending: false }],
    ["a bare boolean flag is true", [], ["--ascending"], { ascending: true }],
    ["--no-<boolean> is false", [], ["--no-ascending"], { ascending: false }],
    ["repeated array flags concatenate", [], ["--codes", "a", "--codes=b,c"], { codes: ["a", "b", "c"] }],
    ["numeric array items are numbers", [], ["--ids", "1,2"], { ids: [1, 2] }],
    ["a comma escaped with \\ stays inside an item", [], ["--codes", "Jaar\\, Land,b"], { codes: ["Jaar, Land", "b"] }],
    ["a repeated scalar flag keeps the last value", [], ["--top", "1", "--top", "2"], { top: 2 }],
    ["fewer positionals than declared", ["first", "rest"], ["a"], { first: "a" }],
    ["absent flags are omitted, never undefined", [], [], {}],
    ["=true and =false are values of a boolean flag", [], ["--ascending=true"], { ascending: true }],
    ["yes after a boolean flag is a word of the text", ["first"], ["--ascending", "yes"], { ascending: true, first: "yes" }],
    ["no after a boolean flag is a word of the text", ["first"], ["--ascending", "no"], { ascending: true, first: "no" }],
    ["1 after a boolean flag is a word of the text", ["first"], ["--ascending", "1"], { ascending: true, first: "1" }],
    ["0 after --no-<boolean> is a word of the text", ["first"], ["--no-ascending", "0"], { ascending: false, first: "0" }],
    ["-- keeps a text that starts with true", ["first", "rest"], ["--ascending", "--", "true", "x"], { ascending: true, first: "true", rest: "x" }],
    ["a quoted text that starts with true is one argument", ["first"], ["--ascending", "true crime"], { ascending: true, first: "true crime" }],
  ])("%s", (_, positional, argv, expected) => {
    const input = parseToolArgs(fixture(positional), argv);
    expect(input).toEqual(expected);
    expect(Object.keys(input)).toEqual(Object.keys(expected));
  });

  test.each<[string, string[], string]>([
    ["a value flag at the end", ["--top"], "--top needs a value"],
    ["--no- on a non-boolean without a value", ["--no-top"], "--no-top needs a value"],
    ["--no- with an inline value", ["--no-ascending=1"], "unknown flag --no-ascending"],
    ["an unknown flag", ["--nope"], "unknown flag --nope"],
    ["a bad boolean", ["--ascending=maybe"], '--ascending expects true or false, got "maybe"'],
    ["a bad number", ["--top=x"], '--top expects a number, got "x"'],
    ["a positional without a declared slot", ["stray"], 'unexpected argument "stray"'],
  ])("refuses %s", (_, argv, message) => {
    expect(() => parseToolArgs(fixture([]), argv)).toThrow(message);
  });

  test.each<[string, string[], string]>([
    ["true after a boolean flag", ["--ascending", "true", "crime"], "true"],
    ["false after a boolean flag", ["--ascending", "false"], "false"],
    ["True in any case", ["--ascending", "True"], "True"],
    ["FALSE after the --no- form", ["--no-ascending", "FALSE"], "FALSE"],
  ])("refuses %s as a separate value", (_, argv, word) => {
    expect(() => parseToolArgs(fixture(["first"]), argv)).toThrow(
      `--ascending takes no separate value: use --ascending or --no-ascending (or --ascending=${word}). For a search text that starts with "${word}", put -- before it`,
    );
  });

  const FIRST_SENTENCE = "--ascending takes no separate value: use --ascending or --no-ascending (or --ascending=true)";

  test.each<[string, readonly string[], string]>([
    ["no positional", [], ""],
    ["an array positional", ["codes"], ""],
    ["a positional with fixed values", ["kind"], ""],
    ["a number positional", ["top"], ""],
    ["free text", ["first"], '. For a search text that starts with "true", put -- before it'],
    ["free text after another positional", ["kind", "first"], '. For a search text that starts with "true", put -- before it'],
  ])("says how to search for the word only with %s", (_, positional, hint) => {
    const tool = { ...fixture(positional), parameters: Schema.Struct({ first: optStr("text"), codes: optStrList("codes"), kind: Schema.optionalKey(oneOf("kind", ["a", "b"])), top: optInt("rows"), ascending: Schema.optionalKey(Schema.Boolean) }) };
    let message = "";
    try {
      parseToolArgs(tool, ["--ascending", "true"]);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toBe(`${FIRST_SENTENCE}${hint}`);
  });

  test("dutch-data sources --details true: no text to search for, so one sentence", () => {
    const meta = makeMetaSource(sources).tools[0]!;
    expect(() => parseToolArgs(meta, ["--details", "true"])).toThrow(/\(or --details=true\)$/);
  });

  test("flags come from the tool's JSON Schema (camelCase → kebab-case)", () => {
    const t = defineTool({
      name: "x_y",
      description: "d",
      parameters: Schema.Struct({ summaryRegex: optStr("s"), withMetadata: boolDefault("w", false) }),
      readOnly: true,
      handler: (i) => Effect.succeed(i),
    });
    expect(parseToolArgs(t, ["--summary-regex", "a|b", "--with-metadata"])).toEqual({ summaryRegex: "a|b", withMetadata: true });
    expect(parseToolArgs(t, ["--summaryRegex=c"])).toEqual({ summaryRegex: "c" });
  });
});

describe("parseToolArgs: aliases and did-you-mean", () => {
  const road = defineTool({
    name: "rws_road",
    description: "d",
    parameters: Schema.Struct({ wegnummer: str("Road."), km: optInt("Km.") }),
    readOnly: true,
    handler: (i) => Effect.succeed(i),
  });

  test("a flag that is a parameter alias works as the parameter", () => {
    expect(parseToolArgs(road, ["--road", "A13"])).toEqual({ wegnummer: "A13" });
    expect(parseToolArgs(road, ["--weg=A13", "--km", "4"])).toEqual({ wegnummer: "A13", km: 4 });
  });

  test("an alias of a parameter the tool does not have stays an unknown flag", () => {
    expect(() => parseToolArgs(fixture([]), ["--road", "A13"])).toThrow("unknown flag --road");
  });

  test("an unknown flag near a real one names it before the usage text", () => {
    expect(() => parseToolArgs(road, ["--wegnumer", "A13"])).toThrow("unknown flag --wegnumer\nDid you mean --wegnummer?\n\n");
  });

  test("an unknown flag near nothing gets no suggestion", () => {
    expect(() => parseToolArgs(road, ["--zzzzzz", "1"])).not.toThrow("Did you mean");
  });
});

describe("runCli", () => {
  test("--full sets AppConfig.fullOutput for that one call, wherever it appears; without it, it stays off", async () => {
    const probe = defineTool({
      name: "probe_full",
      description: "Reports fullOutput.",
      parameters: Schema.Struct({ q: optStr("Anything.") }),
      readOnly: true,
      handler: () =>
        Effect.gen(function* () {
          return { full: (yield* AppConfig).fullOutput };
        }),
    });
    const src: Source = { id: "probe", name: "Probe", homepage: "https://probe.example", description: "probe", defaultTtlSeconds: 60, tools: [probe] };
    const list: readonly Source[] = [makeMetaSource([src]), src];
    const run = (argv: string[]) => runTest(runCli("probe", argv, list).pipe(Effect.map((r) => JSON.parse(r.text) as { full: boolean })));
    expect(await run(["full", "--full"])).toEqual({ full: true });
    expect(await run(["--full", "full", "--q", "x"])).toEqual({ full: true });
    expect(await run(["full"])).toEqual({ full: false });
  });
  test("unknown source", async () => {
    expect((await cliError("nope", [])).message).toStartWith('unknown source or command "nope"');
  });

  test("no command lists the source's commands; an unknown command says which source", async () => {
    const help = await runTest(cli("fake", []));
    expect(help).toContain("Commands:");
    expect(help).toContain("  person                 Find a person");
    expect(help).toContain("  parties                Parties");
    expect((await cliError("fake", ["nope"])).message).toStartWith('unknown command "nope" for fake');
  });

  test("--help and -h print the command usage, wherever they appear", async () => {
    const usage = await runTest(cli("fake", ["person", "--help"]));
    expect(usage.startsWith("dutch-data fake person <name> [flags]")).toBe(true);
    expect(usage).toContain("  --name <string> (required)  Name or part of it.");
    expect(usage).toContain("  --limit <integer>  Hits.");
    expect(await runTest(cli("fake", ["-h", "person"]))).toBe(usage);
  });

  test("a command by its full tool name or in kebab-case", async () => {
    expect(await runTest(cli("fake", ["fake_person", "Wilders", "--json"]))).toBe('{"name":"Wilders","limit":20,"active":false}');
  });

  test("output flags pick the encoding", async () => {
    const pretty = await runTest(cli("dutch-data", ["sources"]));
    expect(pretty).toContain('\n  "server": {');
    expect(JSON.parse(await runTest(cli("dutch-data", ["sources", "--json"]))).server.name).toBe("dutch-data");
    expect(await runTest(cli("dutch-data", ["--toon", "sources"]))).toContain("sources[");
  });

  test("raw tools with RAW_TOOLS=false, and sources left out by SOURCES, are refused", async () => {
    expect((await cliError("fake", ["raw", "x"], { RAW_TOOLS: "false" })).message).toBe("fake_raw is a raw tool and RAW_TOOLS=false");
    // SOURCES=fake is valid for LIST; another known id leaves fake out
    const other: Source = { ...FAKE, id: "other", name: "Other", tools: [] };
    const exit = await runTestExit(runCli("fake", ["person", "x"], [makeMetaSource([FAKE, other]), FAKE, other]), { env: { SOURCES: "other" } });
    expect(Exit.isFailure(exit) && String(exit.cause)).toContain("Fake open data is not in SOURCES (other)");
  });

  test("invalid input names the flag and shows the usage", async () => {
    const err = await cliError("fake", ["person"]);
    expect(err).toBeInstanceOf(CliError);
    expect(err.message).toStartWith("invalid input:\n  --name: ");
    expect(err.message).toContain("dutch-data fake person <name> [flags]");
    const bad = await cliError("fake", ["person", "x", "--limit", "0"]);
    expect(bad.message).toStartWith("invalid input:\n  --limit: ");
  });

  test("a wrong enum value ends the issues with a did-you-mean line, before the usage", async () => {
    const level = defineTool({
      name: "lvl_show",
      description: "Show a level.",
      parameters: Schema.Struct({ level: oneOf("Level.", ["nederland", "landsdeel", "gemeente"]) }),
      readOnly: true,
      handler: (input) => Effect.succeed(input),
    });
    const src: Source = { id: "lvl", name: "Lvl", homepage: "https://lvl.example", description: "lvl", defaultTtlSeconds: 60, tools: [level] };
    const exit = await runTestExit(runCli("lvl", ["show", "--level", "Gemeente"], [makeMetaSource([src]), src]));
    if (Exit.isSuccess(exit)) throw new Error("expected a CliError");
    const msg = (Cause.squash(exit.cause) as CliError).message;
    expect(msg).toStartWith('invalid input:\n  --level: Expected "nederland" | "landsdeel" | "gemeente"\nDid you mean "gemeente"?\n\ndutch-data lvl show');
  });

  test("an overlong argument names the flag and the limit", async () => {
    const err = await cliError("fake", ["person", "x".repeat(2001)]);
    expect(err.message).toStartWith("invalid input:\n  --name: too long: 2001 characters, at most 2000\n");
    expect(err.message).toContain("dutch-data fake person <name> [flags]");
  });

  test("an upstream failure is a CliError without a stack trace", async () => {
    const err = await cliError("fake", ["parties"]);
    expect(err).toBeInstanceOf(CliError);
    expect(err.message).toStartWith("fake upstream error (HTTP 404)");
    expect(err.message).not.toContain("    at ");
  });

  test("a stale answer returns its stale line apart from the result (main prints it on stderr)", async () => {
    const r = await runTest(
      Effect.gen(function* () {
        const { CacheStore } = yield* Effect.promise(() => import("../../src/core/cache/store.ts"));
        const store = yield* CacheStore;
        const now = Date.now();
        yield* store.put("fake", { key: "k", body: JSON.stringify({ a: 1 }), fetchedAt: now - 7_200_000, freshUntil: now - 7_000_000, staleUntil: now + 3_600_000 });
        return yield* runCli("fake", ["stale", "--json"], LIST);
      }),
    );
    expect(r.text).toBe('{"a":1}');
    expect(r.stale).toHaveLength(1);
    expect(r.stale[0]).toStartWith("stale: fake data from ");
  });

  test("a source command's stale answer is not silent either", async () => {
    const staleCommand: Source = {
      ...FAKE,
      commands: new Map([["old", { summary: "Stale", run: () => Effect.map(staleTool.handler({}), (v) => JSON.stringify(v)) }]]),
    };
    const r = await runTest(
      Effect.gen(function* () {
        const { CacheStore } = yield* Effect.promise(() => import("../../src/core/cache/store.ts"));
        const store = yield* CacheStore;
        const now = Date.now();
        yield* store.put("fake", { key: "k", body: JSON.stringify({ a: 1 }), fetchedAt: now - 7_200_000, freshUntil: now - 7_000_000, staleUntil: now + 3_600_000 });
        return yield* runCli("fake", ["old"], [makeMetaSource([staleCommand]), staleCommand]);
      }),
    );
    expect(r.text).toBe('{"a":1}');
    expect(r.stale).toHaveLength(1);
    expect(r.stale[0]).toStartWith("stale: fake data from ");
  });
});

describe("runCli on the real registry (tk)", () => {
  function tk(argv: readonly string[], env: Record<string, string> = {}) {
    return runTestExit(runCli("tk", argv).pipe(Effect.map((r) => r.text)), { env });
  }
  async function tkError(argv: readonly string[], env: Record<string, string> = {}): Promise<string> {
    const exit = await tk(argv, env);
    if (Exit.isSuccess(exit)) throw new Error("expected a CliError");
    return (Cause.squash(exit.cause) as CliError).message;
  }
  test("commands, usage with --help / -h, unknown command", async () => {
    const help = await tk([]);
    expect(Exit.isSuccess(help) && help.value).toContain("Commands:");
    const usage = await tk(["person", "--help"]);
    if (!Exit.isSuccess(usage)) throw new Error("no usage");
    expect(usage.value.startsWith("dutch-data tk person <name> [flags]")).toBe(true);
    const h = await tk(["-h", "person"]);
    expect(Exit.isSuccess(h) && h.value).toBe(usage.value);
    expect(await tkError(["nope"])).toStartWith('unknown command "nope" for tk');
  });
  test("tk raw with RAW_TOOLS=false, and tk left out by SOURCES, are refused", async () => {
    expect(await tkError(["raw", "x"], { RAW_TOOLS: "false" })).toBe("tk_raw is a raw tool and RAW_TOOLS=false");
    expect(await tkError(["parties"], { SOURCES: "cbs" })).toContain("Tweede Kamer open data is not in SOURCES (cbs)");
  });
  test("invalid input names the flag and shows the usage", async () => {
    const msg = await tkError(["person"]);
    expect(msg).toStartWith("invalid input:\n  --name: ");
    expect(msg).toContain("dutch-data tk person <name> [flags]");
  });
});

/** cliMain in process, with captured output. */
async function main(argv: readonly string[], env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "dutch-data-cli-"));
  let out = "";
  let err = "";
  const io: CliIO = { out: (s) => void (out += s), err: (s) => void (err += s) };
  try {
    const exit = await Effect.runPromiseExit(cliMain(argv, { CACHE_DIR: dir, ...env }, io, LIST));
    const code = Exit.isSuccess(exit) ? 0 : Runtime.getErrorExitCode(Cause.squash(exit.cause));
    return { code, out, err, dir, files: existsSync(dir) ? readdirSync(dir) : [] };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("cliMain (in process)", () => {
  test("--version / -V print the version", async () => {
    for (const flag of ["--version", "-V"]) expect(await main([flag])).toMatchObject({ code: 0, out: `${VERSION}\n` });
  });

  test("no argument, --help, -h and help print the help with the sources and the format flags", async () => {
    const first = await main([]);
    expect(first.out).toStartWith(`dutch-data ${VERSION} — Dutch public data`);
    expect(first.out).toContain("  dutch-data mcp [--toon|--json]          stdio MCP server");
    expect(first.out).toContain("  dutch-data serve [--toon|--json]        HTTP MCP server");
    expect(first.out).toContain("Sources (dutch-data <source> <command> …):\n  fake Fake open data: A fake source for CLI tests");
    expect(first.out).not.toContain("  dutch-data   ");
    expect(first.out).toContain(`\nDisclaimer: ${DISCLAIMER}\n`);
    expect(first.out).toBe(`${helpText(LIST)}\n`);
    for (const flag of ["--help", "-h", "help"]) expect((await main([flag])).out).toBe(first.out);
  });

  test("a configuration error: stderr `configuration error: …`, exit 2", async () => {
    const r = await main(["sources"], { LOG_LEVEL: "loud" });
    expect(r.code).toBe(2);
    expect(r.err).toStartWith('configuration error: LOG_LEVEL must be error, warn, info or debug, got "loud"');
    expect(r.out).toBe("");
    const s = await main(["sources"], { SOURCES: "nope" });
    expect(s.code).toBe(2);
    expect(s.err).toStartWith("configuration error: SOURCES: unknown source nope (known: fake)");
  });

  test("<source> <command>: result on stdout, exit 0; a tool error on stderr, exit 1", async () => {
    const ok = await main(["fake", "person", "Rutte", "--json"]);
    expect(ok).toMatchObject({ code: 0, out: '{"name":"Rutte","limit":20,"active":false}\n', err: "" });
    const bad = await main(["fake", "person"]);
    expect(bad.code).toBe(1);
    expect(bad.err).toStartWith("invalid input:\n  --name: ");
    expect(bad.out).toBe("");
    const unknown = await main(["nope"]);
    expect(unknown.code).toBe(1);
    expect(unknown.err).toStartWith('unknown source or command "nope"');
  });

  test("sources is the meta tool's alias", async () => {
    const r = await main(["sources", "--json"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).sources.map((s: { id: string }) => s.id)).toEqual(["fake"]);
  });

  test("cache stats, clear and query", async () => {
    const stats = await main(["cache", "stats"]);
    expect(stats.code).toBe(0);
    expect(JSON.parse(stats.out)).toMatchObject({ sources: [] });
    expect((await main(["cache", "clear"])).out).toBe("nothing to remove\n");
    const q = await main(["cache", "query", "fake", "SELECT 1 AS one"]);
    expect(q).toMatchObject({ code: 0 });
    expect(JSON.parse(q.out)).toEqual([{ one: 1 }]);
    const bad = await main(["cache", "query", "fake", "SELEKT"]);
    expect(bad.code).toBe(1);
    expect(bad.err).toStartWith("cache query failed: ");
    expect(await main(["cache", "query", "fake"])).toMatchObject({ code: 1, err: "usage: dutch-data cache query <source> <sql>\n" });
    expect(await main(["cache", "nope"])).toMatchObject({ code: 1, err: 'unknown cache command "nope" (stats, clear, query)\n' });
  });

  test("mcp / serve: both format flags or a leftover argument is a usage error, exit 2", async () => {
    for (const cmd of ["mcp", "serve"]) {
      const both = await main([cmd, "--toon", "--json"]);
      expect(both.code).toBe(2);
      expect(both.err).toContain("use either --toon or --json, not both");
      expect(both.err).toContain(`usage: dutch-data ${cmd} [--toon|--json]`);
      const bogus = await main([cmd, "--bogus"]);
      expect(bogus.code).toBe(2);
      expect(bogus.err).toContain(`usage: dutch-data ${cmd} [--toon|--json]`);
    }
  });

  test("serve with a short AUTH_TOKEN: configuration error, exit 2", async () => {
    const r = await main(["serve"], { AUTH_TOKEN: "abc123xyz" });
    expect(r.code).toBe(2);
    expect(r.err).toStartWith("configuration error: ");
    expect(r.err).not.toContain("abc123xyz");
  });
});

describe("main.ts (spawned)", () => {
  const procs: Array<{ cleanup(): void }> = [];
  afterEach(() => {
    for (const p of procs.splice(0)) p.cleanup();
  });

  function mcp(args: string[], env: Record<string, string> = {}) {
    const s = spawnMain(["mcp", ...args], env);
    procs.push(s);
    return s;
  }

  async function sourcesText(s: ReturnType<typeof mcp>): Promise<string> {
    s.send(INIT_2025_06);
    await s.waitLine(idIs(1));
    s.send(INITIALIZED);
    s.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "dutch_data_sources", arguments: {} } }));
    const line = JSON.parse(await s.waitLine(idIs(2))) as { result: { content: Array<{ text: string }> } };
    return line.result.content[0]?.text ?? "";
  }

  test("--version, and a CLI run prints only its result on stdout", async () => {
    expect(await runMain(["--version"])).toMatchObject({ code: 0, stdout: `${VERSION}\n` });
    const r = await runMain(["sources", "--json"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).server.name).toBe("dutch-data");
  });

  test("a bad env is exit 2 with `configuration error:`", async () => {
    const r = await runMain(["sources"], { OUTPUT_FORMAT: "xml" });
    expect(r.code).toBe(2);
    expect(r.stderr).toStartWith('configuration error: OUTPUT_FORMAT must be toon or json, got "xml"');
  });

  test("mcp --json answers dutch_data_sources in JSON", async () => {
    const text = await sourcesText(mcp(["--json"]));
    expect(JSON.parse(text).server.name).toBe("dutch-data");
  });

  test("OUTPUT_FORMAT=json + mcp --toon answers in TOON (the flag wins)", async () => {
    const text = await sourcesText(mcp(["--toon"], { OUTPUT_FORMAT: "json" }));
    // TOON on the real registry: indented keys, a counted list of the data sources, inline tool lists
    expect(text).toStartWith("server:\n  name: dutch-data\n");
    expect(text).toContain(`\nsources[${sources.length - 1}]:\n  - id: cbs\n`);
    expect(text).toContain("\n  - id: tk\n    description: ");
    expect(text).toMatch(/\n {4}tools\[32\]: tk_members,tk_person,[a-z_,]+,tk_raw\n/);
    expect(() => JSON.parse(text)).toThrow();
  });

  test("mcp --toon --json and mcp --bogus: usage on stderr, exit 2", async () => {
    const both = await runMain(["mcp", "--toon", "--json"]);
    expect(both.code).toBe(2);
    expect(both.stderr).toContain("usage: dutch-data mcp [--toon|--json]");
    const bogus = await runMain(["mcp", "--bogus"]);
    expect(bogus.code).toBe(2);
    expect(bogus.stderr).toContain("usage: dutch-data mcp [--toon|--json]");
    expect(bogus.stdout).toBe("");
  });

  test("SIGINT → exit 130, SIGTERM → exit 143", async () => {
    for (const [signal, code] of [
      ["SIGINT", 130],
      ["SIGTERM", 143],
    ] as const) {
      const s = mcp([]);
      s.send(INIT_2025_06);
      await s.waitLine(idIs(1));
      s.proc.kill(signal);
      expect(await s.exited).toBe(code);
    }
  });

  test("serve on a port in use: one ERROR line, no stack, exit 1", async () => {
    const blocker: Server = createServer();
    await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", () => r()));
    const port = (blocker.address() as { port: number }).port;
    try {
      const r = await runMain(["serve"], { PORT: String(port), HOST: "127.0.0.1" });
      expect(r.code).toBe(1);
      expect(r.stderr.match(/ERROR /g)).toHaveLength(1);
      expect(r.stderr).toContain(`cannot listen on http://127.0.0.1:${port}`);
      expect(r.stderr).not.toContain("    at ");
      expect(r.stdout).toBe("");
    } finally {
      blocker.close();
    }
  });
});

describe("stdoutFailed", () => {
  function run(code: string): { exit: number[]; err: string[] } {
    const seen = { exit: [] as number[], err: [] as string[] };
    const e = Object.assign(new Error(`${code}: write failed`), { code });
    stdoutFailed(e, (c) => void seen.exit.push(c), (t) => void seen.err.push(t));
    return seen;
  }

  test("EPIPE: exit 0, nothing on stderr", () => {
    expect(run("EPIPE")).toEqual({ exit: [0], err: [] });
  });

  test("any other error: one stderr line, exit 1", () => {
    expect(run("EIO")).toEqual({ exit: [1], err: ["dutch-data: cannot write the result to stdout: EIO: write failed\n"] });
  });
});

describe("process mode and extra cache files", () => {
  const modeTool = defineTool({
    name: "mode_echo",
    description: "Echo the process mode.",
    parameters: Schema.Struct({}),
    readOnly: true,
    handler: () => Effect.map(Effect.service(AppConfig), (c) => ({ mode: c.processMode })),
  });
  const MODE: Source = {
    id: "mode",
    name: "Mode",
    homepage: "https://mode.example",
    description: "process mode fixture",
    defaultTtlSeconds: 60,
    extraCacheFiles: [{ file: "mode-index.db", applicationId: 0x64647769 }],
    tools: [modeTool],
  };
  const MODE_LIST: readonly Source[] = [makeMetaSource([MODE]), MODE];

  function run(argv: readonly string[], env: Record<string, string>, dir: string) {
    let out = "";
    const io: CliIO = { out: (s) => void (out += s), err: () => {} };
    return { exit: Effect.runPromiseExit(cliMain(argv, { CACHE_DIR: dir, ...env }, io, MODE_LIST)), out: () => out };
  }

  test.each<[string, "cli" | "server"]>([
    ["mcp", "server"],
    ["serve", "server"],
    ["mode", "cli"],
    ["cache", "cli"],
    ["sources", "cli"],
  ])("processModeOf(%p) → %p", (cmd, mode) => {
    expect(processModeOf(cmd)).toBe(mode);
  });

  test("a tool command runs with processMode cli", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dutch-data-cli-"));
    try {
      const r = run(["mode", "echo", "--json"], {}, dir);
      expect(Exit.isSuccess(await r.exit)).toBe(true);
      expect(JSON.parse(r.out())).toEqual({ mode: "cli" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("serve runs its tools with processMode server", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dutch-data-cli-"));
    const probe: Server = createServer();
    await new Promise<void>((r) => probe.listen(0, "127.0.0.1", () => r()));
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>((r) => probe.close(() => r()));
    const fiber = Effect.runFork(cliMain(["serve"], { CACHE_DIR: dir, PORT: String(port), HOST: "127.0.0.1", LOG_LEVEL: "error" }, { out: () => {}, err: () => {} }, MODE_LIST));
    try {
      const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
      const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "mode_echo", arguments: {}, _meta: meta } });
      const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "mode_echo" };
      let text = "";
      for (let i = 0; i < 100 && !text; i++) {
        try {
          const res = await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers, body });
          text = await res.text();
        } catch {
          await new Promise((r) => setTimeout(r, 20));
        }
      }
      expect(text).toContain("mode: server");
    } finally {
      await Effect.runPromise(Fiber.interrupt(fiber));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("cache clear <source> also removes its stamped extra files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dutch-data-cli-"));
    try {
      const db = await openDb(join(dir, "mode-index.db"));
      db.exec("PRAGMA application_id = 1684305769; CREATE TABLE t (x TEXT)");
      db.close();
      writeFileSync(join(dir, "mode-index.db-wal"), "");
      writeFileSync(join(dir, "keep.db"), "not ours");
      const r = run(["cache", "clear", "mode"], {}, dir);
      expect(Exit.isSuccess(await r.exit)).toBe(true);
      expect(r.out()).toBe("removed: mode\n");
      expect(readdirSync(dir)).toEqual(["keep.db"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("source commands", () => {
  const commands: Source["commands"] = new Map<string, SourceCommandEntry>([
    ["hello", { summary: "Say hello", run: (args: readonly string[]) => Effect.succeed(`hello ${args.join(" ")}`) }],
    ["silent", { summary: "Say nothing", run: () => Effect.succeed("") }],
    ["boom", { summary: "Fail", run: () => Effect.fail(new ToolInputError({ message: "boom failed" })) }],
    // same name as the tool: the command wins
    ["person", { summary: "Shadow the tool", run: () => Effect.succeed("the command") }],
    ["fmt", { summary: "Echo the output format", run: (_args: readonly string[], format: string) => Effect.succeed(format) }],
  ]);
  const CMD: Source = { ...FAKE, id: "cmd", tools: [person], commands };
  const CMD_ONLY: Source = { ...FAKE, id: "only", name: "Only commands", tools: [], commands };
  const CMD_LIST: readonly Source[] = [makeMetaSource([CMD, CMD_ONLY]), CMD, CMD_ONLY];

  async function mainCmd(argv: readonly string[], env: Record<string, string> = {}) {
    const dir = mkdtempSync(join(tmpdir(), "dutch-data-cli-"));
    let out = "";
    let err = "";
    const io: CliIO = { out: (s) => void (out += s), err: (s) => void (err += s) };
    try {
      const exit = await Effect.runPromiseExit(cliMain(argv, { CACHE_DIR: dir, ...env }, io, CMD_LIST));
      return { code: Exit.isSuccess(exit) ? 0 : Runtime.getErrorExitCode(Cause.squash(exit.cause)), out, err };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("a command gets its arguments (and --help) and prints its text; checked before the tools", async () => {
    expect(await mainCmd(["cmd", "hello", "a", "--b", "--json"])).toEqual({ code: 0, out: "hello a --b\n", err: "" });
    expect((await mainCmd(["cmd", "hello", "--help"])).out).toBe("hello --help\n");
    expect((await mainCmd(["cmd", "person", "Rutte"])).out).toBe("the command\n");
  });

  test("an empty text prints nothing; a failure is stderr and exit 1", async () => {
    expect(await mainCmd(["cmd", "silent"])).toEqual({ code: 0, out: "", err: "" });
    expect(await mainCmd(["cmd", "boom"])).toEqual({ code: 1, out: "", err: "boom failed\n" });
  });

  test("an unknown command still errors, and the source help lists the commands", async () => {
    const r = await mainCmd(["cmd", "nope"]);
    expect(r.code).toBe(1);
    expect(r.err).toStartWith('unknown command "nope" for cmd');
    expect(r.err).toContain("  hello");
    const help = await mainCmd(["cmd"]);
    expect(help.out).toContain("  person ");
    expect(help.out).toContain("  hello ");
    expect(help.out).toContain("  boom ");
    expect(help.out).toMatch(/ {2}hello +Say hello \(CLI only\)/);
  });

  test("a command gets the output flag as its format", async () => {
    expect((await mainCmd(["cmd", "fmt"])).out.trim()).toBe("pretty");
    expect((await mainCmd(["cmd", "fmt", "--json"])).out.trim()).toBe("ndjson");
    expect((await mainCmd(["cmd", "fmt", "--toon"])).out.trim()).toBe("toon");
  });

  test("a source with only commands is listed in the help and refused when SOURCES leaves it out", async () => {
    expect((await mainCmd([])).out).toContain("  only Only commands");
    const r = await mainCmd(["only", "hello"], { SOURCES: "cmd" });
    expect(r).toMatchObject({ code: 1, out: "" });
    expect(r.err).toStartWith("Only commands is not in SOURCES (cmd)");
  });

  test("wetten index: unknown flag and unknown wetten command are errors, --help is the usage", async () => {
    const wettenList: readonly Source[] = [makeMetaSource([wetten]), wetten];
    const run = async (argv: readonly string[]) => {
      const dir = mkdtempSync(join(tmpdir(), "dutch-data-cli-"));
      let out = "";
      let err = "";
      const io: CliIO = { out: (s) => void (out += s), err: (s) => void (err += s) };
      try {
        const exit = await Effect.runPromiseExit(cliMain(argv, { CACHE_DIR: dir, WETTEN_INDEX: "off" }, io, wettenList));
        return { code: Exit.isSuccess(exit) ? 0 : Runtime.getErrorExitCode(Cause.squash(exit.cause)), out, err, files: readdirSync(dir) };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const bad = await run(["wetten", "index", "--bogus"]);
    expect(bad.code).toBe(1);
    expect(bad.err).toStartWith("unknown flag --bogus");
    expect(bad.files).toEqual([]);
    const foo = await run(["wetten", "foo"]);
    expect(foo.code).toBe(1);
    expect(foo.err).toStartWith('unknown command "foo" for wetten');
    const help = await run(["wetten", "index", "--help"]);
    expect(help.code).toBe(0);
    expect(help.out).toStartWith("dutch-data wetten index [--quiet] [--catch-up]");
  });
});

describe("a tool that works with one of several keys", () => {
  const VALUE = "fake-key-0123456789";
  const A = "RDW_APP_TOKEN";
  const B = "FAKE_API_KEY" as SourceEnvName;
  function key(name: SourceEnvName) {
    return { name, header: "x-api-key", hosts: ["keyed.example"], unlocks: `the ${name} register`, request: "https://keyed.example/request" };
  }
  const either = defineTool({ name: "two_either", title: "Either", description: "Either.", parameters: Schema.Struct({}), readOnly: true, requiresOneOf: [A, B], handler: () => Effect.succeed("ran") });
  const both = defineTool({ name: "two_both", title: "Both", description: "Both.", parameters: Schema.Struct({}), readOnly: true, requiresEnv: [A], requiresOneOf: [B, "OTHER_API_KEY" as SourceEnvName], handler: () => Effect.succeed("ran") });
  const TWO: Source = { ...FAKE, id: "two", keys: [key(A), key(B), key("OTHER_API_KEY" as SourceEnvName)], tools: [either, both] };
  const TWO_LIST: readonly Source[] = [makeMetaSource([TWO]), TWO];

  function run(argv: readonly string[], env: Record<string, string> = {}) {
    return runTestExit(runCli("two", argv, TWO_LIST).pipe(Effect.map((r) => r.text)), { env });
  }
  async function output(argv: readonly string[], env: Record<string, string> = {}): Promise<string> {
    const exit = await run(argv, env);
    return Exit.isSuccess(exit) ? exit.value : (Cause.squash(exit.cause) as CliError).message;
  }

  test("refused when none is usable, saying that one is enough", async () => {
    const message = await output(["either"]);
    expect(message).toStartWith("two_either needs an API key, one of these is enough: RDW_APP_TOKEN is not set here.");
    expect(message).toContain("FAKE_API_KEY is not set here.");
    expect(message.split("\n")).toHaveLength(2);
    expect(await output(["either", "--json"], { RDW_APP_TOKEN: VALUE })).toContain("ran");
  });

  test("a tool that needs both kinds names both, with one hint", async () => {
    const message = await output(["both"]);
    expect(message).toStartWith("two_both needs an API key: RDW_APP_TOKEN is not set here.");
    expect(message).toContain("two_both needs an API key, one of these is enough: FAKE_API_KEY is not set here.");
    expect(message.split("\n")).toHaveLength(2);
  });

  test("source help: what it needs, then what it does more with", async () => {
    const without = await output([]);
    expect(without).toMatch(/ {2}either +Either \(needs RDW_APP_TOKEN or FAKE_API_KEY\)\n/);
    expect(without).toMatch(/ {2}both +Both \(needs RDW_APP_TOKEN, and FAKE_API_KEY or OTHER_API_KEY\)\n/);
    expect(await output([], { RDW_APP_TOKEN: VALUE })).toMatch(/ {2}either +Either \(does more with FAKE_API_KEY\)\n/);
  });
});

describe("a source with a key", () => {
  const VALUE = "fake-key-0123456789";
  const key = { name: "RDW_APP_TOKEN", header: "x-api-key", hosts: ["keyed.example"], unlocks: "the keyed tools", request: "https://keyed.example/request" } as const;
  const open = defineTool({ name: "keyed_open", title: "Open", description: "Open.", parameters: Schema.Struct({}), readOnly: true, handler: () => Effect.map(Effect.service(AppConfig), (c) => ({ hosted: c.hosted })) });
  const locked = defineTool({
    name: "keyed_locked",
    title: "Locked",
    description: "Locked.",
    parameters: Schema.Struct({}),
    readOnly: true,
    requiresEnv: ["RDW_APP_TOKEN"],
    handler: () => Effect.map(Effect.service(AppConfig), (c) => ({ length: c.sourceEnv.RDW_APP_TOKEN?.length ?? 0, cacheDir: c.cacheDir })),
  });
  const spawning = defineTool({
    name: "keyed_spawn",
    title: "Spawn",
    description: "Spawn.",
    parameters: Schema.Struct({}),
    readOnly: true,
    handler: () => Effect.flatMap(SpawnChild, (spawn) => Effect.map(spawn("node", []), (started) => ({ started }))),
  });
  const commands: Source["commands"] = new Map<string, SourceCommandEntry>([
    ["free", { summary: "Free", run: () => Effect.succeed("free") }],
    ["own", { summary: "Own key check", run: () => Effect.fail(keyNeeded(loadConfig({}), [key], "This command")) }],
    ["upstream", { summary: "Upstream failure", run: () => Effect.fail(new UpstreamError({ source: "keyed", status: 503, message: "503: down", reason: "status" })) }],
  ]);
  const KEYED: Source = { ...FAKE, id: "keyed", name: "Keyed", keys: [key], tools: [open, locked, spawning], commands };
  const WHOLE: Source = { ...KEYED, id: "whole", name: "Whole", requiresEnv: ["RDW_APP_TOKEN"], tools: [{ ...open, name: "whole_open" }] };
  const KEY_LIST: readonly Source[] = [makeMetaSource([KEYED, WHOLE]), KEYED, WHOLE];

  async function run(argv: readonly string[], env: Record<string, string> = {}, spawner?: (env: Record<string, string | undefined>) => Spawner) {
    const dir = mkdtempSync(join(tmpdir(), "dutch-data-cli-"));
    let out = "";
    let err = "";
    const io: CliIO = { out: (s) => void (out += s), err: (s) => void (err += s) };
    try {
      const exit = await Effect.runPromiseExit(cliMain(argv, { CACHE_DIR: dir, ...env }, io, KEY_LIST, spawner));
      return { code: Exit.isSuccess(exit) ? 0 : Runtime.getErrorExitCode(Cause.squash(exit.cause)), out, err };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  async function withFiles(contents: readonly string[], body: (paths: string[]) => Promise<void>): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), "dutch-data-envfile-"));
    try {
      const paths = contents.map((text, i) => {
        const path = join(dir, `keys${i}.env`);
        writeFileSync(path, text);
        return path;
      });
      await body(paths);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const HINT = howToSetKey(loadConfig({}));
  const NEEDS = "needs an API key: RDW_APP_TOKEN is not set here. It unlocks the keyed tools. Request it at https://keyed.example/request.";

  test("a tool without its key is refused with what is needed and how to set it; its --help works", async () => {
    const r = await run(["keyed", "locked"]);
    expect(r).toEqual({ code: 1, out: "", err: `keyed_locked ${NEEDS}\n${howToSetKey({ ...loadConfig({}), processMode: "cli" })}\n` });
    expect(await run(["keyed", "locked", "--help"])).toMatchObject({ code: 0, err: "" });
    expect((await run(["keyed", "open"])).code).toBe(0);
    expect((await run(["keyed", "locked", "--json"], { KEYS_FROM_PROXY: "RDW_APP_TOKEN" })).out).toContain('"length":0');
  });

  test("--help of what cannot run here ends with the refusal of a call, SOURCES first", async () => {
    const tool = await run(["keyed", "locked", "--help"]);
    expect(tool.out).toStartWith("dutch-data keyed locked");
    expect(tool.out).toContain(`\n\nkeyed_locked ${NEEDS}\n`);
    const excluded = await run(["keyed", "locked", "--help"], { SOURCES: "whole" });
    expect(excluded.out).toContain("\n\nKeyed is not in SOURCES (whole)");
    expect(excluded.out).not.toContain("needs an API key");
    const command = await run(["whole", "free", "--help"]);
    expect(command).toMatchObject({ code: 0, err: "" });
    expect(command.out).toStartWith(`free\n\ndutch-data whole free ${NEEDS}\n`);
  });

  test("a command is refused only for the source's own key", async () => {
    expect(await run(["keyed", "free"])).toEqual({ code: 0, out: "free\n", err: "" });
    const r = await run(["whole", "free"]);
    expect(r.code).toBe(1);
    expect(r.err).toStartWith(`dutch-data whole free ${NEEDS}\n`);
    expect((await run(["whole", "open"])).err).toStartWith(`whole_open ${NEEDS}\n`);
  });

  test("a command's own failure prints the hint too; an upstream one only its message", async () => {
    expect(await run(["keyed", "own"])).toEqual({ code: 1, out: "", err: `This command ${NEEDS}\n${HINT}\n` });
    expect(await run(["keyed", "upstream"])).toEqual({ code: 1, out: "", err: "503: down\n" });
  });

  test("source help marks what needs a key that is not there", async () => {
    const help = (await run(["keyed"])).out;
    expect(help).toMatch(/ {2}locked +Locked \(needs RDW_APP_TOKEN\)\n/);
    expect(help).toMatch(/ {2}open +Open\n/);
    expect(help).toMatch(/ {2}free +Free \(CLI only\)\n/);
    const whole = (await run(["whole"])).out;
    expect(whole).toMatch(/ {2}open +Open \(needs RDW_APP_TOKEN\)\n/);
    expect(whole).toMatch(/ {2}free +Free \(CLI only\) \(needs RDW_APP_TOKEN\)\n/);
    expect((await run(["keyed"], { RDW_APP_TOKEN: VALUE })).out).not.toContain("needs ");
  });

  test("--env-file: both forms, anywhere before --, later file wins, settings too", () =>
    withFiles([`RDW_APP_TOKEN=abc\nCACHE_DIR=/nonexistent\n`, `export RDW_APP_TOKEN="${VALUE}"\n`], async ([a, b]) => {
      for (const argv of [
        ["--env-file", a!, "--env-file", b!, "keyed", "locked", "--json"],
        ["keyed", `--env-file=${a}`, "locked", "--json", `--env-file=${b}`],
      ]) {
        const r = await run(argv);
        expect(r).toMatchObject({ code: 0, err: "" });
        expect(r.out).toContain(`"length":${VALUE.length}`);
        expect(r.out).not.toContain("0123456789");
        // the environment's CACHE_DIR wins over the file's
        expect(r.out).not.toContain("/nonexistent");
      }
      expect((await run(["sources", "--env-file", b!, "--details", "--json"])).out).toContain('"state":"set"');
      expect((await run(["keyed", "locked", "--env-file", b!, "--json"], { RDW_APP_TOKEN: "abc" })).out).toContain('"length":3');
      expect((await run(["keyed", "locked", "--env-file", b!, "--json"], { RDW_APP_TOKEN: "${user_config.x}" })).out).toContain(`"length":${VALUE.length}`);
      // after -- it is an ordinary word
      expect((await run(["keyed", "locked", "--", "--env-file", b!])).code).toBe(1);
    }));

  test.each([
    ["prefixed, then bare", "DUTCH_DATA_RDW_APP_TOKEN=first\n", "RDW_APP_TOKEN=second0\n", 7],
    ["bare, then prefixed", "RDW_APP_TOKEN=first\n", "DUTCH_DATA_RDW_APP_TOKEN=second0\n", 7],
    ["the later file names no key", "DUTCH_DATA_RDW_APP_TOKEN=first\n", "LOG_LEVEL=error\n", 5],
    ["an empty value clears nothing", "RDW_APP_TOKEN=first\n", "DUTCH_DATA_RDW_APP_TOKEN=\nRDW_APP_TOKEN=\n", 5],
    ["nor does a placeholder", "RDW_APP_TOKEN=first\n", "DUTCH_DATA_RDW_APP_TOKEN=${user_config.x}\nRDW_APP_TOKEN=${user_config.x}\n", 5],
    ["both forms in one file", "", "RDW_APP_TOKEN=first\nDUTCH_DATA_RDW_APP_TOKEN=second0\n", 7],
  ])("--env-file twice, %s", (_name, first, second, length) =>
    withFiles([first, second], async ([a, b]) => {
      expect((await run(["keyed", "locked", "--env-file", a!, "--env-file", b!, "--json"])).out).toContain(`"length":${length}`);
    }));

  test("--env-file: a key and its DUTCH_DATA_ form are one variable for the environment", () =>
    withFiles([`DUTCH_DATA_RDW_APP_TOKEN=${VALUE}\n`, `RDW_APP_TOKEN=${VALUE}\n`], async ([prefixed, bare]) => {
      for (const [file, env] of [[prefixed!, { RDW_APP_TOKEN: "abc" }], [bare!, { DUTCH_DATA_RDW_APP_TOKEN: "abc" }], [prefixed!, { DUTCH_DATA_RDW_APP_TOKEN: "abc" }]] as const)
        expect((await run(["keyed", "locked", "--env-file", file, "--json"], env)).out).toContain('"length":3');
      // an unset one does not count: the file fills in
      expect((await run(["keyed", "locked", "--env-file", prefixed!, "--json"], { RDW_APP_TOKEN: "" })).out).toContain(`"length":${VALUE.length}`);
    }));

  test("--help of a tool without its key ends with the refusal", async () => {
    const refused = (await run(["keyed", "locked"])).err;
    const help = await run(["keyed", "locked", "--help"]);
    expect(help).toMatchObject({ code: 0, err: "" });
    expect(help.out).toStartWith("dutch-data keyed locked");
    expect(help.out).toEndWith(`\n\n${refused}`);
    expect((await run(["keyed", "locked", "--help"], { RDW_APP_TOKEN: VALUE })).out).not.toContain("API key");
    expect((await run(["keyed", "open", "--help"])).out).not.toContain("API key");
  });

  test("--env-file errors: exit 2, the path and the line number, never what is in the file", () =>
    withFiles([`RDW_APP_TOKEN=${VALUE}\n${VALUE}\n`, `RDW_APP_TOKEN=${VALUE} x\n`], async ([bad, spaced]) => {
      expect(await run(["keyed", "locked", "--env-file", bad!])).toEqual({ code: 2, out: "", err: `configuration error: --env-file: ${bad}, line 2: expected NAME=value\n` });
      expect(await run(["keyed", "locked", "--env-file", spaced!])).toEqual({ code: 2, out: "", err: "configuration error: RDW_APP_TOKEN: the value has a space, line break or other character that an API key cannot have\n" });
      expect(await run(["sources", "--env-file", "/nonexistent/keys.env"])).toEqual({ code: 2, out: "", err: "configuration error: --env-file: cannot read /nonexistent/keys.env (ENOENT)\n" });
      for (const argv of [["sources", "--env-file"], ["sources", "--env-file="], ["--env-file", "--json", "sources"], ["sources", "--env-file", "--"]]) {
        expect(await run(argv)).toEqual({ code: 2, out: "", err: "configuration error: --env-file needs a file name\n" });
      }
    }));

  test("--env-file cannot switch off the AUTH_TOKEN check", () =>
    withFiles(["AUTH_TOKEN=\n", "AUTH_TOKEN=${AUTH_TOKEN}\n"], async ([empty, placeholder]) => {
      for (const [file, env] of [[empty!, { AUTH_TOKEN: "${AUTH_TOKEN}" }], [placeholder!, {}]] as const) {
        const r = await run(["serve", "--env-file", file], env);
        expect(r.code).toBe(2);
        expect(r.err).toContain("AUTH_TOKEN");
      }
    }));

  test("the spawner gets the merged environment; without one nothing is started", () =>
    withFiles(["WETTEN_INDEX=off\n"], async ([file]) => {
      const seen: Array<string | undefined> = [];
      const spawner = (env: Record<string, string | undefined>): Spawner => () => Effect.sync(() => (seen.push(env.WETTEN_INDEX), true));
      expect((await run(["keyed", "spawn", "--env-file", file!, "--json"], {}, spawner)).out).toContain('"started":true');
      expect(seen).toEqual(["off"]);
      expect((await run(["keyed", "spawn", "--json"])).out).toContain('"started":false');
    }));

  test("the help names --env-file", () => {
    expect(helpText(KEY_LIST)).toContain("\nOptions for every command:\n  --env-file <file>  ");
    // its own block: the output paragraph runs on unbroken
    expect(helpText(KEY_LIST)).toContain("parts of it.\nMCP results (mcp, serve): --toon or --json, else OUTPUT_FORMAT, else TOON.\nEnvironment: ");
  });

  test("serve is hosted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dutch-data-cli-"));
    const probe: Server = createServer();
    await new Promise<void>((r) => probe.listen(0, "127.0.0.1", () => r()));
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>((r) => probe.close(() => r()));
    const fiber = Effect.runFork(cliMain(["serve"], { CACHE_DIR: dir, PORT: String(port), HOST: "127.0.0.1", LOG_LEVEL: "error" }, { out: () => {}, err: () => {} }, KEY_LIST));
    try {
      const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
      const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "keyed_open", arguments: {}, _meta: meta } });
      const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "keyed_open" };
      let text = "";
      for (let i = 0; i < 100 && !text; i++) {
        try {
          text = await (await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers, body })).text();
        } catch {
          await new Promise((r) => setTimeout(r, 20));
        }
      }
      expect(text).toContain("hosted: true");
    } finally {
      await Effect.runPromise(Fiber.interrupt(fiber));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a tool command is not hosted", async () => {
    expect((await run(["keyed", "open", "--json"])).out).toContain('"hosted":false');
  });
});
