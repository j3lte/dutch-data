import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { parseToolArgs, runCli, splitFlag, takePositional } from "../src/cli/index.ts";
import { defineTool } from "../src/sources/types.ts";
import { cleanupTempDirs, restoreFetch, useTempConfig } from "./helpers.ts";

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

  // every data source is in the Effect registry since Task 23 (the old registry is empty): the per-source cases run
  // there, on the real tk tools too (test/app/cli.test.ts)
  test("output flags pick the encoding", async () => {
    const pretty = await runCli("dutch-data", ["sources"]);
    expect(pretty).toContain('\n  "server": {');
    expect(JSON.parse(await runCli("dutch-data", ["sources", "--json"])).server.name).toBe("dutch-data");
    expect(await runCli("dutch-data", ["--toon", "sources"])).toContain("sources: []");
  });

});
