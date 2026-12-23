/** Row-field readers for RDW rows: every value arrives as a string, null fields are left out. */
import { num } from "../../lib/numbers.ts";
import { likeEscape, sqlString } from "../../lib/sql.ts";
import { rdwDate } from "./dates.ts";

export type Kind = "s" | "n" | "d";

/** One output field: its key, the RDW column and how the value is read. */
export interface Field {
  key: string;
  col: string;
  kind: Kind;
}

/** RDW's placeholders for "nothing registered". */
const EMPTY = new Set(["", "Niet geregistreerd", "Niet van toepassing", "N.v.t."]);

/** A non-empty string, else null. */
export function textOrNull(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return EMPTY.has(t) ? null : t;
}

/** A numeric string (or number) as a number; blank, junk and missing are null (unknown is never 0). */
export function toNum(v: unknown): number | null {
  if (typeof v === "string") return v.trim() === "" ? null : num(Number(v));
  return num(v);
}

const READERS: ReadonlyMap<Kind, (v: unknown) => unknown> = new Map<Kind, (v: unknown) => unknown>([
  ["s", textOrNull],
  ["n", toNum],
  ["d", rdwDate],
]);

/** The output object of `fields` read from `row`, every key present (null when missing). */
export function shape(row: Record<string, unknown>, fields: readonly Field[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) out[f.key] = (READERS.get(f.kind) as (v: unknown) => unknown)(row[f.col]);
  return out;
}

/** The RDW columns of `fields`, as a `$select` list (plus `extra` columns the caller needs for joining). */
export function selectOf(fields: readonly Field[], ...extra: string[]): string {
  return [...extra, ...fields.map((f) => f.col)].join(",");
}

/** `<column> in ('A','B')`, every value through `sqlString`. */
export function inList(column: string, values: readonly string[]): string {
  return `${column} in (${values.map(sqlString).join(",")})`;
}

/**
 * `<column>` starts with `prefix`. Socrata's `starts_with` reads `%` and `_` in the prefix as LIKE wildcards (live
 * 2026-12-23: `starts_with(areaid,'34_')` also matched `344_P2`); a backslash makes them text.
 */
export function startsWith(column: string, prefix: string): string {
  return `starts_with(${column}, ${sqlString(likeEscape(prefix))})`;
}

/** A row's kenteken. */
export function kentekenOf(row: Record<string, unknown>): string {
  return typeof row.kenteken === "string" ? row.kenteken : "";
}
