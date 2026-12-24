// The generated key lines and key table of the README, proved with fake sources: no real source requires a key yet.
import { describe, expect, test } from "bun:test";
import { keyLines, renderKeys } from "../scripts/gen-docs.ts";
import type { SourceEnvName } from "../src/core/config.ts";
import type { KeyInfo } from "../src/core/keys.ts";
import type { Source, ToolDef } from "../src/core/tool.ts";

const A = "A_KEY" as SourceEnvName;
const B = "B_KEY" as SourceEnvName;

function key(name: SourceEnvName): KeyInfo {
  return { name, header: "x-api-key", hosts: ["api.example.org"], unlocks: `the ${name} data`, request: "https://example.org/keys" };
}

function tool(name: string, extra: Partial<ToolDef> = {}): ToolDef {
  return { name, ...extra } as ToolDef;
}

function source(extra: Partial<Source>): Source {
  return { id: "fake", tools: [tool("fake_a"), tool("fake_b")], keys: [key(A)], ...extra } as Source;
}

describe("keyLines", () => {
  test.each([
    ["no keys", source({ keys: [] }), ""],
    ["optional", source({}), "  \nOptional key: `A_KEY`"],
    ["source level", source({ requiresEnv: [A] }), "  \nKeys: `A_KEY`"],
    ["one tool", source({ tools: [tool("fake_a", { requiresEnv: [A] }), tool("fake_b")] }), "  \nKeys for some tools: `A_KEY` (`fake_a`)"],
    [
      "one of, shared by tools, next to an optional key",
      source({
        keys: [key(A), key(B), key("C_KEY" as SourceEnvName)],
        tools: [tool("fake_a", { requiresOneOf: [A, B] }), tool("fake_b", { requiresOneOf: [A, B] })],
      }),
      "  \nKeys for some tools: one of `A_KEY`, `B_KEY` (`fake_a`, `fake_b`)  \nOptional key: `C_KEY`",
    ],
  ])("%s", (_name, s, expected) => {
    expect(keyLines(s)).toBe(expected);
  });
});

describe("renderKeys", () => {
  function requiredBy(s: Source, name: string): string | undefined {
    const row = renderKeys([s]).split("\n").find((l) => l.startsWith(`| \`${name}\` |`));
    return row?.split(" | ")[2];
  }

  test("header and one row per key", () => {
    expect(renderKeys([source({})])).toBe(
      "| Variable | Unlocks | Required by | Request it |\n|---|---|---|---|\n| `A_KEY` | the A_KEY data | optional | <https://example.org/keys> |",
    );
  });

  test("a source-level key lists every tool and command", () => {
    const commands = new Map([["feed", { summary: "s", run: () => undefined as never }]]);
    expect(requiredBy(source({ requiresEnv: [A], commands }), "A_KEY")).toBe("`fake_a`, `fake_b`, `dutch-data fake feed`");
  });

  test("tool keys, with one of where it applies", () => {
    const s = source({ keys: [key(A), key(B)], tools: [tool("fake_a", { requiresEnv: [A] }), tool("fake_b", { requiresOneOf: [A, B] })] });
    expect(requiredBy(s, "A_KEY")).toBe("`fake_a`, `fake_b` (one of `A_KEY`, `B_KEY`)");
    expect(requiredBy(s, "B_KEY")).toBe("`fake_b` (one of `A_KEY`, `B_KEY`)");
  });
});
