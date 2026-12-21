/** Shared by the tenderned tests: fixtures, a fake TenderNed route table and a tool caller. */
import { readFileSync } from "node:fs";
import { Effect, Schema } from "effect";
import { runTool } from "../../../src/core/runner.ts";
import type { ToolDef, ToolServices } from "../../../src/core/tool.ts";
import { json, text, type Route } from "../../support/effect.ts";

export type Obj = Record<string, unknown>;

export const V2 = "/papi/tenderned-rs-tns/v2";

export function fixtureText(name: string): string {
  return readFileSync(new URL(`../../fixtures/tenderned/${name}`, import.meta.url), "utf8");
}

export function fixture<T = Obj>(name: string): T {
  return JSON.parse(fixtureText(name)) as T;
}

type Handler = Response | ((u: URL) => Response);
// the global Response type of the test harness and undici disagree on Headers; the harness's own helpers return the right one
type R = ReturnType<typeof json>;

/**
 * A fake www.tenderned.nl: `handlers` maps the path after `/v2` (`/publicaties`, `/publicaties/454829`) to a response
 * or a function of the URL. An unmatched path answers 404 like the real API.
 */
export function tnRoute(handlers: Record<string, Handler>): Route {
  return (u): R | undefined => {
    if (u.hostname !== "www.tenderned.nl" || !u.pathname.startsWith(V2)) return undefined;
    const h = handlers[u.pathname.slice(V2.length)];
    if (h === undefined) return json({ message: "not found" }, 404);
    return (typeof h === "function" ? h(u) : h.clone()) as R;
  };
}

/** A list answer with `total` hits and the first `rows` of the fixture page. */
export function listPage(total: number, rows = 5): Response {
  const page = fixture<{ content: unknown[] }>("list.json");
  return json({ ...page, content: page.content.slice(0, rows), totalElements: total });
}

export function emptyBody(status: number): Response {
  return text("", status);
}

/** Decode like the CLI, then run the handler. */
export function callE(tool: ToolDef, input: Obj = {}): Effect.Effect<Obj, unknown, ToolServices> {
  const decoded = Schema.decodeUnknownEffect(tool.parameters)(input) as Effect.Effect<ToolDef["parameters"]["Type"], Schema.SchemaError>;
  return Effect.flatMap(decoded, (i) => tool.handler(i) as Effect.Effect<Obj, unknown, ToolServices>);
}

/** The whole runner: decode, handler, error mapping, text. */
export function viaRunner(tool: ToolDef, input: Obj, format: "toon" | "json" = "json") {
  return runTool(tool, input, { decode: true, deadline: false, format });
}
