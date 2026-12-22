/**
 * The register's change events as they are now: the seed's and those registered since. One rule for what may no longer
 * be true: an event dated after the seed's check date (or registered after it) is an announcement until the register
 * confirms it. It is asked again, also after its date; a moved one gets its new date and a dropped one is left out.
 * For the organisations of such an event the organisation's own record has the last word (see status.ts).
 */
import { Effect } from "effect";
import * as api from "./client.ts";
import { extra, FAILED, type RooFn } from "./client.ts";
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

interface Again {
  fresh: Map<string, ChangeEvent>;
  gone: ChangeEvent[];
  /** Asked, and no answer. */
  failed: number;
}

/** Announced events of the seed, asked again: the fresh ones by id, and those the register no longer has. */
const askAgain = Effect.fn("roo.askAgain")(function* (listed: readonly ChangeEvent[]): RooFn<Again> {
  const found = yield* Effect.forEach(listed, (e) => extra(api.event(e.id)), { concurrency: 4 });
  const out: Again = { fresh: new Map(), gone: [], failed: 0 };
  listed.forEach((e, i) => {
    const now = found[i];
    if (now === FAILED) out.failed++;
    else if (now === undefined) out.gone.push(e);
    else out.fresh.set(e.id, now);
  });
  return out;
});

const fetchNew = Effect.fn("roo.fetchNew")(function* (ids: readonly string[]): RooFn<{ events: ChangeEvent[]; failed: number }> {
  const found = yield* Effect.forEach(ids, (id) => extra(api.event(id)), { concurrency: 4 });
  return { events: found.filter((e) => e !== FAILED && e !== undefined) as ChangeEvent[], failed: found.filter((e) => e === FAILED).length };
});

/** What to say when the register did not give its change events. */
const stale = (checkedOn: string) => `Het register gaf niet alle wijzigingsgebeurtenissen (storing); hiervoor geldt de stand van ${checkedOn}, nieuwere kunnen ontbreken.`;

function capNotes(missed: number, notAsked: number, checkedOn: string): string[] {
  return [
    ...(missed > 0 ? [`${missed} nieuwe gebeurtenissen in het register zijn niet opgehaald.`] : []),
    ...(notAsked > 0 ? [`${notAsked} aangekondigde wijzigingen zijn niet opnieuw opgevraagd (stand van ${checkedOn}).`] : []),
  ];
}

const touches = (e: ChangeEvent, codes: ReadonlySet<string>) => touched(e).some((c) => codes.has(c));

/**
 * `prefer`: the kinds of new events to fetch first. `about`: the question is about these organisations only, so only
 * their announced events are asked again (the seed says whose they are). Never fails: without an answer the seed's
 * events are what is known, and that is said.
 */
export const timeline = Effect.fn("roo.timeline")(function* (prefer: readonly string[] = [], about?: ReadonlySet<string>): RooFn<Timeline> {
  const seed = yield* RooSeed;
  const announced = seed.events.filter((e) => e.datum > seed.gecontroleerd);
  const live = yield* extra(api.eventIds());
  if (live === FAILED) return { events: [...seed.events], announced, dropped: [], missed: 0, notes: [stale(seed.gecontroleerd)] };
  const inRegister = new Set(live);
  const seeded = new Map(seed.events.map((e) => [e.id, e]));
  const added = wantedFirst(live.filter((id) => !seeded.has(id)), prefer);
  const asked = announced.filter((e) => inRegister.has(e.id) && (about === undefined || touches(e, about)));
  const [fetched, again] = yield* Effect.all([fetchNew(added.slice(0, NEW_CAP)), askAgain(asked.slice(0, AGAIN_CAP))], { concurrency: 2 });
  const dropped = [...announced.filter((e) => !inRegister.has(e.id)), ...again.gone];
  const gone = new Set(dropped.map((e) => e.id));
  const known = live.flatMap((id) => (gone.has(id) ? [] : (again.fresh.get(id) ?? seeded.get(id) ?? [])));
  const events = [...known, ...fetched.events];
  const missed = Math.max(0, added.length - NEW_CAP);
  const failed = fetched.failed + again.failed;
  const notes = [...(failed > 0 ? [stale(seed.gecontroleerd)] : []), ...capNotes(missed, Math.max(0, asked.length - AGAIN_CAP), seed.gecontroleerd)];
  return { events, announced: events.filter((e) => e.datum > seed.gecontroleerd), dropped, missed, notes };
});

export interface Versions {
  was: Record<string, Version>;
  /** hv_ ids whose name could not be fetched. */
  failed: ReadonlySet<string>;
  notes: string[];
}

/**
 * The earlier names behind the rows shown: the seed's, and those of changes registered after it. Every rename of an
 * organisation in a shown row counts, also when its own row is not shown.
 */
export const versions = Effect.fn("roo.versions")(function* (events: readonly ChangeEvent[], shown: readonly ChangeEvent[]): RooFn<Versions> {
  const seed = yield* RooSeed;
  const codes = new Set(shown.flatMap(touched));
  const related = [...new Set([...shown, ...events.filter((e) => e.blijft.some((c) => codes.has(c)))])];
  const missing = related.filter((e) => e.versie !== undefined && seed.was[e.versie] === undefined && e.blijft.length === 1);
  const asked = missing.slice(0, NEW_CAP);
  const found = yield* Effect.forEach(asked, (e) => extra(api.version(e.blijft[0] as string, e.versie as string)), { concurrency: 4 });
  const was: Record<string, Version> = { ...seed.was };
  const failed = new Set(missing.slice(NEW_CAP).map((e) => e.versie as string));
  asked.forEach((e, i) => {
    const v = found[i];
    if (v === FAILED) failed.add(e.versie as string);
    else if (v !== undefined) was[e.versie as string] = v;
  });
  return { was, failed, notes: failed.size === 0 ? [] : ["Niet alle eerdere namen zijn opgehaald; een rij kan de naam van nu tonen."] };
});
