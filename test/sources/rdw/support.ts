/** Shared by the rdw tests: fixtures, a fake RDW route table and a way to call a tool the way the CLI does. */
import { readFileSync } from "node:fs";
import { Effect, Schema } from "effect";
import type { ToolDef, ToolServices } from "../../../src/core/tool.ts";
import { source } from "../../../src/sources/rdw/index.ts";
import { json, type Route } from "../../support/effect.ts";

export type Obj = Record<string, unknown>;

export function fixture<T = Obj[]>(name: string): T {
  return JSON.parse(readFileSync(new URL(`../../fixtures/rdw/${name}`, import.meta.url), "utf8")) as T;
}

export function tool(name: string): ToolDef {
  const t = source.tools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
}

/** Decode like the CLI, then run the handler. */
export function callE(name: string, input: Obj = {}): Effect.Effect<Obj, unknown, ToolServices> {
  const t = tool(name);
  const decoded = Schema.decodeUnknownEffect(t.parameters)(input) as Effect.Effect<ToolDef["parameters"]["Type"], Schema.SchemaError>;
  return Effect.flatMap(decoded, (i) => t.handler(i) as Effect.Effect<Obj, unknown, ToolServices>);
}

/** The single-quoted values of an SoQL `in (…)` / `=` clause. */
export function quoted(where: string | null): string[] {
  return [...(where ?? "").matchAll(/'((?:[^']|'')*)'/g)].map((m) => (m[1] as string).replaceAll("''", "'"));
}

/**
 * A fake opendata.rdw.nl: each dataset id maps to its rows; a `$where` on kenteken (`in (…)` or `=`) keeps only rows of
 * those plates, as the real service would. `other` answers anything else (return undefined to fall through to a 404).
 */
export function rdwRoute(sets: Record<string, readonly Obj[]>, other: Route = () => undefined): Route {
  return (u, c) => {
    const id = /^\/resource\/([a-z0-9]{4}-[a-z0-9]{4})\.json$/.exec(u.pathname)?.[1];
    const rows = id ? sets[id] : undefined;
    if (!rows) return other(u, c);
    const where = u.searchParams.get("$where");
    if (!where?.startsWith("kenteken")) return json(rows);
    const plates = new Set(quoted(where));
    return json(rows.filter((r) => plates.has(String(r.kenteken))));
  };
}

export const VEHICLE_SETS: Record<string, readonly Obj[]> = {
  "m9d7-ebf2": fixture("vehicle-voertuigen.json"),
  "8ys7-d773": fixture("vehicle-brandstof.json"),
  "vezc-m2t6": fixture("vehicle-carrosserie.json"),
  "3huj-srit": fixture("vehicle-assen.json"),
};

export const APK_SETS: Record<string, readonly Obj[]> = {
  "vkij-7mwc": fixture("apk-keuringen.json"),
  "sgfe-77wx": fixture("apk-meldingen.json"),
  "a34c-vvps": fixture("apk-gebreken.json"),
  "t49b-isb7": fixture("apk-terugroepstatus.json"),
  "j9yg-7rg9": fixture("apk-terugroepactie.json"),
  "hx2c-gt7k": fixture("apk-gebrekenref.json"),
};
