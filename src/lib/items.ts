/** Reading downloaded JSON, where a list can be missing or hold something else than the specification says. */

/** The objects of an array; anything else gives none. */
export function items<T extends object>(v: unknown): T[] {
  return Array.isArray(v) ? v.filter((x): x is T => typeof x === "object" && x !== null) : [];
}
