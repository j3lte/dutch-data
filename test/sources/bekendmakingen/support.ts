/** Shared by the bekendmakingen tests: fixtures, a fake KOOP SRU + PDOK, calling a tool like the CLI. */
import { readFileSync } from "node:fs";
import { Effect, Schema } from "effect";
import { runTool } from "../../../src/core/runner.ts";
import type { ToolDef, ToolServices } from "../../../src/core/tool.ts";
import { json, text, type Route } from "../../support/effect.ts";

export type Obj = Record<string, unknown>;

export function fixture(name: string): string {
  return readFileSync(new URL(`../../fixtures/bekendmakingen/${name}`, import.meta.url), "utf8");
}

const NS = 'xmlns:sru="http://docs.oasis-open.org/ns/search-ws/sruResponse" xmlns:facet="http://docs.oasis-open.org/ns/search-ws/facetedResults"';

/** A facet-only answer (maximumRecords=0) with the given terms, in the shape of the live server. */
export function facetXml(index: string, terms: readonly [string, number][], total = 1000): string {
  const body = terms.map(([t, n]) => `<facet:term><facet:actualTerm>${t}</facet:actualTerm><facet:query>${index}=="${t}"</facet:query><facet:count>${n}</facet:count></facet:term>`).join("");
  return `<?xml version="1.0"?><sru:searchRetrieveResponse ${NS}><sru:version>2.0</sru:version><sru:numberOfRecords>${total}</sru:numberOfRecords><sru:facetedResults><facet:facet><facet:index>${index}</facet:index><facet:terms>${body}</facet:terms></facet:facet></sru:facetedResults></sru:searchRetrieveResponse>`;
}

export function xml(body: string, status = 200): Response {
  return text(body, status, "application/xml");
}

export interface SruRequest {
  query: string;
  params: URLSearchParams;
  facet: string | null;
}

/** The SRU endpoint over a function of the CQL query; `undefined` answers a 404 (no mock route). */
export function sruRoute(answer: (r: SruRequest) => Response | string | undefined): Route {
  return (u) => {
    if (u.hostname !== "repository.overheid.nl" || u.pathname !== "/sru") return undefined;
    const r = answer({ query: u.searchParams.get("query") ?? "", params: u.searchParams, facet: u.searchParams.get("facetLimit") });
    return typeof r === "string" ? xml(r) : r;
  };
}

export interface Place {
  type: string;
  weergavenaam: string;
  /** "lon lat" */
  at: string;
}

/** A Locatieserver that finds every input at `place`. */
export function pdokRoute(place: Place | undefined): Route {
  return (u) => {
    if (u.hostname !== "api.pdok.nl") return undefined;
    const docs = place ? [{ type: place.type, weergavenaam: place.weergavenaam, centroide_ll: `POINT(${place.at})`, gemeentecode: "0344" }] : [];
    return json({ response: { numFound: docs.length, start: 0, docs } });
  };
}

export const OUDEGRACHT: Place = { type: "adres", weergavenaam: "Oudegracht 119, 3511AH Utrecht", at: "5.1205 52.0905" };

export function either(...routes: Route[]): Route {
  return (u, c) => {
    for (const r of routes) {
      const out = r(u, c);
      if (out) return out;
    }
    return undefined;
  };
}

/** Decode like the CLI, then run the handler. */
export function callE(tool: ToolDef, input: Obj = {}): Effect.Effect<Obj, unknown, ToolServices> {
  const decoded = Schema.decodeUnknownEffect(tool.parameters)(input) as Effect.Effect<ToolDef["parameters"]["Type"], Schema.SchemaError>;
  return Effect.flatMap(decoded, (i) => tool.handler(i) as Effect.Effect<Obj, unknown, ToolServices>);
}

export function viaRunner(tool: ToolDef, input: Obj, format: "toon" | "json" = "json") {
  return runTool(tool, input, { decode: true, deadline: false, format });
}
