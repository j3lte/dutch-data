// The raw CKAN and GET passthroughs answer a very deeply nested reply with a tool error. Offline.
import { describe, expect, test } from "bun:test";
import { runTool } from "../../../src/core/runner.ts";
import type { ToolDef } from "../../../src/core/tool.ts";
import { source } from "../../../src/sources/overheid/index.ts";
import { json, runTest } from "../../support/effect.ts";
import { nested } from "../../support/nested.ts";

const MESSAGE = "very deeply nested (over 64 levels)";

describe("very deeply nested replies", () => {
  test.each<[string, Record<string, unknown>, (deep: unknown) => unknown]>([
    ["overheid_ckan", { action: "package_show", params: "id=x" }, (deep) => ({ success: true, result: deep })],
    ["overheid_get", { url: "https://93.184.216.34/a.json" }, (deep) => deep],
  ])("%s", async (name, input, body) => {
    const tool = source.tools.find((t) => t.name === name) as ToolDef;
    const out = await runTest(runTool(tool, input, { decode: true, deadline: false, format: "json" }), { route: () => json(body(nested("rows", 100))) });
    expect(out.text).toContain(MESSAGE);
    expect(out.isError).toBe(true);
  });
});
