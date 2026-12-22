/**
 * Whether an organisation still exists. The list endpoint holds former and current ones alike and gives no end date,
 * so three things are put together, cheapest first:
 *   1. former: the seed's former organisations and the change events whose date has come;
 *   2. current: an active classification (`classificaties?actief=true`, one request). Checked 2026-12-22: exactly the
 *      342 gemeenten, 12 provincies, 21 waterschappen and 12 ministeries that exist;
 *   3. otherwise (mostly zbo's and committees without a classification) the organisation's own end date, one request
 *      each, only for as many as are shown.
 * For an organisation that an announced event touches, once its date has come, its record and its classification have
 * the last word (see timeline.ts).
 */
import { Clock, Effect } from "effect";
import { dayAt } from "../../lib/dates.ts";
import { activeClasses, detail, type RooFn } from "./client.ts";
import { dayBefore, endedByEvents, type ChangeEvent } from "./events.ts";
import { lifeOf, type Dates, type Life } from "./model.ts";
import { RooSeed } from "./seed.ts";
import type { Seed } from "./seed-format.ts";
import { timeline, touched, type Timeline } from "./timeline.ts";

export const today = Effect.map(Clock.currentTimeMillis, dayAt);

/** Former organisations → last day, "" when unknown. An announced event (see timeline.ts) is not counted here. */
export function formerOn(seed: Seed, day: string, events: readonly ChangeEvent[] = seed.events.filter((e) => e.datum <= seed.gecontroleerd)): Map<string, string> {
  const out = new Map(Object.entries(seed.former).filter(([, tot]) => tot < day));
  for (const [code, tot] of endedByEvents(events, day)) out.set(code, tot);
  return out;
}

/** Organisations that will end, by their own end date or an announced event → their last day. */
function endingAfter(seed: Seed, events: readonly ChangeEvent[], day: string): Map<string, string> {
  const out = new Map(Object.entries(seed.former).filter(([, tot]) => tot >= day));
  for (const e of events) {
    if (e.datum > day) for (const code of e.opgeheven) out.set(code, dayBefore(e.datum));
  }
  return out;
}

export interface Status {
  status: Life["status"] | "onbekend";
  tot?: string;
  sinds?: string;
  /** Not yet checked against the organisation's own record. */
  seed?: true;
}

/** The last day to show: a former body never gets an empty one without a word. */
export function lastDay(s: Status | undefined): string | null {
  return s?.tot ?? (s?.status === "opgeheven" ? "datum niet in het register" : null);
}

/** What the events and classifications say now. */
export interface Facts {
  day: string;
  former: ReadonlyMap<string, string>;
  ending: ReadonlyMap<string, string>;
  /** Organisations of an announced event whose date has come. */
  open: ReadonlySet<string>;
  active: ReadonlyMap<string, unknown>;
  current: ReadonlySet<string>;
}

export function facts(seed: Seed, line: Timeline, day: string, active: ReadonlyMap<string, unknown>): Facts {
  const open = new Set(line.announced.filter((e) => e.datum <= day).flatMap(touched));
  return { day, former: formerOn(seed, day, line.events), ending: endingAfter(seed, line.events, day), open, active, current: new Set(seed.current) };
}

/** What is known without asking for any organisation's record. */
export function knownStatus(code: string, f: Facts): Status {
  const tot = f.ending.get(code);
  const until = tot === undefined ? {} : { tot };
  // an announced event is not the last word: an active classification says it is still there
  if (f.open.has(code) && f.active.has(code)) return { status: "bestaat", ...until };
  const end = f.former.get(code);
  if (end !== undefined) return { status: "opgeheven", ...(end === "" ? {} : { tot: end }) };
  if (f.active.has(code)) return { status: "bestaat", ...until };
  return f.current.has(code) ? { status: "bestaat", seed: true, ...until } : { status: "onbekend" };
}

/**
 * The organisation's own record, which has the last word: its end date if it has one, else what the events and the
 * classifications say (some records lack the end date that the change events give).
 */
export function lifeFrom(code: string, record: Dates, f: Facts): Life {
  const ended = f.open.has(code) && f.active.has(code) ? undefined : (f.former.get(code) ?? f.ending.get(code));
  return lifeOf(ended && record.einddatum === undefined ? { ...record, einddatum: ended } : record, f.day);
}

function statusOf(life: Life): Status {
  return { status: life.status, ...(life.tot === undefined ? {} : { tot: life.tot }), ...(life.status === "nog niet opgericht" && life.sinds ? { sinds: life.sinds } : {}) };
}

const checked = Effect.fn("roo.checkedStatus")(function* (code: string, f: Facts): RooFn<Status> {
  const d = yield* detail(code);
  if (d === undefined) return { status: "onbekend" };
  return statusOf(lifeFrom(code, d, f));
});

/** Asks the record of at most `cap` of these codes and writes the outcome into `into`. */
export const verify = Effect.fn("roo.verify")(function* (codes: readonly string[], into: Map<string, Status>, f: Facts, cap: number): RooFn<void> {
  const asked = codes.slice(0, cap);
  const found = yield* Effect.forEach(asked, (code) => checked(code, f), { concurrency: 4 });
  asked.forEach((code, i) => into.set(code, found[i] as Status));
});

/** Records asked for organisations that an announced event touches: there are few. */
const OPEN_CAP = 10;

export interface Known {
  statuses: Map<string, Status>;
  facts: Facts;
  line: Timeline;
}

/** The cheap status of every code; those an announced event touches are checked against their record. */
export const knownStatuses = Effect.fn("roo.knownStatuses")(function* (codes: readonly string[], line?: Timeline): RooFn<Known> {
  const seed = yield* RooSeed;
  const events = line ?? (yield* timeline());
  const f = facts(seed, events, yield* today, yield* activeClasses());
  const statuses = new Map(codes.map((c) => [c, knownStatus(c, f)]));
  yield* verify(codes.filter((c) => f.open.has(c)), statuses, f, OPEN_CAP);
  return { statuses, facts: f, line: events };
});

export function unsettled(statuses: ReadonlyMap<string, Status>, codes: readonly string[]): string[] {
  return codes.filter((c) => {
    const s = statuses.get(c);
    return s?.status === "onbekend" || s?.seed === true;
  });
}
