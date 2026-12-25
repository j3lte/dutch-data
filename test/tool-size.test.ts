import { describe, expect, test } from "bun:test";
import { formatReport, measureTools, overBudget, sumBySource, toolsFromBody } from "../scripts/tool-size.ts";

const SOURCE_OF = new Map([
  ["a_one", "a"],
  ["a_two", "a"],
  ["b_one", "b"],
]);

function tool(name: string, description: string): { name: string; description: string } {
  return { name, description };
}

describe("measureTools", () => {
  test("UTF-8 bytes of each tool's JSON, largest first, ties by name", () => {
    const sizes = measureTools([tool("a_one", "x"), tool("b_one", "é"), tool("a_two", "xyz")], SOURCE_OF);
    expect(sizes).toEqual([
      { name: "a_two", source: "a", bytes: JSON.stringify(tool("a_two", "xyz")).length },
      { name: "b_one", source: "b", bytes: JSON.stringify(tool("b_one", "x")).length + 1 }, // é is 2 bytes
      { name: "a_one", source: "a", bytes: JSON.stringify(tool("a_one", "x")).length },
    ]);
  });

  test("a tool of no known source is counted under ?", () => {
    expect(measureTools([tool("zz_x", "")], SOURCE_OF)[0]?.source).toBe("?");
  });
});

describe("sumBySource and overBudget", () => {
  const tools = [
    { name: "a_one", source: "a", bytes: 300 },
    { name: "a_two", source: "a", bytes: 200 },
    { name: "b_one", source: "b", bytes: 100 },
    { name: "c_one", source: "c", bytes: 50 },
  ];

  test.each([
    ["all within budget", { a: 500, b: 100, c: 60 }, []],
    ["one over", { a: 499, b: 100, c: 60 }, ["a: 500 bytes, budget 499 (+1)"]],
    ["a source without a budget fails too", { a: 500, b: 100 }, ["c: no budget in scripts/tool-size.ts (50 bytes)"]],
  ])("%s", (_label, budgets, expected) => {
    const sizes = sumBySource(tools, budgets);
    expect(sizes.map((s) => [s.source, s.tools, s.bytes])).toEqual([
      ["a", 2, 500],
      ["b", 1, 100],
      ["c", 1, 50],
    ]);
    expect(overBudget(sizes)).toEqual(expected);
  });
});

describe("formatReport", () => {
  test("sources with budgets, the total, then each tool", () => {
    const tools = [{ name: "a_one", source: "a", bytes: 4000 }];
    const report = formatReport(sumBySource(tools, {}), tools, 4002).split("\n");
    expect(report[1]).toMatch(/^a\s+1\s+4000\s+-$/);
    const roomy = formatReport(sumBySource(tools, { a: 5000 }), tools, 4002).split("\n");
    expect(roomy[1]).toMatch(/^a\s+1\s+4000\s+5000\s+25 %$/);
    expect(report[2]).toMatch(/^total\s+1\s+4002\s+\(4\.0 KB, ~1001 tokens\)$/);
    expect(report.at(-1)).toMatch(/^\s*4000\s+a\s+a_one$/);
  });
});

describe("toolsFromBody", () => {
  const msg = { jsonrpc: "2.0", id: 1, result: { tools: [{ name: "a_one" }] } };

  test.each([
    ["JSON", JSON.stringify(msg)],
    ["SSE", `event: message\ndata: ${JSON.stringify(msg)}\n\n`],
  ])("reads a %s response", (_label, body) => {
    expect(toolsFromBody(body)).toEqual([{ name: "a_one" }]);
  });

  test("an error response throws", () => {
    expect(() => toolsFromBody(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "nope" } }))).toThrow("tools/list");
  });
});
