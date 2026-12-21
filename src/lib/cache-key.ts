import { createHash } from "node:crypto";

/** Short stable cache key for a URL or other long string: `<kind>:<sha256 prefix>`. */
export function cacheKey(kind: string, url: string): string {
  return `${kind}:${createHash("sha256").update(url).digest("base64url").slice(0, 32)}`;
}
