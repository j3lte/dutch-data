/**
 * One length cap on every string in a tool call's arguments: values at any depth (arrays, nested objects, records) and
 * object keys. The runner checks it before decoding or handling, for MCP (stdio, HTTP) and the CLI alike, so a tool
 * added later is covered without doing anything. A tool that legitimately takes long input raises the cap per argument
 * (`ToolDef.argLimits`); the raised cap applies to every string under that argument.
 *
 * Runtime check, not `maxLength` in the schemas: it also covers record keys and tools without parameters (whose input
 * is any object), it answers with the normal invalid-input `isError` result instead of a protocol error, and it adds no
 * bytes to every tools/list.
 *
 * On MCP, McpServer decodes the arguments before the runner sees them: a value that also breaks a field's own schema
 * check (a `pattern`) gets that protocol error (-32602) first. The HTTP body limit (4 MiB) bounds what reaches it.
 *
 * Length is counted in code points, like JSON Schema's `maxLength`: an emoji is one character, not two.
 */
import { ToolInputError } from "./errors.ts";

/**
 * Every upstream answered a 2 000-character query string (probed 2026-12: TK, CBS, dataderden, Rechtspraak, CKAN, RDW),
 * and no curated argument needs more: names, codes, dates, comma lists and search words.
 */
export const DEFAULT_MAX_ARG_LENGTH = 2000;

export type ArgLimits = { readonly [arg: string]: number | undefined };

export interface Overlong {
  /** The argument, then `.`-joined indexes and keys down to the string (`params.$filter`, `ecli.3`), as decode errors name them. */
  path: string;
  /** Its length in code points. */
  length: number;
  max: number;
  /** The overlong string is an object key under `path`, not a value. */
  key: boolean;
}

/** A path as a linked list: O(1) per visited node, joined only for the one string that is too long. */
interface PathNode {
  segment: string;
  parent: PathNode | undefined;
}

interface Pending {
  value: unknown;
  max: number;
  path: PathNode | undefined;
}

export function codePoints(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    // a low surrogate after a high one is the second half of one code point
    if (c >= 0xdc00 && c <= 0xdfff && i > 0) {
      const prev = s.charCodeAt(i - 1);
      if (prev >= 0xd800 && prev <= 0xdbff) continue;
    }
    n++;
  }
  return n;
}

/** The length when `s` is over `max`, else undefined. A string no longer than `max` UTF-16 units can't be over it. */
function over(s: string, max: number): number | undefined {
  if (s.length <= max) return undefined;
  const n = codePoints(s);
  return n > max ? n : undefined;
}

/** Longest path segment shown: a key just under the cap must not make every message on its way 2 000 characters longer. */
const SEGMENT_MAX = 40;

function segmentText(s: string): string {
  return s.length > SEGMENT_MAX ? `${s.slice(0, SEGMENT_MAX)}…` : s;
}

function pathText(path: PathNode | undefined): string {
  const parts: string[] = [];
  for (let p = path; p; p = p.parent) parts.push(segmentText(p.segment));
  return parts.length ? parts.reverse().join(".") : "input";
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

/** An argument's raised cap; own keys only (an argument named `constructor` must not read Object.prototype). */
function limitFor(limits: ArgLimits, arg: string): number {
  return (Object.hasOwn(limits, arg) ? limits[arg] : undefined) ?? DEFAULT_MAX_ARG_LENGTH;
}

/** Push the children in reverse, so the stack visits them in order. */
function pushChildren(node: Pending, value: object, stack: Pending[], limits: ArgLimits | undefined): void {
  const entries = Array.isArray(value) ? value.map((v, i): [string, unknown] => [String(i), v]) : Object.entries(value);
  for (let i = entries.length - 1; i >= 0; i--) {
    const [k, v] = entries[i] as [string, unknown];
    // a top-level argument picks its own cap; below it the argument's cap holds
    const max = limits ? limitFor(limits, k) : node.max;
    stack.push({ value: v, max, path: { segment: k, parent: node.path } });
  }
}

/** An object's overlong key (the first, in order), under the object's own cap. */
function overlongKey(node: Pending, value: object): Overlong | undefined {
  if (Array.isArray(value)) return undefined;
  for (const k of Object.keys(value)) {
    const n = over(k, node.max);
    if (n !== undefined) return { path: pathText(node.path), length: n, max: node.max, key: true };
  }
  return undefined;
}

/**
 * The first string in `input` (depth first, in order) longer than its cap, or undefined. Iterative: a deeply nested
 * input can't overflow the stack.
 */
export function findOverlong(input: unknown, limits: ArgLimits = {}): Overlong | undefined {
  const stack: Pending[] = [{ value: input, max: DEFAULT_MAX_ARG_LENGTH, path: undefined }];
  let top = true;
  while (stack.length) {
    const node = stack.pop() as Pending;
    const { value } = node;
    if (typeof value === "string") {
      const n = over(value, node.max);
      if (n !== undefined) return { path: pathText(node.path), length: n, max: node.max, key: false };
    } else if (isObject(value)) {
      const key = overlongKey(node, value);
      if (key) return key;
      pushChildren(node, value, stack, top ? limits : undefined);
    }
    top = false;
  }
  return undefined;
}

/** The invalid-input error for the first overlong string, in the runner's `  <field>: <reason>` form (the CLI maps it to the flag). */
export function argLengthError(input: unknown, limits: ArgLimits = {}): ToolInputError | undefined {
  const o = findOverlong(input, limits);
  if (!o) return undefined;
  const what = o.key ? "a key is too long" : "too long";
  return new ToolInputError({
    message: `invalid input:\n  ${o.path}: ${what}: ${o.length} characters, at most ${o.max}`,
    hint: "Shorten it: narrow the query, or split it over several calls.",
  });
}
