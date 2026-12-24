/** What the four tools share: the place of an answer, its notes, and the parts that may fail without hiding the rest. */
import { Cause, Clock, Effect } from "effect";
import { AppConfig } from "../../core/config.ts";
import { clientMessage, ToolInputError, UpstreamError } from "../../core/errors.ts";
import { keyGapReason, keyNeeded, keyUsable, type KeyInfo } from "../../core/keys.ts";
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

/** A part that was left out: what it was, why in full, and why in short for when that was said already. */
export interface Gap {
  ok: false;
  name: string;
  why: string;
  brief: string;
  key: string;
  error: DsoError;
}

/** One part of an answer: its value, or why it was not checked. */
export type Part<A> = { ok: true; value: A } | Gap;

/** Run a part that needs `key`; a missing key or a failure becomes a gap, never an empty value. */
export const part = Effect.fn("dso.part")(function* <A, R>(key: KeyInfo, name: string, effect: Effect.Effect<A, DsoError, R>): Effect.fn.Return<Part<A>, never, R | AppConfig> {
  const config = yield* AppConfig;
  const gap = (reason: string, brief: string, error: DsoError): Gap => ({ ok: false, name, why: reason, brief, key: key.name, error });
  if (!keyUsable(config, key.name)) return gap(keyGapReason(config, key), `${key.name} is not set here.`, keyNeeded(config, [key], "This question"));
  const now = yield* Clock.currentTimeMillis;
  return yield* effect.pipe(
    Effect.map((value): Part<A> => ({ ok: true, value })),
    Effect.catch((error) => Effect.succeed<Part<A>>(gap(why(error, now), "For the same reason as above.", error))),
  );
});

/** What the other key lacks, in one sentence: the long explanation is in `first` already, for its own key. */
function alsoLacking(first: Gap, others: readonly Gap[]): string {
  const said = new Set([first.key]);
  return others
    .filter((g) => !said.has(g.key) && said.add(g.key))
    .flatMap((g) => {
      if (g.error instanceof ToolInputError) return [`${g.key} is not set here.`];
      return g.error instanceof UpstreamError && g.error.reason === "refused" ? [`The API also refused the key in ${g.key}.`] : [];
    })
    .join(" ");
}

function withOtherKey(first: Gap, others: readonly Gap[]): DsoError {
  const { error } = first;
  const more = alsoLacking(first, others);
  if (!more || !(error instanceof UpstreamError)) return error;
  const { source, status, url, reason } = error;
  return new UpstreamError({ source, status, ...(url === undefined ? {} : { url }), reason, message: `${sentence(error.message)} ${more}` });
}

/** Fails when every part that was asked for failed: a failure that names the reason beats an answer with nothing in it. */
export function unlessAllFailed(parts: ReadonlyArray<Part<unknown> | undefined>): Effect.Effect<void, DsoError> {
  const asked = parts.filter((p) => p !== undefined);
  const failed = asked.flatMap((p) => (p.ok ? [] : [p]));
  if (failed.length < asked.length) return Effect.void;
  // an upstream failure says more than the key that the other part lacks
  const first = failed.find((g) => !(g.error instanceof ToolInputError)) ?? failed[0];
  return first ? Effect.fail(withOtherKey(first, failed)) : Effect.void;
}

/** A note per gap. A reason is told in full once; a gap without a reason names only what was left out. */
export function gapsOf(parts: ReadonlyArray<Part<unknown> | undefined>): string[] {
  const told = new Set<string>();
  return parts.flatMap((p) => {
    if (!p || p.ok) return [];
    const reason = told.has(p.why) ? p.brief : p.why;
    told.add(p.why);
    return [p.why ? `Not checked: ${p.name}. ${reason}` : `Not checked: ${p.name}.`];
  });
}

const STOPPED = /[.!?]$/;

/** A note starts with a capital and ends with a stop. */
export function sentence(line: string): string {
  const capital = line.charAt(0).toUpperCase() + line.slice(1);
  return STOPPED.test(capital) ? capital : `${capital}.`;
}

const NOT_CHECKED = /^Not checked/;

/** The notes of an answer: what was not checked first, as nothing else in the answer says it. */
export function sentences(lines: readonly string[]): string[] {
  const all = lines.map(sentence);
  return [...all.filter((l) => NOT_CHECKED.test(l)), ...all.filter((l) => !NOT_CHECKED.test(l))];
}
