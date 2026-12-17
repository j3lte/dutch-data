/** JSON bodies from upstream services. */
import { UpstreamError } from "../errors.ts";

/** JSON.parse, or an UpstreamError of `source` naming the host when the body is not JSON (an HTML error page). */
export function parseJson<T>(text: string, url: string, source: string, status: number): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new UpstreamError(source, status, `invalid JSON from ${new URL(url).host}`, url);
  }
}
