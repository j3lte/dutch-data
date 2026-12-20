/**
 * "Did you mean" hints for a wrong enum value, from the tool's input JSON Schema and the raw input. Pure: the
 * transports call it only after a decode failure, so the happy path pays nothing. The walk visits each input value
 * once, so it is O(size of the input); `nearest` costs O(enum size) per wrong string.
 */
import { nearest } from "../lib/closest.ts";

type Json = Record<string, unknown>;

interface Miss {
  readonly path: string;
  readonly value: string;
  readonly allowed: readonly string[];
}

function isObject(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The schema and its `anyOf`/`oneOf` branches: Effect emits them for a union, not for an optional literal. */
function branches(schema: Json): Json[] {
  const subs = [schema.anyOf, schema.oneOf].flatMap((b) => (Array.isArray(b) ? b.filter(isObject) : []));
  return [schema, ...subs];
}

function stringValues(schema: Json): readonly string[] | undefined {
  if (Array.isArray(schema.enum)) return schema.enum.filter((v): v is string => typeof v === "string");
  if (typeof schema.const === "string") return [schema.const];
  return undefined;
}

/**
 * The strings the field accepts, or undefined when it is not an enum. A union with a plain string branch accepts
 * any string, so it has no enum either: a hint there would blame a valid value.
 */
function allowedStrings(schema: Json): readonly string[] | undefined {
  const allowed: string[] = [];
  for (const branch of branches(schema)) {
    const values = stringValues(branch);
    if (values) allowed.push(...values);
    else if (branch.type === "string") return undefined;
  }
  return allowed.length > 0 ? allowed : undefined;
}

function joinPath(path: string, key: string | number): string {
  return path === "" ? String(key) : `${path}.${key}`;
}

/** The first branch that describes an array (`items`) or an object (`properties`). */
function branchWith(schema: Json, key: "items" | "properties"): Json | undefined {
  return branches(schema).find((b) => isObject(b[key]));
}

function walkArray(schema: Json, value: readonly unknown[], path: string, out: Miss[]): void {
  const items = branchWith(schema, "items")?.items;
  if (!isObject(items)) return;
  value.forEach((item, i) => walk(items, item, joinPath(path, i), out));
}

function walkObject(schema: Json, value: Json, path: string, out: Miss[]): void {
  const properties = branchWith(schema, "properties")?.properties;
  if (!isObject(properties)) return;
  for (const [key, field] of Object.entries(value)) {
    const sub = properties[key];
    if (isObject(sub)) walk(sub, field, joinPath(path, key), out);
  }
}

function walk(schema: Json, value: unknown, path: string, out: Miss[]): void {
  if (typeof value === "string") {
    const allowed = allowedStrings(schema);
    if (allowed && !allowed.includes(value)) out.push({ path, value, allowed });
  } else if (Array.isArray(value)) walkArray(schema, value, path, out);
  else if (isObject(value)) walkObject(schema, value, path, out);
}

function suggestion(names: readonly string[]): string {
  return names.map((n) => JSON.stringify(n)).join(" or ");
}

/**
 * One `Did you mean "x"?` line when exactly one field is wrong, else one `<path>: did you mean "x"?` line per wrong
 * field that has a near value. Nothing for a valid value, a field that is not an enum, or a value nothing is near.
 */
export function enumHints(jsonSchema: unknown, input: unknown): string[] {
  if (!isObject(jsonSchema)) return [];
  const misses: Miss[] = [];
  walk(jsonSchema, input, "", misses);
  const lines: string[] = [];
  for (const miss of misses) {
    const near = nearest(miss.value, miss.allowed);
    if (near.length === 0) continue;
    lines.push(misses.length === 1 ? `Did you mean ${suggestion(near)}?` : `${miss.path}: did you mean ${suggestion(near)}?`);
  }
  return lines;
}
