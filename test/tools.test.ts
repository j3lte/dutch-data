import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { UpstreamError, ToolInputError } from "../src/errors.ts";
import { formatResult, toPlain } from "../src/format.ts";
import { runTool } from "../src/mcp/tools.ts";
import { checkSourceSelection, enabledSources, enabledTools, sources } from "../src/sources/index.ts";
import { defineTool } from "../src/sources/types.ts";
import { parseToolArgs } from "../src/cli/index.ts";
import { cleanupTempDirs, useTempConfig } from "./helpers.ts";

beforeEach(() => {
  useTempConfig();
});
afterAll(() => cleanupTempDirs());

describe("registry", () => {
  test("tool names are unique, snake_case and prefixed with their source id", () => {
    const seen = new Set<string>();
    for (const s of sources) {
      expect(s.id).toMatch(/^[a-z0-9-]+$/);
      const prefix = `${s.id.replace(/-/g, "_")}_`;
      for (const t of s.tools) {
        expect(t.name).toMatch(/^[a-z0-9]+(_[a-z0-9]+)+$/);
        expect(t.name.startsWith(prefix)).toBe(true);
        expect(seen.has(t.name)).toBe(false);
        seen.add(t.name);
        expect(t.description.length).toBeGreaterThan(20);
        expect(t.readOnly).toBe(true);
      }
    }
  });

  test("every input property is described (the LLM reads it)", () => {
    for (const t of enabledTools()) {
      const schema = z.toJSONSchema(t.inputSchema, { io: "input", unrepresentable: "any" }) as { properties?: Record<string, { description?: string }> };
      for (const [k, p] of Object.entries(schema.properties ?? {})) {
        if (!p.description) throw new Error(`${t.name}.${k} has no description`);
      }
    }
  });
});

describe("per-tool output format", () => {
  test("a tool with outputFormat json answers in JSON under OUTPUT_FORMAT=toon", async () => {
    useTempConfig({ OUTPUT_FORMAT: "toon" });
    const base = { description: "x", inputSchema: z.object({}), readOnly: true as const, handler: async () => ({ type: "FeatureCollection", features: [{ a: 1 }, { a: 2 }] }) };
    const toon = await runTool({ ...base, name: "t_toon" }, {});
    const json = await runTool({ ...base, name: "t_json", outputFormat: "json" }, {});
    expect(toon.content[0]?.text).toStartWith("type: FeatureCollection");
    expect(JSON.parse(json.content[0]?.text ?? "")).toEqual({ type: "FeatureCollection", features: [{ a: 1 }, { a: 2 }] });
  });
});

// tk_raw, the last raw tool of the old registry, is an Effect tool since Task 22 (its RAW_TOOLS handling:
// test/app/registry.test.ts); Task 23 moves tk out and Task 24 removes this file's registry
describe.skip("raw tools", () => {
  test("every source has at least one raw passthrough, hidden with RAW_TOOLS=false", () => {
    const withRaw = new Set(sources.filter((s) => s.tools.some((t) => t.raw)).map((s) => s.id));
    for (const s of sources) if (s.id !== "dutch-data" && s.tools.length) expect(withRaw.has(s.id)).toBe(true);
    const all = enabledTools().length;
    useTempConfig({ RAW_TOOLS: "false" });
    const names = enabledTools().map((t) => t.name);
    expect(names.length).toBeLessThan(all);
    for (const s of sources) for (const t of s.tools) if (t.raw) expect(names).not.toContain(t.name);
  });
});

describe("SOURCES selection", () => {
  test("only the named sources (plus the meta source) are enabled", () => {
    // cbs (Task 21) and politie (Task 20) are in the Effect registry
    useTempConfig({ SOURCES: " TK" });
    const ids = enabledSources().map((s) => s.id);
    expect(ids).toEqual(["dutch-data", "tk"]);
    for (const t of enabledTools()) expect(t.name).toMatch(/^(dutch_data|tk)_/);
    expect(() => checkSourceSelection()).not.toThrow();
  });

  test("all, * or empty selects everything; unknown ids fail at startup", () => {
    for (const v of ["all", "*", ""]) {
      useTempConfig({ SOURCES: v });
      expect(enabledSources().length).toBe(sources.length);
    }
    useTempConfig({ SOURCES: "tk,knmi" });
    expect(() => checkSourceSelection()).toThrow("unknown source knmi");
  });
});

describe("dutch_data_sources", () => {
  test("output shape", async () => {
    const tool = enabledTools().find((t) => t.name === "dutch_data_sources");
    if (!tool) throw new Error("missing meta tool");
    const data = (await tool.handler({})) as { server: { name: string }; sources: { id: string; enabled: boolean; tools: string[] }[]; cache: unknown[] };
    expect(data.server.name).toBe("dutch-data");
    // rechtspraak (Task 18), overheid (Task 19), cbs (Task 21) and politie (Task 20) are in the Effect registry (src/app/registry.ts)
    expect(data.sources.map((s) => s.id)).toEqual(["tk"]);
    for (const s of data.sources) expect(typeof s.enabled).toBe("boolean");
    expect(Array.isArray(data.cache)).toBe(true);
  });
});

describe("runTool", () => {
  const ok = defineTool({
    name: "test_ok",
    description: "returns rows for the test suite",
    inputSchema: z.object({}),
    readOnly: true,
    async handler() {
      return { rows: [{ a: 1, b: "x" }, { a: 2, b: "y" }], gone: undefined };
    },
  });

  test("encodes TOON by default", async () => {
    const r = await runTool(ok, {});
    expect(r.isError).toBeUndefined();
    expect(r.content[0]?.text).toBe("rows[2]{a,b}:\n  1,x\n  2,y");
  });

  test("encodes JSON with OUTPUT_FORMAT=json", async () => {
    useTempConfig({ OUTPUT_FORMAT: "json" });
    const r = await runTool(ok, {});
    expect(JSON.parse(r.content[0]?.text ?? "")).toEqual({ rows: [{ a: 1, b: "x" }, { a: 2, b: "y" }] });
  });

  test("upstream and input errors become isError results", async () => {
    const up = defineTool({ ...ok, name: "test_up", handler: () => Promise.reject(new UpstreamError("cbs", 503, "Service Unavailable")) });
    const r1 = await runTool(up, {});
    expect(r1.isError).toBe(true);
    expect(r1.content[0]?.text).toBe("cbs upstream error (HTTP 503): Service Unavailable");

    const bad = defineTool({ ...ok, name: "test_bad", handler: () => Promise.reject(new ToolInputError("ambiguous region 'Bergen'", "Did you mean: Bergen (NH), Bergen (L)?")) });
    const r2 = await runTool(bad, {});
    expect(r2.isError).toBe(true);
    expect(r2.content[0]?.text).toContain("Bergen (NH)");
  });

  test("unexpected errors hide the stack", async () => {
    const boom = defineTool({ ...ok, name: "test_boom", handler: () => Promise.reject(new TypeError("x is undefined")) });
    const r = await runTool(boom, {});
    expect(r.isError).toBe(true);
    expect(r.content[0]?.text).toBe("Internal error while running the tool.");
  });
});

describe("format", () => {
  test("toPlain drops undefined keys, keeps nulls, converts dates and non-finite numbers", () => {
    expect(toPlain({ a: undefined, b: null, c: new Date(0), d: Number.NaN, e: [undefined, 1] })).toEqual({
      b: null,
      c: "1970-01-01T00:00:00.000Z",
      d: null,
      e: [null, 1],
    });
  });

  test("TOON moves long multi-line texts below the structure", () => {
    const tekst = `Paragraaf 1\n${"x".repeat(250)}\nParagraaf 2`;
    const out = formatResult({ tabel: "85458NED", tekst, kort: "a\nb" }, "toon");
    expect(out).toBe(`tabel: 85458NED\ntekst: "<text below: tekst>"\nkort: "a\\nb"\n\n--- tekst ---\n${tekst}`);
  });

  test("ndjson writes one line per element", () => {
    expect(formatResult([{ a: 1 }, { a: 2 }], "ndjson")).toBe('{"a":1}\n{"a":2}');
  });
});

describe("CLI argument parsing", () => {
  const tool = defineTool({
    name: "test_args",
    description: "argument parsing fixture for the CLI tests",
    inputSchema: z.object({
      query: z.string().describe("words"),
      top: z.number().int().optional().describe("rows"),
      regions: z.array(z.string()).optional().describe("regions"),
      ascending: z.boolean().optional().describe("sort order"),
      minInwoners: z.number().optional().describe("minimum population"),
    }),
    readOnly: true,
    positional: ["query"],
    async handler(input) {
      return input;
    },
  });

  test("positionals, kebab flags, arrays, booleans", () => {
    expect(parseToolArgs(tool, ["werkloosheid", "gemeente", "--top", "5", "--regions", "GM0363,GM0599", "--regions=GM0344", "--ascending", "--min-inwoners", "1000"])).toEqual({
      query: "werkloosheid gemeente",
      top: 5,
      regions: ["GM0363", "GM0599", "GM0344"],
      ascending: true,
      minInwoners: 1000,
    });
    expect(parseToolArgs(tool, ["x", "--no-ascending"])).toEqual({ query: "x", ascending: false });
  });

  test("escaped commas stay inside an array item", () => {
    expect(parseToolArgs(tool, ["x", "--regions", "Jaar\\, Land,GM0363"])).toEqual({ query: "x", regions: ["Jaar, Land", "GM0363"] });
  });

  test("unknown flags and bad numbers fail", () => {
    expect(() => parseToolArgs(tool, ["x", "--nope", "1"])).toThrow("unknown flag --nope");
    expect(() => parseToolArgs(tool, ["x", "--top", "many"])).toThrow("expects a number");
  });
});
