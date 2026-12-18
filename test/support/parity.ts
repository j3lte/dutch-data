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

/**
 * Optional arguments added after 0.2.0, per tool, as their JSON Schema. Additive only: an old call still decodes the
 * same. Everything else must still match the snapshot, and an added argument must look exactly like this.
 */
const ADDED_SINCE_020: Record<string, Record<string, Record<string, unknown>>> = {
  overheid_query: {
    gebied: {
      type: "string",
      description: "Area name ('Utrecht', 'provincie Gelderland', 'Lombok Utrecht'): rows inside it only. OGC API, ArcGIS, WFS.",
    },
  },
  cbs_population: {
    gemiddeldeLeeftijd: { type: "boolean", description: "Mean + median age per region from single years, one row each; top ranks on it." },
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
