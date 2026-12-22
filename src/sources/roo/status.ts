/**
 * Whether an organisation still exists. The list endpoint holds former and current ones alike and gives no end date,
 * so three things are put together, cheapest first:
 *   1. former: the seed's former organisations and the change events whose date has come;
 *   2. current: an active classification (`classificaties?actief=true`, one request). Checked 2026-12-22: exactly the
 *      342 gemeenten, 12 provincies, 21 waterschappen and 12 ministeries that exist;
 *   3. otherwise (mostly zbo's and committees without a classification) the organisation's own end date, one request
 *      each, only for as many as are shown.
 */
import { Clock, Effect } from "effect";
import { dayAt } from "../../lib/dates.ts";
import { activeClasses, detail, type RooFn } from "./client.ts";
import { endedByEvents } from "./events.ts";
import { lifeOf, type Life } from "./model.ts";
import { SEED } from "./seed.ts";

export const today = Effect.map(Clock.currentTimeMillis, dayAt);

/** Former organisations → last day, "" when unknown. */
export function formerOn(day: string): Map<string, string> {
  const out = new Map(Object.entries(SEED.former));
  for (const [code, tot] of endedByEvents(SEED.events, day)) out.set(code, tot);
  return out;
}

/** Organisations an announced event will end → their last day. */
function endingAfter(day: string): Map<string, string> {
  const later = SEED.events.filter((e) => e.datum > day);
  return endedByEvents(later, "9999-12-31");
}

export interface Status {
  status: Life["status"] | "onbekend";
  tot?: string;
  /** Not yet checked against the organisation's own record. */
  seed?: true;
}

/** The last day to show: a former body never gets an empty one without a word. */
export function lastDay(s: Status | undefined): string | null {
  return s?.tot ?? (s?.status === "opgeheven" ? "datum niet in het register" : null);
}

const CURRENT = new Set(SEED.current);

/** What is known without asking for any organisation's record. */
export function knownStatus(code: string, former: ReadonlyMap<string, string>, ending: ReadonlyMap<string, string>, active: ReadonlyMap<string, unknown>): Status {
  const end = former.get(code);
  if (end !== undefined) return { status: "opgeheven", ...(end === "" ? {} : { tot: end }) };
  const tot = ending.get(code);
  const until = tot === undefined ? {} : { tot };
  if (active.has(code)) return { status: "bestaat", ...until };
  return CURRENT.has(code) ? { status: "bestaat", seed: true, ...until } : { status: "onbekend" };
}

/** The status from the organisation's own record, which has the last word. */
const checked = Effect.fn("roo.checkedStatus")(function* (code: string, day: string): RooFn<Status> {
  const d = yield* detail(code);
  if (d === undefined) return { status: "onbekend" };
  const life = lifeOf(d, day);
  return { status: life.status, ...(life.tot === undefined ? {} : { tot: life.tot }) };
});

/** Asks the record of at most `cap` of these codes and writes the outcome into `into`. */
export const verify = Effect.fn("roo.verify")(function* (codes: readonly string[], into: Map<string, Status>, cap: number): RooFn<void> {
  const day = yield* today;
  const asked = codes.slice(0, cap);
  const found = yield* Effect.forEach(asked, (code) => checked(code, day), { concurrency: 4 });
  asked.forEach((code, i) => into.set(code, found[i] as Status));
});

/** The cheap status of every code. */
export const knownStatuses = Effect.fn("roo.knownStatuses")(function* (codes: readonly string[]): RooFn<Map<string, Status>> {
  const day = yield* today;
  const former = formerOn(day);
  const ending = endingAfter(day);
  const active = yield* activeClasses();
  return new Map(codes.map((c) => [c, knownStatus(c, former, ending, active)]));
});

export function unsettled(statuses: ReadonlyMap<string, Status>, codes: readonly string[]): string[] {
  return codes.filter((c) => {
    const s = statuses.get(c);
    return s?.status === "onbekend" || s?.seed === true;
  });
}
