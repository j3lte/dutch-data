/**
 * Output shaping for tool results: one key set per row (TOON prints a uniform array as one table) and byte caps, so a
 * large `limit` or a raw upstream document stays a readable size for a model. Callers word the note about what was
 * cut: each tool keeps its own text and keys.
 */

import { depthError, tooDeep } from "./depth.ts";
import { ownKey, setKey } from "./keys.ts";

/** Rough cap for one tool result (JSON characters; close enough to bytes for a cap). */
export const MAX_OUTPUT_BYTES = 250_000;

/** Below this, a member is not worth shrinking: it is kept whole or dropped. */
const MIN_SHRINK = 64;

/**
 * Size up to which `uniformRows` always fills a table, in characters of JSON without the values: every row repeats
 * every field name. 1000 rows (the largest `limit`) of RDW vehicles, about 90 columns, take 2.8 million (2026-12-27).
 */
const MAX_FILLED = 4_000_000;
/**
 * A larger table is filled while its rows already hold one in this many of those characters. Real ones hold far more:
 * RDW vehicles more than half, CBS buurten (238 columns) all (2026-12-27).
 */
const MAX_SPARSE = 4;

/** JSON length of a value in characters (`undefined` counts as `null`). */
export function jsonSize(v: unknown): number {
  return JSON.stringify(v)?.length ?? 4;
}

/** Characters of an empty cell in a row's JSON: the name as JSON writes it, then `:null,`. */
function emptyCell(name: string): number {
  return jsonSize(name) + 6;
}

/**
 * Same key set for every row (first-seen order; missing and undefined values become null) so TOON prints one table.
 * Rows that are already uniform come back as the same array, and so do rows that would make a very large table of
 * mostly nulls. Otherwise new row objects (the input is not mutated).
 * The table written is at most `MAX_FILLED` characters, or `MAX_SPARSE` times what the rows hold (values aside).
 */
export function uniformRows(rows: readonly object[]): Record<string, unknown>[] {
  let held = 0;
  for (const r of rows) for (const k of Object.keys(r)) held += emptyCell(k);
  const found = columnsOf(rows, Math.max(MAX_FILLED, MAX_SPARSE * held) / rows.length);
  if (!found || found.uniform) return rows as Record<string, unknown>[];
  const cols = [...found.keys];
  return rows.map((r) => {
    const o: Record<string, unknown> = {};
    for (const k of cols) setKey(o, k, ownKey(r, k) ?? null);
    return o;
  });
}

/**
 * The fields of the rows in first-seen order, and whether every row holds them all; undefined when one row with every
 * field takes more than `max` characters.
 */
function columnsOf(rows: readonly object[], max: number): { keys: Set<string>; uniform: boolean } | undefined {
  const keys = new Set<string>();
  let uniform = true;
  let first: number | undefined;
  let size = 0;
  for (const r of rows) {
    let n = 0;
    for (const k in r) {
      if (!Object.hasOwn(r, k)) continue;
      n++;
      if (!keys.has(k)) {
        keys.add(k);
        size += emptyCell(k);
      }
      if ((r as Record<string, unknown>)[k] === undefined) uniform = false;
    }
    if (size > max) return undefined;
    first ??= n;
    if (n !== first) uniform = false;
  }
  return { keys, uniform: uniform && keys.size === first };
}

/** How many leading rows fit in `maxBytes` of JSON (at least 1 when there are rows); one stringify per row. */
export function fittingRows(rows: readonly unknown[], maxBytes: number): number {
  let total = 2;
  for (let i = 0; i < rows.length; i++) {
    total += jsonSize(rows[i]) + 1;
    if (total > maxBytes) return Math.max(1, i);
  }
  return rows.length;
}

/** The leading rows whose JSON stays under `maxBytes` (at least 1), and whether any were left out. */
export function boundRows<T>(rows: readonly T[], maxBytes: number): { rows: T[]; truncated: boolean } {
  const n = fittingRows(rows, maxBytes);
  return n < rows.length ? { rows: rows.slice(0, n), truncated: true } : { rows: rows as T[], truncated: false };
}

/** A string cut to `maxChars`, and whether it was cut. */
export function boundText(s: string, maxChars: number): { text: string; truncated: boolean } {
  return s.length > maxChars ? { text: s.slice(0, maxChars), truncated: true } : { text: s, truncated: false };
}

export interface Cut {
  /** Where in the value: result, result.results, result.search_facets.tags.items, … */
  pad: string;
  getoond: number;
  /** Items (array), keys (object) or characters (string) before the cut. */
  totaal: number;
}

function boundString(v: string, maxBytes: number, cuts: Cut[], pad: string): string {
  const keep = Math.max(0, maxBytes - 8);
  cuts.push({ pad, getoond: keep, totaal: v.length });
  return `${v.slice(0, keep)}…`;
}

function boundArray(v: readonly unknown[], maxBytes: number, cuts: Cut[], pad: string): unknown[] {
  const out: unknown[] = [];
  let used = 2;
  for (let i = 0; i < v.length; i++) {
    const size = jsonSize(v[i]) + 1;
    if (used + size > maxBytes) {
      // one element alone too big (a package with many resources): keep a shrunk first element
      if (out.length === 0 && maxBytes - used > MIN_SHRINK) out.push(shrink(v[i], maxBytes - used, cuts, `${pad}[0]`));
      break;
    }
    used += size;
    out.push(v[i]);
  }
  if (out.length < v.length) cuts.push({ pad, getoond: out.length, totaal: v.length });
  return out;
}

function shrinkable(child: unknown): boolean {
  return child !== null && (typeof child === "object" || typeof child === "string");
}

function boundObject(o: Record<string, unknown>, maxBytes: number, cuts: Cut[], pad: string): Record<string, unknown> {
  const keys = Object.keys(o);
  const sizes = keys.map((k) => jsonSize(o[k]) + k.length + 4);
  const order = keys.map((_, i) => i).sort((a, b) => (sizes[a] as number) - (sizes[b] as number));
  const kept = new Map<string, unknown>();
  let room = maxBytes - 2;
  for (let j = 0; j < order.length; j++) {
    const i = order[j] as number;
    const k = keys[i] as string;
    const size = sizes[i] as number;
    // smallest first: each member may take an equal share of what is left; a bigger one is shrunk to that share
    const share = room / (order.length - j);
    const child = o[k];
    if (size <= share) {
      kept.set(k, child);
      room -= size;
    } else if (shrinkable(child) && share - k.length - 4 > MIN_SHRINK) {
      const b = shrink(child, Math.floor(share - k.length - 4), cuts, `${pad}.${k}`);
      kept.set(k, b);
      room -= jsonSize(b) + k.length + 4;
    } else if (size <= room) {
      // a map of many small values (facet counts): keep while they fit
      kept.set(k, child);
      room -= size;
    }
  }
  if (kept.size < keys.length) cuts.push({ pad, getoond: kept.size, totaal: keys.length });
  const out: Record<string, unknown> = {};
  for (const k of keys) if (kept.has(k)) setKey(out, k, kept.get(k));
  return out;
}

/**
 * Fit any JSON value into about `maxBytes` of JSON: arrays and objects are cut from the end, long strings shortened,
 * and every cut is pushed to `cuts` (`pad` names the value's root). Small members of an object stay whole; the large
 * ones share what is left. Each level stringifies its children once: O(size × depth). Throws `depthError` for a value
 * nested past `MAX_DEPTH`.
 */
export function boundJson(v: unknown, maxBytes: number, cuts: Cut[], pad = "result"): unknown {
  // checked on the whole value, before anything is cut
  if (tooDeep(v)) throw depthError();
  return shrink(v, maxBytes, cuts, pad);
}

function shrink(v: unknown, maxBytes: number, cuts: Cut[], pad: string): unknown {
  if (jsonSize(v) <= maxBytes) return v;
  if (typeof v === "string") return boundString(v, maxBytes, cuts, pad);
  if (Array.isArray(v)) return boundArray(v, maxBytes, cuts, pad);
  if (v === null || typeof v !== "object") return v;
  return boundObject(v as Record<string, unknown>, maxBytes, cuts, pad);
}

/** Cut text at `max` chars from `offset`; report what was cut. */
export function textWindow(text: string, max: number, offset = 0): { tekens: number; vanaf?: number; afgekapt: boolean; volgende?: number; tekst: string } {
  const end = offset + max;
  const cut = end < text.length;
  return {
    tekens: text.length,
    ...(offset ? { vanaf: offset } : {}),
    afgekapt: cut,
    ...(cut ? { volgende: end } : {}),
    tekst: text.slice(offset, end),
  };
}
