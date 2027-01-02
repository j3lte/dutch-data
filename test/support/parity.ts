/**
 * Tool input parity with 0.2.0: a converted tool's JSON Schema (as the Toolkit emits it) must describe the same input
 * as the zod schema did (`test/fixtures/tools-list-v020.json`). Compared per property: type, enum, bounds, lengths,
 * pattern, default, description, items, anyOf, a record's value and key schemas; and the `required` list. The root's
 * `$schema`, `additionalProperties` and `propertyNames` differ by construction and are ignored, as are the safe-integer
 * bounds both libraries add to unbounded integers.
 */
import { expect } from "bun:test";
import snapshot from "../fixtures/tools-list-v020.json";
import { inputJsonSchema } from "../../src/core/schema.ts";
import type { ToolDef } from "../../src/core/tool.ts";

const KEYS = ["type", "enum", "minimum", "maximum", "exclusiveMinimum", "minLength", "pattern", "default", "description", "minItems", "maxItems"] as const;
const SAFE_MAX = Number.MAX_SAFE_INTEGER;

interface SnapshotTool {
  name: string;
  inputSchema: { properties?: Record<string, unknown>; required?: string[] };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Object keys are strings in JSON anyway: zod states it, Effect leaves it out. */
function isStringKeys(v: unknown): boolean {
  return isRecord(v) && Object.keys(v).length === 1 && v.type === "string";
}

/** `type: ["string", "number"]` (zod) says the same as `anyOf: [{type: "string"}, {type: "number"}]` (Effect). */
function typeListAsAnyOf(schema: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(schema.type) || schema.anyOf !== undefined) return schema;
  const { type, ...rest } = schema;
  return { ...rest, anyOf: type.map((t: unknown) => ({ type: t })) };
}

/**
 * The compared keywords of one property schema, recursively for `items`, `anyOf`, a record's value schema
 * (`additionalProperties`, when an object: a boolean says nothing about values) and its key schema (`propertyNames`).
 */
export function normalizeProperty(input: unknown): Record<string, unknown> {
  if (!isRecord(input)) return {};
  const schema = typeListAsAnyOf(input);
  const out: Record<string, unknown> = {};
  for (const k of KEYS) {
    const v = schema[k];
    if (v === undefined || (k === "maximum" && v === SAFE_MAX) || (k === "minimum" && v === -SAFE_MAX)) continue;
    out[k] = v;
  }
  if (schema.items !== undefined) out.items = normalizeProperty(schema.items);
  if (Array.isArray(schema.anyOf)) out.anyOf = schema.anyOf.map(normalizeProperty);
  if (isRecord(schema.additionalProperties)) out.additionalProperties = normalizeProperty(schema.additionalProperties);
  if (isRecord(schema.propertyNames) && !isStringKeys(schema.propertyNames)) out.propertyNames = normalizeProperty(schema.propertyNames);
  return out;
}

/** Property names (sorted), `required` (sorted) and every property's compared keywords. */
export function normalizeInput(schema: unknown): { required: string[]; properties: Record<string, Record<string, unknown>> } {
  const root = isRecord(schema) ? schema : {};
  const props = isRecord(root.properties) ? root.properties : {};
  const properties: Record<string, Record<string, unknown>> = {};
  for (const name of Object.keys(props).sort()) properties[name] = normalizeProperty(props[name]);
  const required = Array.isArray(root.required) ? root.required.filter((r): r is string => typeof r === "string").sort() : [];
  return { required, properties };
}

const byName = new Map((snapshot as SnapshotTool[]).map((t) => [t.name, t]));

/** The 0.2.0 `tools/list` entry of `name`. */
export function snapshotTool(name: string): SnapshotTool {
  const entry = byName.get(name);
  if (!entry) throw new Error(`no tool ${name} in tools-list-v020.json`);
  return entry;
}

/** cbs compareTo (#28): on cbs_query and cbs_population. */
const CBS_COMPARE_TO = {
  type: "string",
  description: "One earlier period of the same frequency as `period` (default its latest), e.g. `2015`: one row per series with the change, ranked.",
};

/**
 * Optional arguments added after 0.2.0, per tool, as their JSON Schema. Additive only: an old call still decodes the
 * same (a widened enum or a new description included). Everything else must still match the snapshot, and an added
 * argument must look exactly like this.
 */
const ADDED_SINCE_020: Record<string, Record<string, Record<string, unknown>>> = {
  overheid_query: {
    gebied: {
      type: "string",
      description: "Area name ('Utrecht', 'provincie Gelderland', 'Lombok Utrecht'): rows inside it only. OGC API, ArcGIS, WFS.",
    },
    // the output columns named (a count is `aantal`); the input is the same
    agg: { type: "string", description: "'count' (column `aantal`) or 'sum|avg|min|max:veld' (column `<fn>_<veld>`; alone: one row)." },
    order: { type: "string", description: "'veld' or 'veld desc'; order a count by `aantal`." },
    point: { type: "string", description: "Address, 'lat,lon' or RD 'x,y': the place on the map." },
  },
  // the classification years reach back to 1996 (#42); an old call decodes the same
  cbs_region: { year: { type: "string", pattern: "^\\d{4}$", description: "Classification year (1996 on); default current." } },
  cbs_query: {
    asFile: { type: "boolean", description: "Only when the user asks for a file: every row that filters, level and period select, as CSV behind a temporary link for the user." },
    compareTo: CBS_COMPARE_TO,
    // widened enum (#31): per1000 with perInhabitant
    sortBy: { type: "string", enum: ["verschil", "verschil_pct", "per1000"], description: "With compareTo: verschil or verschil_pct (default; verschil for a %). With perInhabitant: per1000." },
    top: { type: "integer", minimum: 1, maximum: 10_000, description: "Top N; needs exactly one measure. Server-side, except with compareTo, perInhabitant or aggregateTo." },
    perInhabitant: { type: "boolean", description: "Add inwoners and per1000 (one count measure); top ranks per1000 (one period); with compareTo compares per1000." },
    minInhabitants: { type: "integer", minimum: 0, description: "perInhabitant: drop smaller regions (ranking a level: default 5000 gemeente, 500 wijk/buurt)." },
    aggregateTo: {
      type: "string",
      enum: ["veiligheidsregio", "ggd", "arbeidsmarktregio", "corop", "provincie"],
      description: "Sum gemeente rows (counts only) into these regions, each year by its own indeling; top ranks the sum.",
    },
  },
  cbs_population: {
    gemiddeldeLeeftijd: { type: "boolean", description: "Mean + median age per region, one row each; top/ascending rank on it." },
    compareTo: CBS_COMPARE_TO,
    // widened enum (value and pct still decode the same) and a description that names compareTo
    sortBy: {
      type: "string",
      enum: ["value", "pct", "verschil", "verschil_pct"],
      description: "With bands: rank on count or share; with compareTo: on verschil or verschil_pct (default; verschil for gemiddeldeLeeftijd).",
    },
    top: { type: "integer", minimum: 1, maximum: 10_000, description: "N highest rows (by sortBy with bands or compareTo)." },
  },
  tk_questions: {
    groupBy: { type: "string", enum: ["gerichtAan", "fractie", "lid"], description: "Stats per group, not rows" },
  },
  // OData v5 renamed these properties: only the description's example names changed, the input is the same
  tk_group_by: { properties: { type: "string", minLength: 1, description: 'Comma-separated properties, e.g. "Naam,FractieNaam"' } },
  tk_raw: { expand: { type: "string", minLength: 1, description: "$expand, e.g. ZaakActor($select=Naam)" } },
  tk_dossier: {
    // documents newest first, the newest 100 by default: `all` says so
    all: { type: "boolean", description: "All documents (max 2000) instead of the newest 100" },
    offset: { type: "integer", minimum: 0, description: "Skip this many newest documents, to reach older ones" },
  },
  tk_ranking: {
    relation: {
      type: "string",
      default: "Indiener",
      enum: ["Indiener", "Medeindiener", "Gericht aan", "Rapporteur", "Voortouwcommissie", "Volgcommissie"],
      description: "ZaakActor.Rol to count",
    },
  },
  politie_trend: {
    perMaand: { type: "boolean", default: false, description: "Mean per calendar month over whole years, index vs mean month." },
    years: { type: "integer", minimum: 1, maximum: 15, description: "perMaand: whole years back from to (default 5); not with from." },
    // the perMaand default named; an old call decodes the same
    to: { type: "string", pattern: "^\\d{4}$", description: "Last year (default latest; perMaand: latest whole year)." },
  },
  overheid_get: {
    body: { type: "string", description: "Query body; makes it a POST (JSON, else a form)." },
  },
};

/** Fails the test when `tool`'s input JSON Schema differs from its 0.2.0 snapshot (plus its additions since). */
export function expectParity(tool: ToolDef): void {
  const actual = normalizeInput(inputJsonSchema(tool.parameters));
  const base = snapshotTool(tool.name).inputSchema;
  const added = ADDED_SINCE_020[tool.name] ?? {};
  expect(actual).toEqual(normalizeInput({ ...base, properties: { ...base.properties, ...added } }));
}
