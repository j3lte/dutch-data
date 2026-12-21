/** Shared by the pdok tests: fixtures trimmed from live PDOK answers (2026-12-21), the fake Locatieserver, and a tool call like the CLI's. */
import { readFileSync } from "node:fs";
import { Effect, Schema } from "effect";
import type { ToolDef, ToolServices } from "../../../src/core/tool.ts";
import { source } from "../../../src/sources/pdok/index.ts";
import { json, type Route } from "../../support/effect.ts";

export function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`../../fixtures/pdok/${name}`, import.meta.url), "utf8"));
}

function tool(name: string): ToolDef {
  const t = source.tools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
}

export function callE(name: string, input: Record<string, unknown> = {}): Effect.Effect<Record<string, unknown>, unknown, ToolServices> {
  const t = tool(name);
  const decoded = Schema.decodeUnknownEffect(t.parameters)(input) as Effect.Effect<ToolDef["parameters"]["Type"], Schema.SchemaError>;
  return Effect.flatMap(decoded, (i) => t.handler(i) as Effect.Effect<Record<string, unknown>, unknown, ToolServices>);
}

export function docs(...d: Record<string, unknown>[]): Response {
  return json({ response: { numFound: d.length, start: 0, docs: d } });
}

/** Docs of a fixture answer. */
export function fixtureDocs(name: string): Record<string, unknown>[] {
  return (fixture(name) as { response: { docs: Record<string, unknown>[] } }).response.docs;
}

/**
 * The Locatieserver as the fixtures recorded it: reverse (areas + perceel at the Dam, nearest address, parcel only),
 * `free` (the address Dam 1, parcels by id, by name). Anything else is undefined (a 404 in the fake fetch).
 */
export const locatieserver: Route = (u) => {
  if (u.hostname !== "api.pdok.nl") return undefined;
  const fq = u.searchParams.get("fq") ?? "";
  const types = u.searchParams.getAll("type");
  if (u.pathname.endsWith("/reverse")) {
    if (types.join() === "adres") return json(fixture("reverse-adres-dam.json"));
    return json(fixture(types.length > 1 ? "reverse-areas-dam.json" : "reverse-perceel-dam.json"));
  }
  if (!u.pathname.endsWith("/free")) return undefined;
  if (fq.includes("kadastrale_gemeentenaam")) return json(fixture("perceel-amsterdam-f-6417.json"));
  if (fq.includes("identificatie:(")) return json(fixture(u.searchParams.get("fl")?.includes("geometrie_ll") ? "perceel-dam-ids-geometry.json" : "perceel-dam-ids.json"));
  if (fq.includes("identificatie:")) return json(fixture("perceel-amsterdam-f-6417.json"));
  if (fq.includes("type:adres") || fq.includes("adresseerbaarobject_id:") || fq.includes("nummeraanduiding_id:")) return json(fixture("free-dam1.json"));
  return undefined;
};

export const PAND_PATH = "/kadaster/bag/ogc/v2/collections/pand/items/d901f28c-00ff-5eac-9815-f1d7147cb9cf";

/** The BAG OGC API as the fixtures recorded it: the verblijfsobject of Dam 1 and its pand. */
export const bag: Route = (u) => {
  if (u.hostname !== "api.pdok.nl") return undefined;
  if (u.pathname === "/kadaster/bag/ogc/v2/collections/verblijfsobject/items") return json(fixture("bag-vbo-dam1.json"));
  return u.pathname === PAND_PATH ? json(fixture("bag-pand-dam1.json")) : undefined;
};

/** Locatieserver and BAG together. */
export const pdok: Route = (u, c) => locatieserver(u, c) ?? bag(u, c);
