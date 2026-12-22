/** The real registry: every string parameter described as a comma list also takes a list of strings. */
import { describe, expect, test } from "bun:test";
import { sources } from "../../src/app/registry.ts";
import { normalizeArgs } from "../../src/core/param-alias.ts";
import { commaLists, inputJsonSchema } from "../../src/core/schema.ts";
import type { ToolDef } from "../../src/core/tool.ts";

const tools: ToolDef[] = sources.flatMap((s) => [...s.tools]);

function tool(name: string): ToolDef {
  const found = tools.find((t) => t.name === name);
  if (!found) throw new Error(`no tool ${name}`);
  return found;
}

describe("comma lists", () => {
  test.each([
    ["cbs_query", "region"],
    ["cbs_query", "measures"],
    ["cbs_population", "regions"],
    ["politie_crimes", "regions"],
    ["politie_clearance", "regions"],
    ["rivm_health", "gebied"],
    ["rivm_vaccination", "regio"],
    ["tk_group_by", "properties"],
    ["cbs_neighbourhood", "areas"],
    ["cbs_origin", "countries"],
    ["cbs_migration_by_country", "countries"],
    ["cbs_migration_by_country", "measures"],
    ["politie_crimes", "category"],
    ["politie_crimes", "period"],
    ["politie_trend", "category"],
    ["politie_breakdown", "period"],
  ])("%s takes a list for %s", (name, parameter) => {
    const { parameters } = tool(name);
    const out = normalizeArgs(inputJsonSchema(parameters), { [parameter]: ["GM0344", "GM0363"] }, commaLists(parameters));
    expect(out).toEqual({ [parameter]: "GM0344,GM0363" });
  });

  test("no string parameter says it is a comma list without the mark", () => {
    const unmarked = tools.flatMap((t) => {
      const marked = commaLists(t.parameters);
      const schema = inputJsonSchema(t.parameters) as { properties?: Record<string, { type?: unknown; description?: string }> };
      return Object.entries(schema.properties ?? {})
        .filter(([name, p]) => p.type === "string" && /comma/i.test(p.description ?? "") && !marked.has(name))
        .map(([name]) => `${t.name}.${name}`);
    });
    expect(unmarked).toEqual([]);
  });
});
