import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { CliError, parseToolArgs, runCli, splitFlag, takePositional } from "../src/cli/index.ts";
import { defineTool } from "../src/sources/types.ts";
import { cleanupTempDirs, mockFetch, restoreFetch, useTempConfig } from "./helpers.ts";

beforeEach(() => {
  useTempConfig();
});
afterEach(() => restoreFetch());
afterAll(() => cleanupTempDirs());

function fixture(positional: readonly string[]) {
  return defineTool({
    name: "test_cli",
    description: "argument parsing fixture",
    inputSchema: z.object({
      first: z.string().optional().describe("first word"),
      rest: z.string().optional().describe("the remaining words"),
      codes: z.array(z.string()).optional().describe("codes"),
      ids: z.array(z.number()).optional().describe("numeric ids"),
      top: z.number().optional().describe("rows"),
      ascending: z.boolean().optional().describe("sort order"),
    }),
    readOnly: true,
    positional,
    async handler(input) {
      return input;
    },
  });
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
    ["a repeated scalar flag keeps the last value", [], ["--top", "1", "--top", "2"], { top: 2 }],
    ["fewer positionals than declared", ["first", "rest"], ["a"], { first: "a" }],
  ])("%s", (_, positional, argv, expected) => {
    expect(parseToolArgs(fixture(positional), argv)).toEqual(expected);
  });

  test.each<[string, string[], string]>([
    ["a value flag at the end", ["--top"], "--top needs a value"],
    ["--no- on a non-boolean without a value", ["--no-top"], "--no-top needs a value"],
    ["--no- with an inline value", ["--no-ascending=1"], "unknown flag --no-ascending"],
    ["an unknown flag", ["--nope"], "unknown flag --nope"],
    ["a bad boolean", ["--ascending=maybe"], '--ascending expects true or false, got "maybe"'],
    ["a positional without a declared slot", ["stray"], 'unexpected argument "stray"'],
  ])("refuses %s", (_, argv, message) => {
    expect(() => parseToolArgs(fixture([]), argv)).toThrow(message);
  });
});

describe("runCli", () => {
  test("unknown source", async () => {
    await expect(runCli("nope", [])).rejects.toThrow('unknown source or command "nope"');
  });

  test("no command lists the source's commands; an unknown command says which source", async () => {
    expect(await runCli("tk", [])).toContain("Commands:");
    await expect(runCli("tk", ["nope"])).rejects.toThrow('unknown command "nope" for tk');
  });

  test("--help and -h print the command usage, wherever they appear", async () => {
    // tk person (Task 22: an Effect tool) → tk document, still in the old registry
    const usage = await runCli("tk", ["document", "--help"]);
    expect(usage.startsWith("dutch-data tk document <document> [flags]")).toBe(true);
    expect(await runCli("tk", ["-h", "document"])).toBe(usage);
  });

  test("output flags pick the encoding", async () => {
    const pretty = await runCli("dutch-data", ["sources"]);
    expect(pretty).toContain('\n  "server": {');
    expect(JSON.parse(await runCli("dutch-data", ["sources", "--json"])).server.name).toBe("dutch-data");
    expect(await runCli("dutch-data", ["--toon", "sources"])).toContain("sources[");
  });

  test("raw tools with RAW_TOOLS=false, and sources left out by SOURCES, are refused", async () => {
    // tk raw is an Effect tool since Task 22: Task 23 re-enables this case in test/app/cli.test.ts
    useTempConfig({ SOURCES: "cbs" });
    await expect(runCli("tk", ["document", "2026D1"])).rejects.toThrow("Tweede Kamer open data is not in SOURCES (cbs)");
  });

  test("invalid input names the flag and shows the usage", async () => {
    const err = await runCli("tk", ["document"]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
    expect((err as Error).message).toStartWith("invalid input:\n  --document: ");
    expect((err as Error).message).toContain("dutch-data tk document <document> [flags]");
  });

  test("an upstream failure is a CliError without a stack trace", async () => {
    mockFetch(() => undefined);
    const err = await runCli("tk", ["document", "2026D1"]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
    expect((err as Error).message).not.toContain("    at ");
  });
});
