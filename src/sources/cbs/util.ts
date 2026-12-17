/** CBS result helpers: fixed (`vast`) dimensions and notes (`let`). Shared string, OData and number helpers live in src/lib/. */
import type { Result } from "./types.ts";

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
