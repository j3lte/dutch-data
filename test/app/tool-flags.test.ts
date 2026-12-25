// The one description of a tool's command line, which `--help` and the source pages are both built from.
import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import { commandLine, MAP_HELP, toolFlags, usage } from "../../src/app/cli.ts";
import { sources } from "../../src/app/registry.ts";
import { boolDefault, intDefault, oneOfDefault, optNum, optStrList, str, strList } from "../../src/core/schema.ts";
import { defineTool, type Source } from "../../src/core/tool.ts";

const tool = defineTool({
  name: "fake_find_things",
  description: "Find things.",
  parameters: Schema.Struct({
    query: str("What to find."),
    perPage: intDefault("Rows.", 20, { min: 1, max: 100 }),
    sort: oneOfDefault("Order.", ["date", "name"], "date"),
    full: boolDefault("Everything.", false),
    kinds: optStrList("Kinds.", { max: 3 }),
    codes: strList("Codes.", { min: 1 }),
    above: optNum("Above.", { min: 0 }),
  }),
  readOnly: true,
  positional: ["query"],
  handler: () => null as never,
});

const source = { id: "fake", tools: [tool] } as unknown as Source;

describe("toolFlags", () => {
  const flags = toolFlags(tool);
  const byName = new Map(flags.map((f) => [f.name, f]));

  test("one entry per parameter, in schema order", () => {
    expect(flags.map((f) => f.name)).toEqual(["query", "perPage", "sort", "full", "kinds", "codes", "above"]);
  });

  test.each([
    ["query", { flag: "--query", type: "string", required: true, description: "What to find." }],
    ["perPage", { flag: "--per-page", type: "integer", required: false, default: 20, min: 1, max: 100 }],
    ["sort", { flag: "--sort", type: "string", values: ["date", "name"], default: "date" }],
    ["full", { type: "boolean", default: false }],
    ["kinds", { type: "array", items: "string", maxItems: 3, required: false }],
    ["codes", { type: "array", items: "string", minItems: 1, required: true }],
    ["above", { type: "number", min: 0 }],
  ])("%s", (name, expected) => {
    expect(byName.get(name)).toMatchObject(expected);
  });

  test("a parameter that takes two types names both", () => {
    const either = { ...tool, parameters: Schema.Struct({ section: Schema.optionalKey(Schema.Union([Schema.String, Schema.Finite])) }) };
    expect(toolFlags(either)[0]).toMatchObject({ type: "string", alternatives: ["string", "number"] });
  });
});

describe("commandLine", () => {
  test("source, command without the prefix, positionals", () => {
    expect(commandLine(source, tool)).toBe("dutch-data fake find-things <query> [flags]");
  });

  test("an optional positional stands in brackets", () => {
    const optional = { ...tool, parameters: Schema.Struct({ query: Schema.optionalKey(Schema.String) }) };
    expect(commandLine(source, optional)).toBe("dutch-data fake find-things [<query>] [flags]");
  });

  test("without a source: the tool name", () => {
    expect(commandLine(undefined, tool)).toBe("dutch-data fake_find_things <query> [flags]");
  });

  test("is the first line of the help of every tool", () => {
    for (const s of sources) for (const t of s.tools) expect(usage(s, t).split("\n")[0]).toBe(commandLine(s, t));
  });
});

describe("usage of boolean flags", () => {
  test("shows both forms and no value", () => {
    expect(usage(source, tool)).toContain("\n  --full / --no-full  Everything.");
  });

  test("so does every tool of every source", () => {
    for (const s of sources) {
      for (const t of s.tools) {
        const text = usage(s, t);
        expect(text).not.toContain("<boolean>");
        for (const f of toolFlags(t)) {
          if (f.type === "boolean") expect(text).toContain(`\n  ${f.flag} / --no-${f.flag.slice(2)}`);
        }
      }
    }
  });
});

test("the map help is exported for the docs", () => {
  expect(MAP_HELP).toStartWith("dutch-data map:");
});
