/**
 * What an answer with status 200 must hold before a source may say "none" or "so many": its count and its rows. A field
 * that is missing is no 0 and no empty list, those would be made up here. It is a refusal: not retried, not stored and
 * not counted for the cutoff.
 *
 * Use these only for a server that sends its 0 and its empty list. Asked with a filter that nothing matches
 * (2027-01-02, or seen in stored answers), these do: the Tweede Kamer (OData and Debat Direct), ArcGIS (Online, and the
 * server of Rijkswaterstaat), the accidents of Rijkswaterstaat (WFS), PDOK (Locatieserver, OGC API, WFS), the SRU
 * services of KOOP, TenderNed, OpenBesluitvorming, the Algoritmeregister, open.overheid.nl, Rechtspraak (the search, and
 * Open Rechtspraak), Luchtmeetnet, the tables of DUO, CKAN and Socrata. api.politie.nl answers 204 without a body
 * instead. The Omgevingsdocumenten (Presenteren) leave out an empty list, but send their count of 0. The lists of
 * vaarweginformatie.nl are never empty: its reader refuses a 0 too.
 */
import { Effect } from "effect";
import { UpstreamError } from "../errors.ts";

/** How the message of an answer without its rows starts. */
export const NO_ROWS = "no rows";

/** The refusal of an answer that lacks `what` ("no count"). */
export function lacking(what: string, url: string, source: string): UpstreamError {
  return new UpstreamError({ source, status: 200, message: `${what} in the answer from ${new URL(url).host}`, url, reason: "refused" });
}

/** `found` as the count the server sent, or a refusal where it is no number (NaN: nothing that reads as one). */
export const countIn = Effect.fn("core.countIn")(function* (found: unknown, url: string, source: string): Effect.fn.Return<number, UpstreamError> {
  return typeof found === "number" && Number.isFinite(found) ? found : yield* lacking("no count", url, source);
});

/** `found` as the rows the server sent, or a refusal where it is no list. */
export const rowsIn = Effect.fn("core.rowsIn")(function* <T>(found: T[] | null | undefined, url: string, source: string): Effect.fn.Return<T[], UpstreamError> {
  return Array.isArray(found) ? found : yield* lacking(NO_ROWS, url, source);
});

/** The fields of an answer that hold its rows and its count. */
export interface Need<R extends PropertyKey, C extends PropertyKey> {
  rows?: R;
  count?: C;
}

type Held<A, R extends keyof A, C extends keyof A> = A & { [K in R]-?: NonNullable<A[K]> } & { [K in C]-?: number };

/** Whether `answer` holds what is needed: the `valid` of a cache that stores an answer before `holding` sees it. */
export function holds<A extends object>(answer: A | null | undefined, { rows, count }: Need<keyof A, keyof A>): boolean {
  return (count === undefined || Number.isFinite(answer?.[count])) && (rows === undefined || Array.isArray(answer?.[rows]));
}

/** `answer` when it holds what is needed, or a refusal (also for `null`). */
export const holding = Effect.fn("core.holding")(function* <A extends object, R extends keyof A = never, C extends keyof A = never>(
  answer: A | null | undefined,
  { rows, count }: Need<R, C>,
  url: string,
  source: string,
): Effect.fn.Return<Held<A, R, C>, UpstreamError> {
  if (count !== undefined) yield* countIn(answer?.[count], url, source);
  if (rows !== undefined) yield* rowsIn(answer?.[rows] as unknown[] | undefined, url, source);
  return answer as Held<A, R, C>;
});
