/** Shared by the rijksfin tests: fixtures, a fake rijksfinancien.nl route table and a tool caller. */
import { readFileSync } from "node:fs";
import { Effect, Schema } from "effect";
import { runTool } from "../../../src/core/runner.ts";
import type { ToolDef, ToolServices } from "../../../src/core/tool.ts";
import { tools } from "../../../src/sources/rijksfin/tools.ts";
import { drive, json, runTest, type Route } from "../../support/effect.ts";

export type Obj = Record<string, unknown>;

export const API = "/open-data/api/json";

export function fixture<T = unknown>(name: string): T {
  return JSON.parse(readFileSync(new URL(`../../fixtures/rijksfin/${name}`, import.meta.url), "utf8")) as T;
}

export function tool(name: string): ToolDef {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(name);
  return t;
}

type Handler = (u: URL) => Response | undefined;

export interface Fake {
  /** Budget tables by `year:phase:chapter` (chapter `*` = whole year); anything else answers 404 `[]` like the API. */
  budget?: Record<string, unknown>;
  /** Overrides of the whole route (checked first). */
  extra?: Handler;
  /** The instruments pieces. */
  years?: unknown;
  lists?: Record<string, unknown>;
  drill?: (u: URL) => unknown;
  v1?: unknown;
}

export const BUDGET: Record<string, unknown> = {
  "2024:OWB:*": fixture("bt-2024-owb-year.json"),
  "2024:JV:*": fixture("bt-2024-jv-year.json"),
  "2024:OWB:VII": fixture("bt-2024-owb-vii.json"),
  "2024:JV:VII": fixture("bt-2024-jv-vii.json"),
  "2024:OWB:B": fixture("bt-2024-owb-b.json"),
  "2024:JV:B": fixture("bt-2024-jv-b.json"),
};

/** A fake www.rijksfinancien.nl. */
export function rfRoute(f: Fake = {}): Route {
  const budget = f.budget ?? BUDGET;
  return (u): Response | undefined => {
    if (u.hostname !== "www.rijksfinancien.nl" || !u.pathname.startsWith(API)) return undefined;
    const early = f.extra?.(u);
    if (early) return early;
    const path = u.pathname.slice(API.length);
    if (path === "/budgettaire_tabellen") {
      const key = `${u.searchParams.get("year")}:${u.searchParams.get("phase")}:${(u.searchParams.get("chapter") ?? "*").toUpperCase()}`;
      return key in budget ? json(budget[key]) : json([], 404);
    }
    if (path === "/v2/financiele_instrumenten/available_years") return json(f.years ?? fixture("v2-available-years.json"));
    if (path === "/v2/financiele_instrumenten") return json(f.drill ? f.drill(u) : fixture("v2-drill-ontvanger-uu.json"));
    if (path === "/financiele_instrumenten") return json(f.v1 ?? fixture("v1-receiver-uu.json"));
    const list = path.match(/^\/v2\/financiele_instrumenten\/(\w+)$/)?.[1];
    return list && f.lists && list in f.lists ? json(f.lists[list]) : json([], 404);
  };
}

/** Decode like the CLI, then run the handler. */
export function callE(t: ToolDef, input: Obj = {}): Effect.Effect<Obj, unknown, ToolServices> {
  const decoded = Schema.decodeUnknownEffect(t.parameters)(input) as Effect.Effect<ToolDef["parameters"]["Type"], Schema.SchemaError>;
  return Effect.flatMap(decoded, (i) => t.handler(i) as Effect.Effect<Obj, unknown, ToolServices>);
}

/** Run a tool on the fake and return the output with the URLs fetched (path + query after the API base). */
export async function call(name: string, input: Obj, route: Route): Promise<{ out: Obj; urls: string[] }> {
  const urls: string[] = [];
  const spy: Route = (u, c) => {
    urls.push(`${u.pathname.slice(API.length)}${u.search}`);
    return route(u, c);
  };
  const out = (await runTest(drive(callE(tool(name), input)), { route: spy, clock: "test" })) as Obj;
  return { out, urls };
}

/** The failure of a call as one string (the exit, JSON). */
export async function failure(name: string, input: Obj, route: Route): Promise<string> {
  const r = await runTest(drive(runTool(tool(name), input, { decode: true, deadline: false, format: "json" })), { route, clock: "test" });
  return r.isError ? JSON.stringify(r) : "";
}

/** The whole runner: decode, handler, error mapping, text. */
export function viaRunner(name: string, input: Obj, route: Route) {
  return runTest(drive(runTool(tool(name), input, { decode: true, deadline: false, format: "json" })), { route, clock: "test" });
}
