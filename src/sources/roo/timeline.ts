/**
 * The register's change events as they are now: the seed's and those registered since. One rule for what may no longer
 * be true: an event dated after the seed's check date (or registered after it) is an announcement until the register
 * confirms it. It is asked again, also after its date; a moved one gets its new date and a dropped one is left out.
 * For the organisations of such an event the organisation's own record has the last word (see status.ts).
 */
import { Effect } from "effect";
import * as api from "./client.ts";
import type { RooFn } from "./client.ts";
import type { ChangeEvent } from "./events.ts";
import { RooSeed } from "./seed.ts";
import type { Version } from "./seed-format.ts";

/** Events registered after the seed, and announced events of the seed, asked in one call: at most this many. */
export const NEW_CAP = 20;
export const AGAIN_CAP = 25;

export interface Timeline {
  events: ChangeEvent[];
  /** The announced ones among `events`, as the register has them now. */
  announced: ChangeEvent[];
  /** Announced events of the seed that the register no longer has. */
  dropped: ChangeEvent[];
  /** Events registered after the seed that were not fetched. */
  missed: number;
  notes: string[];
}

const segment = (id: string) => id.split("/")[0] ?? "";

/** The wanted kinds (first segment of the id) first, so that the cap cuts others. */
function wantedFirst(ids: readonly string[], prefer: readonly string[]): string[] {
  return ids.toSorted((a, b) => Number(prefer.includes(segment(b))) - Number(prefer.includes(segment(a))));
}

export function touched(e: ChangeEvent): string[] {
  return [...e.opgeheven, ...e.nieuw, ...e.blijft];
}

/** The announced events of the seed, asked again: the fresh ones by id, and those that are gone. */
const askAgain = Effect.fn("roo.askAgain")(function* (announced: readonly ChangeEvent[], live: ReadonlySet<string>): RooFn<{ fresh: Map<string, ChangeEvent>; dropped: ChangeEvent[] }> {
  const listed = announced.filter((e) => live.has(e.id)).slice(0, AGAIN_CAP);
  const found = yield* Effect.forEach(listed, (e) => api.event(e.id), { concurrency: 4 });
  const fresh = new Map<string, ChangeEvent>();
  const dropped = announced.filter((e) => !live.has(e.id));
  listed.forEach((e, i) => {
    const now = found[i];
    if (now === undefined) dropped.push(e);
    else fresh.set(e.id, now);
  });
  return { fresh, dropped };
});

export const timeline = Effect.fn("roo.timeline")(function* (prefer: readonly string[] = []): RooFn<Timeline> {
  const seed = yield* RooSeed;
  const live = yield* api.eventIds();
  const inRegister = new Set(live);
  const seeded = new Map(seed.events.map((e) => [e.id, e]));
  const added = wantedFirst(live.filter((id) => !seeded.has(id)), prefer);
  const announced = seed.events.filter((e) => e.datum > seed.gecontroleerd);
  const [fetched, again] = yield* Effect.all([Effect.forEach(added.slice(0, NEW_CAP), api.event, { concurrency: 4 }), askAgain(announced, inRegister)], { concurrency: 2 });
  const gone = new Set(again.dropped.map((e) => e.id));
  const known = live.flatMap((id) => (gone.has(id) ? [] : (again.fresh.get(id) ?? seeded.get(id) ?? [])));
  const newer = fetched.filter((e) => e !== undefined);
  const events = [...known, ...newer];
  const missed = Math.max(0, added.length - NEW_CAP);
  const notAsked = Math.max(0, announced.filter((e) => inRegister.has(e.id)).length - AGAIN_CAP);
  const notes = [
    ...(missed > 0 ? [`${missed} nieuwe gebeurtenissen in het register zijn niet opgehaald.`] : []),
    ...(notAsked > 0 ? [`${notAsked} aangekondigde wijzigingen zijn niet opnieuw opgevraagd (stand van ${seed.gecontroleerd}).`] : []),
  ];
  const later = events.filter((e) => e.datum > seed.gecontroleerd);
  return { events, announced: later, dropped: again.dropped, missed, notes };
});

/** The earlier names of state changes: the seed's, and those of changes registered after it. */
export const versions = Effect.fn("roo.versions")(function* (events: readonly ChangeEvent[]): RooFn<Record<string, Version>> {
  const seed = yield* RooSeed;
  const missing = events.filter((e) => e.versie !== undefined && seed.was[e.versie] === undefined && e.blijft.length === 1).slice(0, NEW_CAP);
  const found = yield* Effect.forEach(missing, (e) => api.version(e.blijft[0] as string, e.versie as string), { concurrency: 4 });
  const out: Record<string, Version> = { ...seed.was };
  missing.forEach((e, i) => {
    const v = found[i];
    if (v !== undefined) out[e.versie as string] = v;
  });
  return out;
});
