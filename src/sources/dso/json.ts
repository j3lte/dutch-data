/**
 * Reading downloaded JSON: every field can be missing or be something else than the specification says, so arrays are
 * read through `items` and strings through `str`.
 */

/** The objects of an array; anything else gives none. */
export function items<T extends object>(v: unknown): T[] {
  return Array.isArray(v) ? v.filter((x): x is T => typeof x === "object" && x !== null) : [];
}

/** The strings of an array. */
export function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

export function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}
