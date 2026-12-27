/**
 * Keys copied from a source. JSON.parse makes `__proto__` an own key, but `out[k] = v` with that name sets the
 * prototype instead, and reading it from an object without one gives the prototype: these two treat it as any key.
 */

/** `out[k] = v`, with `__proto__` as an own property too. */
export function setKey(out: Record<string, unknown>, k: string, v: unknown): void {
  if (k !== "__proto__") out[k] = v;
  else Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true });
}

/** The object's own value of `k`; undefined when it has no such key, so nothing inherited is read. */
export function ownKey(r: object, k: string): unknown {
  return Object.hasOwn(r, k) ? (r as Record<string, unknown>)[k] : undefined;
}
