/**
 * Shared by the rce tool tests: a fake register and PDOK, and a tool caller. The fixtures are real answers of
 * 2026-12-22, count-berlage* of 2026-12-25 (long texts cut); the value lists are small hand-made ones in the same shape.
 */
import { readFileSync } from "node:fs";
import { Effect, Schema } from "effect";
import type { ToolDef, ToolServices } from "../../../src/core/tool.ts";
import { tools } from "../../../src/sources/rce/tools.ts";
import { drive, json, runTest, testSession as session, world, type Route } from "../../support/effect.ts";

export type Obj = Record<string, unknown>;
export type Binding = Record<string, string>;

export const fixture = (name: string): unknown => JSON.parse(readFileSync(new URL(`../../fixtures/rce/${name}`, import.meta.url), "utf8"));

/** Rows as the endpoint sends them. */
export const table = (rows: readonly Binding[]) => ({ results: { bindings: rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, { value: v }]))) } });

const GEMEENTEN = ["Enschede", "'s-Gravenhage", "Bergen (L)", "Bergen (NH)", "Hengelo (O)", "Amsterdam", "Utrecht"];
const WOONPLAATSEN: Binding[] = [
  { a: "Enschede", b: "Enschede", n: "129" },
  { a: "'s-Gravenhage", b: "'s-Gravenhage", n: "10" },
  { a: "'S-Gravenhage", b: "'s-Gravenhage", n: "2" },
  { a: "Hengelo", b: "Hengelo (O)", n: "74" },
  { a: "Hengelo", n: "1" },
  { a: "Hengelo (Gld)", b: "Bronckhorst", n: "30" },
  { a: "Laren", b: "Lochem", n: "36" },
  { a: "Laren", b: "Laren", n: "85" },
];
const ID = "https://data.cultureelerfgoed.nl/term/id/rn/2/";
const concept = (n: number, label: string, parent?: number): Binding => ({ c: `${ID}00000000-0000-0000-0000-00000000000${n}`, label, ...(parent ? { b: `${ID}00000000-0000-0000-0000-00000000000${parent}` } : {}) });
const FUNCTIONS = [concept(1, "Industrie- en poldermolen"), concept(2, "Molen", 1), concept(3, "Korenmolen", 1), concept(4, "Woonhuis(K)")];

export interface Fake {
  /** Answer of a register query; undefined falls through to the value lists, then to an empty table. */
  register?: (query: string) => unknown;
  pdok?: (url: URL) => unknown;
}

const LIST_ANSWERS: readonly (readonly [(q: string) => boolean, Binding[]])[] = [
  [(q) => q.includes("SELECT DISTINCT ?c (STR(?l)"), FUNCTIONS],
  [(q) => q.includes("ceo:gemeentenaam ?a } LIMIT 2000"), GEMEENTEN.map((a) => ({ a }))],
  [(q) => q.includes("GROUP BY ?a ?b LIMIT 10000"), WOONPLAATSEN],
];

function route(fake: Fake): Route {
  return (u) => {
    if (u.hostname === "api.pdok.nl") return json(fake.pdok?.(u) ?? { response: { numFound: 0, docs: [] } });
    if (u.hostname !== "api.linkeddata.cultureelerfgoed.nl") return undefined;
    const query = u.searchParams.get("query") ?? "";
    const own = fake.register?.(query);
    if (own instanceof Response || own instanceof Promise) return own as Response | Promise<Response>;
    return json(own ?? table(LIST_ANSWERS.find(([is]) => is(query))?.[1] ?? []));
  };
}

/** The register queries the last call sent, in order. */
export function queries(): string[] {
  return world()
    .calls.map((c) => new URL(c.url))
    .filter((u) => u.hostname === "api.linkeddata.cultureelerfgoed.nl")
    .map((u) => u.searchParams.get("query") ?? "");
}

function tool(name: string): ToolDef {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(name);
  return t;
}

/** Decode like the CLI, then run the handler. */
function callE(name: string, input: Obj): Effect.Effect<Obj, unknown, ToolServices> {
  const t = tool(name);
  const decoded = Schema.decodeUnknownEffect(t.parameters)(input) as Effect.Effect<ToolDef["parameters"]["Type"], Schema.SchemaError>;
  return Effect.flatMap(decoded, (i) => t.handler(i) as Effect.Effect<Obj, unknown, ToolServices>);
}

export function call(name: string, input: Obj, fake: Fake = {}): Promise<Obj> {
  return runTest(drive(callE(name, input)), { route: route(fake), clock: "test" });
}

export function fails(name: string, input: Obj, fake: Fake = {}): Promise<{ message: string; hint?: string; _tag: string }> {
  return runTest(Effect.flip(drive(callE(name, input))), { route: route(fake), clock: "test" }) as Promise<{ message: string; hint?: string; _tag: string }>;
}

/** Several calls over one cache. */
export function testSession(fake: Fake): { call: (name: string, input: Obj) => Promise<Obj>; dispose: () => Promise<void> } {
  const s = session({ route: route(fake), clock: "test" });
  return { call: (name, input) => s.run(drive(callE(name, input))), dispose: s.dispose };
}
