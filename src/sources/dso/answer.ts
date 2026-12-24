/** What the four tools share: the place of an answer, its notes, and the parts that may fail without hiding the rest. */
import { Cause, Clock, Effect } from "effect";
import { AppConfig } from "../../core/config.ts";
import { clientMessage, ToolInputError } from "../../core/errors.ts";
import { keyGap, keyNeeded, keyUsable, type KeyInfo } from "../../core/keys.ts";
import { dayAt } from "../../lib/dates.ts";
import { geometryOf, type DsoError, type Geometry } from "./client.ts";
import type { Place } from "./place.ts";

export const NO_ADVICE = "No legal advice: check the official publication or ask the gemeente before acting on this.";
export const LOCATION_HINT = "Give an address with street + number + place ('Dam 1, Amsterdam') or a coordinate ('52.3731,4.8926' or RD '121000,487000').";

export const todayNow = Effect.map(Clock.currentTimeMillis, dayAt);

/** The points of a place: those spread over the parcel of an address, else its one point. */
export function pointsOf(place: Place): ReadonlyArray<readonly [number, number]> {
  return place.vlak ?? [place.punt];
}

export function geometryAt(place: Place): Geometry {
  return geometryOf(pointsOf(place));
}

function viewer([x, y]: readonly [number, number]): string {
  return `https://omgevingswet.overheid.nl/regels-op-de-kaart/documenten?locatie-stelsel=RD&locatie-x=${x}&locatie-y=${y}`;
}

function parcels(place: Place): { perceel?: string } {
  if (!place.percelen.length) return {};
  return { perceel: place.percelen.map((p) => (p.grootteM2 === null ? p.id : `${p.id} (${p.grootteM2} m2)`)).join(", ") };
}

/** The start of every answer about a place. */
export function header(place: Place, datum: string) {
  const plaats = { naam: place.naam, rd: place.punt.join(","), ...(place.benadering ? { benadering: true } : {}), ...parcels(place) };
  return { plaats, datum, kaart: viewer(place.punt) };
}

export function approximate(place: Place): string[] {
  return place.benadering ? ["The address matched only approximately: check that plaats.naam is the one you meant."] : [];
}

export function why(error: DsoError, now: number): string {
  return clientMessage(Cause.fail(error), now).message;
}

/** One part of an answer: its value, or why it was not checked. */
export type Part<A> = { ok: true; value: A } | { ok: false; note: string; error: DsoError };

/** Run a part that needs `key`; a missing key or a failure becomes a note, never an empty value. */
export const part = Effect.fn("dso.part")(function* <A, R>(key: KeyInfo, name: string, effect: Effect.Effect<A, DsoError, R>): Effect.fn.Return<Part<A>, never, R | AppConfig> {
  const config = yield* AppConfig;
  if (!keyUsable(config, key.name)) return { ok: false, note: keyGap(config, key, name), error: keyNeeded(config, [key], "This question") };
  const now = yield* Clock.currentTimeMillis;
  return yield* effect.pipe(
    Effect.map((value): Part<A> => ({ ok: true, value })),
    Effect.catch((error) => Effect.succeed<Part<A>>({ ok: false, note: `Not checked: ${name}. ${why(error, now)}`, error })),
  );
});

/** Fails when every part that was asked for failed: a failure that names the reason beats an answer with nothing in it. */
export function unlessAllFailed(parts: ReadonlyArray<Part<unknown> | undefined>): Effect.Effect<void, DsoError> {
  const asked = parts.filter((p) => p !== undefined);
  const failed = asked.flatMap((p) => (p.ok ? [] : [p.error]));
  if (failed.length < asked.length) return Effect.void;
  // an upstream failure says more than the key that the other part lacks
  const error = failed.find((e) => !(e instanceof ToolInputError)) ?? failed[0];
  return error ? Effect.fail(error) : Effect.void;
}

export function gapsOf(parts: ReadonlyArray<Part<unknown> | undefined>): string[] {
  return parts.flatMap((p) => (p && !p.ok ? [p.note] : []));
}

