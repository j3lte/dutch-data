import { createHash } from "node:crypto";

/** Short stable cache key for a URL or other long string: `<kind>:<sha256 prefix>`. */
export function cacheKey(kind: string, url: string): string {
  return `${kind}:${createHash("sha256").update(url).digest("base64url").slice(0, 32)}`;
}

/** JSON with object keys sorted at every level, so equal values in another key order give the same string (cache keys). */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (v === null || typeof v !== "object" || Array.isArray(v)) return v;
    return Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  });
}
