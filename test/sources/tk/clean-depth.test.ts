// tk_raw passes any answer through `clean` before the result is formatted. Offline.
import { describe, expect, test } from "bun:test";
import { runTool } from "../../../src/core/runner.ts";
import type { ToolDef } from "../../../src/core/tool.ts";
import { source } from "../../../src/sources/tk/index.ts";
import { clean, truncatedNavs } from "../../../src/sources/tk/odata.ts";
import { json, runTest } from "../../support/effect.ts";
import { nested } from "../../support/nested.ts";

describe("very deeply nested data", () => {
  test("clean stops at the depth limit and leaves the rest for the format to refuse", () => {
    let below: unknown = { "a@odata.type": "x" };
    for (let i = 0; i < 64; i++) below = [below];
    let out = clean(below);
    for (let i = 0; i < 64; i++) out = (out as unknown[])[0];
    expect(out).toEqual({ "a@odata.type": "x" });
  });

  test("clean drops an annotation on the last level that is shown", () => {
    let value: unknown = { a: 1, "a@odata.type": "x" };
    for (let i = 1; i < 64; i++) value = [value];
    let out = clean(value);
    for (let i = 1; i < 64; i++) out = (out as unknown[])[0];
    expect(out).toEqual({ a: 1 });
  });

  test("truncatedNavs reads down to the same level", () => {
    const at = (level: number) => {
      let value: unknown = { "Stemming@odata.nextLink": "x" };
      for (let i = 1; i < level; i++) value = [value];
      return truncatedNavs([value]);
    };
    expect(at(64)).toEqual(["Stemming"]);
    expect(at(65)).toEqual([]);
  });

  test.each([["Zaak"], ["Zaak(00000000-0000-0000-0000-000000000000)"]])("tk_raw %s: a tool error", async (path) => {
    const tool = source.tools.find((t) => t.name === "tk_raw") as ToolDef;
    const deep = nested("arrays", 2_000);
    const out = await runTest(runTool(tool, { path }, { decode: true, deadline: false, format: "json" }), { route: () => json(path.includes("(") ? { a: deep } : { value: [{ a: deep }] }) });
    expect(out.text).toContain("very deeply nested (over 64 levels)");
    expect(out.isError).toBe(true);
  });
});
