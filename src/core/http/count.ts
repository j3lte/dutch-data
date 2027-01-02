/**
 * What an answer with status 200 must hold before a source may say "none" or "so many": its count and its rows. A field
 * that is missing is no 0 and no empty list, those would be made up here. It is a refusal: not retried, not stored and
 * not counted for the cutoff.
 *
 * Use these only for a server that sends its 0 and its empty list. Asked with a filter that nothing matches
 * (2027-01-02, or seen in stored answers), these do: the Tweede Kamer (OData and Debat Direct), ArcGIS (Online, and the
 * server of Rijkswaterstaat), PDOK (Locatieserver, OGC API, WFS), the SRU services of KOOP, TenderNed,
 * OpenBesluitvorming, the Algoritmeregister, open.overheid.nl, Open Rechtspraak, Luchtmeetnet, CKAN and Socrata.
 * api.politie.nl answers 204 without a body instead.
 */
import { Effect } from "effect";
import { UpstreamError } from "../errors.ts";

/** How the message of an answer without its rows starts. */
export const NO_ROWS = "no rows in the answer from";

function refusal(what: string, url: string, source: string): Effect.Effect<never, UpstreamError> {
  return Effect.fail(new UpstreamError({ source, status: 200, message: `${what} ${new URL(url).host}`, url, reason: "refused" }));
}

/** `found` as the count the server sent, or a refusal where it is no number (NaN: nothing that reads as one). */
export function countIn(found: unknown, url: string, source: string): Effect.Effect<number, UpstreamError> {
  return typeof found === "number" && Number.isFinite(found) ? Effect.succeed(found) : refusal("no count in the answer from", url, source);
}

/** `found` as the rows the server sent, or a refusal where it is no list. */
export function rowsIn<T>(found: T[] | null | undefined, url: string, source: string): Effect.Effect<T[], UpstreamError> {
  return Array.isArray(found) ? Effect.succeed(found) : refusal(NO_ROWS, url, source);
}
