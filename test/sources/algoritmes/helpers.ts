/** Shared by the algoritmes tests: fixtures, a fake algoritmes.overheid.nl and a tool caller. */
import { readFileSync } from "node:fs";
import { Effect, Schema } from "effect";
import { runTool } from "../../../src/core/runner.ts";
import type { ToolDef, ToolServices } from "../../../src/core/tool.ts";
import { tools } from "../../../src/sources/algoritmes/tools.ts";
import type { Answer } from "../../../src/sources/algoritmes/shape.ts";
import { drive, json, runTest, type FetchCall, type Route } from "../../support/effect.ts";

export type Obj = Record<string, unknown>;
export const API = "/api/algoritme/NLD";

export function fixture<T = Obj>(name: string): T {
  return JSON.parse(readFileSync(new URL(`../../fixtures/algoritmes/${name}`, import.meta.url), "utf8")) as T;
}

export function tool(name: string): ToolDef {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(name);
  return t;
}

export const SEARCH = fixture<Answer>("search-fraude.json");
export const FACETS = fixture<Answer>("facets.json");
/** The answer to "risicoprofilering": 64 records that hold similar words only (3 kept, trimmed fields). */
export const FUZZY = fixture<Answer>("search-fuzzy.json");
/** The facets with category Verkeer: the records' other categories are counted too. */
export const FACETS_VERKEER = fixture<Answer>("facets-verkeer.json");
export const DETAIL = fixture<Obj>("detail-91425951.json");

/** What a pure function threw, as JSON; "" when it did not. */
export function thrown(f: () => unknown): string {
  try {
    f();
  } catch (e) {
    return JSON.stringify(e);
  }
  return "";
}

/** The request bodies the fake saw. */
export interface Seen {
  bodies: Obj[];
  urls: string[];
}

type Handler = (body: Obj) => Response | undefined;

/**
 * A fake algoritmes.overheid.nl. A POST to the search route is answered by `search(body)` (default: the fraude page
 * for any body with filters, whatever they are, the facets answer for the bare `{page:1,limit:1}`; a test about what a
 * filter does to the answer passes its own `search`); GET `<API>/<lars>` is the detail fixture for
 * 91425951 and the real 404 body for anything else.
 */
export function algRoute(seen: Seen = { bodies: [], urls: [] }, search?: Handler): Route {
  return (u: URL, c: FetchCall) => {
    if (u.hostname !== "algoritmes.overheid.nl") return undefined;
    seen.urls.push(`${c.method} ${u.pathname}`);
    if (c.method === "POST" && u.pathname === API) {
      const body = JSON.parse(c.body ?? "{}") as Obj;
      seen.bodies.push(body);
      const custom = search?.(body);
      if (custom) return custom;
      const bare = Object.keys(body).length === 2 && body.limit === 1;
      return json(bare ? FACETS : SEARCH);
    }
    if (c.method === "GET" && u.pathname === `${API}/91425951`) return json(DETAIL);
    if (c.method === "GET" && u.pathname.startsWith(`${API}/`)) return json({ detail: "Kan algoritme niet vinden." }, 404);
    return undefined;
  };
}

/** Decode like the CLI, then run the handler. */
export function callE(t: ToolDef, input: Obj = {}): Effect.Effect<Obj, unknown, ToolServices> {
  const decoded = Schema.decodeUnknownEffect(t.parameters)(input) as Effect.Effect<ToolDef["parameters"]["Type"], Schema.SchemaError>;
  return Effect.flatMap(decoded, (i) => t.handler(i) as Effect.Effect<Obj, unknown, ToolServices>);
}

export function viaRunner(t: ToolDef, input: Obj) {
  return runTool(t, input, { decode: true, deadline: false, format: "json" });
}

/** Run a tool on a fake route; returns the output and what upstream saw. */
export async function call(name: string, input: Obj, handler?: Handler): Promise<{ out: Obj; seen: Seen }> {
  const seen: Seen = { bodies: [], urls: [] };
  const out = await runTest(drive(callE(tool(name), input)), { route: algRoute(seen, handler), clock: "test" });
  return { out, seen };
}
