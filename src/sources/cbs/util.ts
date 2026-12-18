/** CBS result helpers: fixed (`vast`) dimensions and notes (`let`). Shared string, OData and number helpers live in src/lib/. */
import { num } from "../../lib/numbers.ts";
import type { Result, Row } from "./types.ts";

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

/** Sort on `key` (highest first unless ascending), rows without a number last in both directions; cut to `top`. */
export function rankOn(rows: readonly Row[], key: string, o: { top?: number | undefined; ascending?: boolean | undefined }): { rows: Row[]; missing: number } {
  const sign = o.ascending ? 1 : -1;
  const keyed = rows.map((r) => ({ r, v: num(r[key]) }));
  let missing = 0;
  for (const x of keyed) if (x.v === null) missing++;
  keyed.sort((a, b) => {
    if (a.v === null || b.v === null) return a.v === null ? (b.v === null ? 0 : 1) : -1;
    return sign * (a.v - b.v);
  });
  const sorted = keyed.map((x) => x.r);
  return { rows: o.top ? sorted.slice(0, o.top) : sorted, missing };
}
