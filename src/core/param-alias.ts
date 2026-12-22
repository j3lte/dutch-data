/**
 * Forgiving input for a client that guesses parameter names (no skills loaded): a small alias table and two safe type
 * repairs, applied to the raw input before decoding, and hints for the input the decoder still refuses.
 * Source-agnostic: it knows parameter names and schemas only, never a tool or a source.
 *
 * Cost: every pass walks the input's top-level keys once, and each key meets a handful of aliases and the tool's
 * properties (a small constant), so the work is O(keys × properties), nothing quadratic in the input's size.
 */
import { isDeepStrictEqual } from "node:util";
import { nearest } from "../lib/closest.ts";
import { DEFAULT_MAX_ARG_LENGTH } from "./arg-length.ts";

type Json = Record<string, unknown>;

/** Canonical parameter name → the names a client tends to use for it. */
export const PARAM_ALIASES: Readonly<Record<string, readonly string[]>> = {
  table: ["id", "tableId", "table_id"],
  wet: ["bwb_id", "bwbId", "bwb"],
  zoekterm: ["query"],
  wegnummer: ["road", "weg"],
  question: ["query"],
  id: ["name", "naam"],
  regions: ["region", "municipality"],
  region: ["regions"],
  period: ["year"],
  jaar: ["year"],
  regio: ["region", "type", "level", "niveau"],
  projectie: ["projection", "crs"],
  formaat: ["format"],
  provincie: ["province"],
  category: ["crime", "crimeType", "query"],
  locatie: ["location"],
  location: ["locatie"],
  van: ["from"],
  tot: ["to"],
  limit: ["$limit"],
  select: ["$select"],
  where: ["$where"],
  group: ["$group"],
  order: ["$order"],
  document: ["id", "documentId"],
  reference: ["document", "id"],
};

/** Alias → the canonical names that list it, built once. */
const CANONICALS_OF: ReadonlyMap<string, readonly string[]> = (() => {
  const index = new Map<string, string[]>();
  for (const [canonical, aliases] of Object.entries(PARAM_ALIASES)) {
    for (const alias of aliases) {
      const list = index.get(alias);
      if (list) list.push(canonical);
      else index.set(alias, [canonical]);
    }
  }
  return index;
})();

/** An own key: a plain `in` would also match inherited names ("constructor"). */
function has(o: Json, key: string): boolean {
  return Object.hasOwn(o, key);
}

/** Every alias name in the table, once. */
export const ALIAS_NAMES: readonly string[] = [...CANONICALS_OF.keys()];

function isObject(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The schema and its `anyOf`/`oneOf` branches (as in enum-hint.ts). */
function branches(schema: Json): Json[] {
  const subs = [schema.anyOf, schema.oneOf].flatMap((b) => (Array.isArray(b) ? b.filter(isObject) : []));
  return [schema, ...subs];
}

function typesOfBranch(branch: Json): string[] {
  if (typeof branch.type === "string") return [branch.type];
  if (Array.isArray(branch.type)) return branch.type.filter((t): t is string => typeof t === "string");
  if (typeof branch.const === "string") return ["string"];
  if (Array.isArray(branch.enum) && branch.enum.every((v) => typeof v === "string")) return ["string"];
  return [];
}

/** Every JSON type the schema accepts, looking through unions. */
function typesOf(schema: Json): Set<string> {
  return new Set(branches(schema).flatMap(typesOfBranch));
}

function jsonType(value: unknown): string {
  if (Array.isArray(value)) return "array";
  if (value === null) return "null";
  if (typeof value === "number") return "number";
  return typeof value;
}

function acceptsType(types: ReadonlySet<string>, type: string): boolean {
  return types.has(type) || (type === "number" && types.has("integer"));
}

/** The item schema of the first branch that is an array with a described `items`. */
function itemsOf(schema: Json): Json | undefined {
  for (const branch of branches(schema)) if (isObject(branch.items)) return branch.items;
  return undefined;
}

/** The scalar type ("string" or "number") a single value may take for a list property, else undefined. */
function listScalar(schema: Json): "string" | "number" | undefined {
  if (!typesOf(schema).has("array")) return undefined;
  const items = itemsOf(schema);
  if (!items) return undefined;
  const types = typesOf(items);
  if (types.has("string")) return "string";
  return acceptsType(types, "number") ? "number" : undefined;
}

/**
 * `value` as the string a string-only property wants: a whole number as its digits (never a fraction, a boolean, or a
 * number too large to be exact; nothing is padded or rounded), a list of strings joined for a comma list, its empty
 * items dropped (not joined when an item holds a comma itself, which would split it). Anything else comes back as it
 * is.
 */
function asString(schema: Json, value: unknown, commaList: boolean): unknown {
  const types = typesOf(schema);
  if (types.size !== 1 || !types.has("string")) return value;
  if (Number.isSafeInteger(value)) return String(value);
  if (!Array.isArray(value) || value.length === 0 || !commaList) return value;
  if (!value.every((item): item is string => typeof item === "string" && !item.includes(","))) return value;
  const joined = value.filter((item) => item.trim() !== "").join(",");
  // the length check of the call ran on the items: don't let joining them pass it
  return joined !== "" && joined.length <= DEFAULT_MAX_ARG_LENGTH ? joined : value;
}

/** Why {@link asString} left a list for a comma list as it was: the decoder only says it wants a string. */
function listHint(name: string, value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((item): item is string => typeof item === "string")) return [];
  const comma = value.find((item) => item.includes(","));
  if (comma !== undefined) return [`\`${name}\` takes one string, comma list: the item \`${comma}\` holds a comma itself, which would split it. Use its code.`];
  if (value.join(",").length <= DEFAULT_MAX_ARG_LENGTH) return [];
  return [`\`${name}\` takes one string, comma list, of at most ${DEFAULT_MAX_ARG_LENGTH} characters: send fewer items.`];
}

/** True when `value` is a legal value of the property, or a single scalar of a list property's item type. */
function fits(schema: Json, value: unknown): boolean {
  const type = jsonType(value);
  if (acceptsType(typesOf(schema), type)) return true;
  return listScalar(schema) === type;
}

function propertiesOf(jsonSchema: unknown): Json | undefined {
  if (!isObject(jsonSchema) || !isObject(jsonSchema.properties)) return undefined;
  return Object.keys(jsonSchema.properties).length > 0 ? jsonSchema.properties : undefined;
}

/** The canonical names for `key` that the schema has as properties. */
function targetsOf(key: string, properties: Json): readonly string[] {
  return (CANONICALS_OF.get(key) ?? []).filter((c) => has(properties, c));
}

/** The one parameter among `names` that lists `key` as an alias, or undefined (none, or ambiguous). */
export function aliasTarget(key: string, names: readonly string[]): string | undefined {
  const targets = (CANONICALS_OF.get(key) ?? []).filter((c) => names.includes(c));
  return targets.length === 1 ? targets[0] : undefined;
}

/** Rename or drop one unknown key when exactly one canonical parameter fits it; else leave it for the decoder. */
function applyAlias(out: Json, key: string, properties: Json, commaLists: ReadonlySet<string>): void {
  const targets = targetsOf(key, properties);
  const canonical = targets[0];
  const schema = canonical === undefined ? undefined : properties[canonical];
  if (targets.length !== 1 || canonical === undefined || !isObject(schema)) return;
  const isList = commaLists.has(canonical);
  const value = asString(schema, out[key], isList);
  if (!fits(schema, value)) return;
  if (!has(out, canonical)) {
    out[canonical] = value;
    delete out[key];
  } else if (isDeepStrictEqual(asString(schema, out[canonical], isList), value)) delete out[key];
}

/** Each given parameter in the shape its schema wants: a string repaired ({@link asString}), a single item wrapped. */
function reshape(out: Json, properties: Json, commaLists: ReadonlySet<string>): void {
  for (const [name, schema] of Object.entries(properties)) {
    if (!isObject(schema) || out[name] === undefined) continue;
    const value = asString(schema, out[name], commaLists.has(name));
    out[name] = value;
    const scalar = listScalar(schema);
    if (scalar !== undefined && typeof value === scalar) out[name] = [value];
  }
}

/**
 * A copy of `input` with known aliases renamed to the tool's parameter, a whole number or a list made the string a
 * string parameter wants ({@link asString}), and a single string or number wrapped for a list parameter. A key stays as
 * it is when it is ambiguous, its value does not fit, or the canonical parameter is also present with another value:
 * strict decoding then refuses it and {@link paramHints} says why. Never mutates.
 */
export function normalizeArgs(jsonSchema: unknown, input: unknown, commaLists: ReadonlySet<string> = new Set()): unknown {
  const properties = propertiesOf(jsonSchema);
  if (!properties || !isObject(input)) return input;
  const out: Json = { ...input };
  for (const key of Object.keys(input)) if (!has(properties, key)) applyAlias(out, key, properties, commaLists);
  reshape(out, properties, commaLists);
  return out;
}

function quoted(names: readonly string[]): string {
  return names.map((n) => `\`${n}\``).join(" or ");
}

/** The one required parameter the input lacks, when the value of the unknown key could be its value. */
function missingRequired(jsonSchema: unknown, input: Json, properties: Json, key: string): string | undefined {
  const required = isObject(jsonSchema) && Array.isArray(jsonSchema.required) ? jsonSchema.required : [];
  const missing = required.filter((r): r is string => typeof r === "string" && !has(input, r) && has(properties, r));
  const only = missing.length === 1 ? missing[0] : undefined;
  const schema = only === undefined ? undefined : properties[only];
  return only !== undefined && isObject(schema) && fits(schema, input[key]) ? only : undefined;
}

function hintFor(key: string, input: Json, properties: Json, jsonSchema: unknown): string {
  const targets = targetsOf(key, properties);
  const present = targets.find((c) => has(input, c));
  if (present !== undefined) return `\`${key}\` is another name for \`${present}\`: send only \`${present}\`.`;
  const names = Object.keys(properties);
  const guess = missingRequired(jsonSchema, input, properties, key);
  const near = targets.length > 0 ? targets : nearest(key, names);
  if (near.length === 0 && guess !== undefined) return `\`${key}\` is not a parameter of this tool. Did you mean \`${guess}\`?`;
  if (near.length > 0) return `\`${key}\` is not a parameter of this tool. Did you mean ${quoted(near)}?`;
  return `\`${key}\` is not a parameter of this tool. Parameters: ${names.join(", ")}.`;
}

/**
 * One short line per top-level input key that is no parameter of the tool, and per comma list that could not be
 * joined. Nothing for a tool without properties.
 */
export function paramHints(jsonSchema: unknown, input: unknown, commaLists: ReadonlySet<string> = new Set()): string[] {
  const properties = propertiesOf(jsonSchema);
  if (!properties || !isObject(input)) return [];
  const unknown = Object.keys(input)
    .filter((key) => !has(properties, key))
    .map((key) => hintFor(key, input, properties, jsonSchema));
  return [...[...commaLists].flatMap((name) => listHint(name, input[name])), ...unknown];
}
