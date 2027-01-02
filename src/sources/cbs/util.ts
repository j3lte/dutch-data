/** CBS result helpers: fixed (`vast`) dimensions and notes (`let`). Shared string, OData and number helpers live in src/lib/. */
import { num } from "../../lib/numbers.ts";
import type { Cell, Result, Row } from "./types.ts";

const VAST_CODE = /\(([^()]+)\)$/;
const VAST_TITLE = / \([^()]+\)$/;

/** The code of a dimension fixed to one code (`vast`: "Title (CODE)" → "CODE"). */
export function vastCode(r: Pick<Result, "vast">, dimId: string): string | undefined {
  return r.vast[dimId]?.match(VAST_CODE)?.[1];
}

/** The title of a fixed dimension ("Amsterdam (GM0363)" → "Amsterdam"). */
export function vastTitle(r: Pick<Result, "vast">, dimId: string): string | undefined {
  const v = r.vast[dimId];
  return v === undefined ? undefined : v.replace(VAST_TITLE, "");
}

/** Append a note to the result's `let` ("first; second"). */
export function addNote(r: { let?: string }, note: string): void {
  r.let = r.let ? `${r.let}; ${note}` : note;
}

/** A row's code on `dim`: its column, else the code fixed in `vast`. */
export function codeOf(r: Row, dim: string | undefined, vast: Record<string, string>): string | undefined {
  if (!dim) return undefined;
  const v = r[dim];
  return typeof v === "string" ? v : vastCode({ vast }, dim);
}

/** The row without the `skip` keys, and a JSON key over the remaining values after `lead` (a handful of dimension columns). */
export function withoutKeys(r: Row, skip: ReadonlySet<string>, lead: readonly Cell[] = []): { rest: Row; key: string } {
  const rest: Row = {};
  const parts: Cell[] = [...lead];
  for (const k in r) {
    if (skip.has(k)) continue;
    rest[k] = r[k] as Cell;
    parts.push(r[k] as Cell);
  }
  return { rest, key: JSON.stringify(parts) };
}

/**
 * Sort on `key` (highest first unless ascending), rows without a number last in both directions; cut to `top`.
 * With `valued` the rows without a number are dropped (`missing` still counts them).
 */
export function rankOn(rows: readonly Row[], key: string, o: { top?: number | undefined; ascending?: boolean | undefined; valued?: boolean | undefined }): { rows: Row[]; missing: number } {
  const sign = o.ascending ? 1 : -1;
  const keyed = rows.map((r) => ({ r, v: num(r[key]) }));
  let missing = 0;
  for (const x of keyed) if (x.v === null) missing++;
  keyed.sort((a, b) => {
    if (a.v === null || b.v === null) return a.v === null ? (b.v === null ? 0 : 1) : -1;
    return sign * (a.v - b.v);
  });
  const sorted = (o.valued ? keyed.filter((x) => x.v !== null) : keyed).map((x) => x.r);
  return { rows: o.top ? sorted.slice(0, o.top) : sorted, missing };
}

/**
 * The columns summing gemeenten into regions adds: aantalGemeenten, and the region's code and name when one gemeente
 * was asked (they were not counted as a varying dimension then).
 */
export function memberColumns(counts: Readonly<Record<string, number>>, geo: string): number {
  return (counts[geo] ?? 1) === 1 ? 3 : 1;
}
