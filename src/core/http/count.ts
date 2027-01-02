/** The count in a server's answer, for every source that asks a server how many rows it has. */
import { Effect } from "effect";
import { UpstreamError } from "../errors.ts";

/**
 * `found` as the count the server sent, or a refusal (not retried, stored or counted for the cutoff) where the answer
 * with status 200 does not hold one: a 0 in its place would be a number that we made up. Use it only for a server that
 * sends its 0. Asked 2027-01-02 with a filter that nothing matches: the Tweede Kamer sends `"@odata.count":0`; ArcGIS
 * (Online, and the server of Rijkswaterstaat) sends `{"count":0}`.
 */
export function countIn(found: unknown, url: string, source: string): Effect.Effect<number, UpstreamError> {
  if (typeof found === "number") return Effect.succeed(found);
  return Effect.fail(new UpstreamError({ source, status: 200, message: `no count in the answer from ${new URL(url).host}`, url, reason: "refused" }));
}
