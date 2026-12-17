/**
 * Tool input parity with 0.2.0: a converted tool's JSON Schema (as the Toolkit emits it) must describe the same input
 * as the zod schema did (`test/fixtures/tools-list-v020.json`). Compared per property: type, enum, bounds, lengths,
 * pattern, default, description, items, anyOf; and the `required` list. `$schema` and `additionalProperties` differ
 * by construction and are ignored, as are the safe-integer bounds both libraries add to unbounded integers.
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

/** The compared keywords of one property schema, recursively for `items` and `anyOf`. */
export function normalizeProperty(schema: unknown): Record<string, unknown> {
  if (!isRecord(schema)) return {};
  const out: Record<string, unknown> = {};
  for (const k of KEYS) {
    const v = schema[k];
    if (v === undefined || (k === "maximum" && v === SAFE_MAX) || (k === "minimum" && v === -SAFE_MAX)) continue;
    out[k] = v;
  }
  if (schema.items !== undefined) out.items = normalizeProperty(schema.items);
  if (Array.isArray(schema.anyOf)) out.anyOf = schema.anyOf.map(normalizeProperty);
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

/** Fails the test when `tool`'s input JSON Schema differs from its 0.2.0 snapshot. */
export function expectParity(tool: ToolDef): void {
  const actual = normalizeInput(inputJsonSchema(tool.parameters));
  expect(actual).toEqual(normalizeInput(snapshotTool(tool.name).inputSchema));
}
