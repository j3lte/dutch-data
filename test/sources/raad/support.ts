/** Shared by the raad tests: fixtures, a fake openbesluitvorming.nl, calling a tool like the CLI. */
import { readFileSync } from "node:fs";
import { runTool } from "../../../src/core/runner.ts";
import type { ToolDef } from "../../../src/core/tool.ts";
import { json, type Route } from "../../support/effect.ts";

export type Obj = Record<string, unknown>;

export function fixtureText(name: string): string {
  return readFileSync(new URL(`../../fixtures/raad/${name}`, import.meta.url), "utf8");
}

export function fixture<T = unknown>(name: string): T {
  return JSON.parse(fixtureText(name)) as T;
}

/** The fixture answers: sources, status, dcat, and a search by entityType; `over` answers first (undefined = default). */
export function raadRoute(over: (u: URL) => Response | undefined = () => undefined, seen: URL[] = []): Route {
  return (u) => {
    if (u.hostname !== "openbesluitvorming.nl") return undefined;
    seen.push(u);
    const special = over(u);
    if (special) return special;
    if (u.pathname === "/api/sources") return json(fixture("sources.json"));
    if (u.pathname === "/api/status") return json(fixture("status.json"));
    if (u.pathname === "/api/dcat") return json(fixture("dcat.json"));
    if (u.pathname !== "/api/search") return undefined;
    const type = u.searchParams.get("entityType");
    return json(fixture(type === "Motion" ? "search-motion.json" : type === "Recording" ? "search-recording.json" : "search-document.json"));
  };
}

export function searchCalls(seen: readonly URL[]): URL[] {
  return seen.filter((u) => u.pathname === "/api/search");
}

export function viaRunner(tool: ToolDef, input: Obj, format: "toon" | "json" = "json") {
  return runTool(tool, input, { decode: true, deadline: false, format });
}
