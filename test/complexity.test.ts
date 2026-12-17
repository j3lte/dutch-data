import { describe, expect, test } from "bun:test";
import { measureSource } from "../scripts/complexity.ts";

function ccnOf(code: string, name: string): number | undefined {
  return measureSource("x.ts", code).find((f) => f.name === name)?.ccn;
}

describe("measureSource", () => {
  test.each([
    ["straight line", "function f() { return 1; }", 1],
    ["if / else if / else", "function f(a) { if (a) return 1; else if (!a) return 2; else return 3; }", 3],
    ["ternary", "function f(a) { return a ? 1 : 2; }", 2],
    ["loops", "function f(a) { for (;;) {} for (const x of a) {} for (const k in a) {} while (a) {} do {} while (a); }", 6],
    ["switch: cases count, default does not", "function f(a) { switch (a) { case 1: case 2: return 1; default: return 0; } }", 3],
    ["catch", "function f() { try { g(); } catch { h(); } }", 2],
    ["logical operators", "function f(a, b) { return (a && b) || (a ?? b); }", 4],
    ["logical assignment", "function f(o) { o.a ||= 1; o.b ??= 2; o.c &&= 3; }", 4],
    ["optional chaining is not a branch", "function f(a) { return a?.b?.c; }", 1],
  ])("%s", (_label, code, ccn) => {
    expect(ccnOf(code, "f")).toBe(ccn);
  });

  test("nested functions are measured on their own", () => {
    const code = "function outer(xs) { if (xs) return xs.map((x) => (x ? 1 : 2)); return []; }";
    const fns = measureSource("x.ts", code);
    expect(fns.find((f) => f.name === "outer")?.ccn).toBe(2);
    expect(fns.find((f) => f.name.startsWith("(callback of xs.map"))?.ccn).toBe(2);
  });

  test("names arrow functions after their variable and tool handlers after the tool", () => {
    const code = `
      const helper = (a) => a;
      const tools = [{ name: "tk_votes", handler: async (q) => (q ? 1 : 0) }];
      class C { method() { return 1; } }`;
    const names = measureSource("x.ts", code).map((f) => f.name);
    expect(names).toEqual(["helper", "tk_votes.handler", "method"]);
  });

  test("names an Effect.fn generator after its span and counts its decisions", () => {
    const code = `
      const f = Effect.fn("core.f")(function* (a) { if (a) return 1; return yield* g(a ? 1 : 2); });
      const tools = [{ name: "tk_votes", handler: Effect.fn("tk.tk_votes")(function* (q) { return q; }) }];`;
    const fns = measureSource("x.ts", code);
    expect(fns.map((f) => [f.name, f.ccn])).toEqual([
      ["core.f", 3],
      ["tk.tk_votes", 1],
    ]);
  });

  test("reports 1-based line numbers", () => {
    expect(measureSource("x.ts", "\n\nfunction f() {}")[0]?.line).toBe(3);
  });
});
