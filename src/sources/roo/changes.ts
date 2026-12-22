/** Mergers, splits, name changes, new and abolished organisations: the seed's events plus what came after. */
import { Effect } from "effect";
import { inputError, type ToolInputError } from "../../core/errors.ts";
import * as api from "./client.ts";
import type { RooError, RooFn, RooServices } from "./client.ts";
import type { ChangeEvent } from "./events.ts";
import type { Org } from "./match.ts";
import { BRON, PAGES, type OrgType } from "./model.ts";
import { resolve } from "./resolve.ts";
import { changeRow, involves, isEmpty, newestFirst } from "./rows.ts";
import { SEED } from "./seed.ts";
import type { Version } from "./seed-format.ts";
import { knownStatuses, lastDay, today, unsettled, verify } from "./status.ts";

export const KINDS = ["samenvoeging", "uitbreiding", "herschikking", "opheffing", "oprichting", "splitsing", "toestandswijziging"] as const;
/** "splitsing" covers the register's Afsplitsing and Opsplitsing. */
const KIND_NAMES: Readonly<Record<(typeof KINDS)[number], readonly string[]>> = {
  samenvoeging: ["Samenvoeging"],
  uitbreiding: ["Uitbreiding"],
  herschikking: ["Herschikking"],
  opheffing: ["Opheffing"],
  oprichting: ["Oprichting"],
  splitsing: ["Afsplitsing", "Opsplitsing"],
  toestandswijziging: ["Toestandswijziging"],
};

/** The first segment of an event's id per organisation type. */
const SEGMENTS: Readonly<Record<OrgType, readonly string[]>> = {
  gemeente: ["gemeente"],
  provincie: ["provincie"],
  waterschap: ["waterschap"],
  ministerie: ["ministerie"],
  zbo: ["zbo"],
  samenwerkingsorganisatie: ["so"],
  overig: ["oorg", "col"],
};

export interface ChangesInput {
  organisatie?: string;
  type?: OrgType;
  soort?: (typeof KINDS)[number];
  van?: string;
  tot?: string;
  max: number;
}

/** Events registered after the seed, and announced events shown, are asked: at most this many per call. */
const NEW_CAP = 20;
const FUTURE_CAP = 10;

/** The register's events: the seed's, without those it withdrew, plus the newer ones. */
const allEvents = Effect.fn("roo.allEvents")(function* (notes: string[]): RooFn<ChangeEvent[]> {
  const live = yield* api.eventIds();
  const seeded = new Map(SEED.events.map((e) => [e.id, e]));
  const added = live.filter((id) => !seeded.has(id));
  const fetched = yield* Effect.forEach(added.slice(0, NEW_CAP), api.event, { concurrency: 4 });
  if (added.length > NEW_CAP) notes.push(`${added.length - NEW_CAP} nieuwe gebeurtenissen in het register zijn niet opgehaald.`);
  const known = live.flatMap((id) => seeded.get(id) ?? []);
  return [...known, ...fetched.filter((e) => e !== undefined)];
});

/** YYYY or YYYY-MM-DD → the first (`end`: last) day it covers. */
function bound(value: string | undefined, end: boolean): string | undefined {
  if (value === undefined || value.length > 4) return value;
  return `${value}-${end ? "12-31" : "01-01"}`;
}

interface Filter {
  from?: string | undefined;
  to?: string | undefined;
  codes?: ReadonlySet<string> | undefined;
  segments?: readonly string[] | undefined;
  kinds?: readonly string[] | undefined;
}

const TESTS: readonly ((e: ChangeEvent, f: Filter) => boolean)[] = [
  (e, f) => f.segments === undefined || f.segments.includes(e.id.split("/")[0] ?? ""),
  (e, f) => f.kinds === undefined || f.kinds.includes(e.soort),
  (e, f) => f.codes === undefined || involves(e, f.codes),
  (e, f) => f.from === undefined || e.datum >= f.from,
  (e, f) => f.to === undefined || (e.datum !== "" && e.datum <= f.to),
];

function select(events: readonly ChangeEvent[], f: Filter, notes: string[]): ChangeEvent[] {
  const hits = events.filter((e) => !isEmpty(e) && TESTS.every((t) => t(e, f)));
  if (f.from !== undefined || f.to !== undefined) {
    const undated = events.filter((e) => e.datum === "" && !isEmpty(e) && TESTS.slice(0, 3).every((t) => t(e, f))).length;
    if (undated > 0) notes.push(`${undated} gebeurtenissen zonder datum vallen buiten elke periode.`);
  }
  return hits.sort(newestFirst);
}

interface About {
  code: string;
  naam: string;
  status: string;
  tot: string | null;
}

/** The organisation asked about, and whether it still exists. */
const about = Effect.fn("roo.about")(function* (input: string, notes: string[]): Effect.fn.Return<About, RooError | ToolInputError, RooServices> {
  const r = yield* resolve(input);
  const names = new Map((yield* api.listOrgs()).map((o) => [o.code, o.naam]));
  const [code, ...more] = r.codes;
  if (code === undefined || more.length > 0) {
    return yield* inputError(`"${input}" names ${r.codes.length} organisations`, `Give one code: ${r.codes.slice(0, 20).map((c) => `${names.get(c) ?? c} (${c})`).join(", ")}.`);
  }
  const statuses = yield* knownStatuses([code]);
  const s = statuses.get(code);
  if (unsettled(statuses, [code]).length > 0 || (s?.status === "opgeheven" && s.tot === undefined)) yield* verify([code], statuses, 1);
  if (!names.has(code)) return yield* inputError(`No organisation with code ${code} in the Register van Overheidsorganisaties`, "Give a name, or find the code with roo_search.");
  notes.push(...r.notes);
  const found = statuses.get(code);
  return { code, naam: names.get(code) as string, status: found?.status ?? "onbekend", tot: lastDay(found) };
});

/** An announced change can still be moved or dropped: ask it again. */
const refreshed = Effect.fn("roo.refreshed")(function* (events: readonly ChangeEvent[], day: string, notes: string[]): RooFn<ChangeEvent[]> {
  const ahead = events.filter((e) => e.datum > day);
  if (ahead.length > FUTURE_CAP) notes.push(`${ahead.length - FUTURE_CAP} toekomstige wijzigingen zijn niet opnieuw opgevraagd (stand van ${SEED.gecontroleerd}).`);
  const again = yield* Effect.forEach(ahead.slice(0, FUTURE_CAP), (e) => api.event(e.id), { concurrency: 4 });
  const fresh = new Map(ahead.slice(0, FUTURE_CAP).map((e, i) => [e.id, again[i]]));
  return events.map((e) => fresh.get(e.id) ?? e);
});

/** The earlier names of state changes registered after the seed. */
const versions = Effect.fn("roo.versions")(function* (events: readonly ChangeEvent[]): RooFn<Record<string, Version>> {
  const missing = events.filter((e) => e.versie !== undefined && SEED.was[e.versie] === undefined && e.blijft.length === 1).slice(0, 5);
  const found = yield* Effect.forEach(missing, (e) => api.version(e.blijft[0] as string, e.versie as string), { concurrency: 4 });
  const out: Record<string, Version> = { ...SEED.was };
  missing.forEach((e, i) => {
    const v = found[i];
    if (v !== undefined) out[e.versie as string] = v;
  });
  return out;
});

function emptyNote(who: About | undefined): string {
  if (who === undefined) return "Geen wijzigingsgebeurtenissen die hierbij passen.";
  return `Het register heeft geen wijzigingsgebeurtenis voor ${who.naam} die hierbij past; dat zegt niets over of de organisatie bestaat (zie organisatie.status).`;
}

export const changes = Effect.fn("roo.changes")(function* (input: ChangesInput): Effect.fn.Return<object, RooError | ToolInputError, RooServices> {
  const from = bound(input.van, false);
  const to = bound(input.tot, true);
  if (from !== undefined && to !== undefined && from > to) return yield* inputError(`van (${input.van}) is after tot (${input.tot})`, "Swap them.");
  const notes: string[] = [];
  const who = input.organisatie === undefined ? undefined : yield* about(input.organisatie, notes);
  const [orgs, events] = yield* Effect.all([api.listOrgs(), allEvents(notes)], { concurrency: 2 });
  const hits = select(events, {
    from,
    to,
    codes: who === undefined ? undefined : new Set([who.code]),
    segments: input.type === undefined ? undefined : SEGMENTS[input.type],
    kinds: input.soort === undefined ? undefined : KIND_NAMES[input.soort],
  }, notes);
  const day = yield* today;
  const shown = yield* refreshed(hits.slice(0, input.max), day, notes);
  const names = { now: new Map(orgs.map((o: Org) => [o.code, o.naam])), was: yield* versions(shown) };
  if (hits.length > shown.length) notes.push(`${shown.length} van ${hits.length} getoond (nieuwste eerst); verfijn met van, tot, type of soort, of verhoog max.`);
  if (hits.length === 0) notes.push(emptyNote(who));
  return {
    ...(who === undefined ? {} : { organisatie: who }),
    aantal: hits.length,
    wijzigingen: shown.map((e) => changeRow(e, names, day)),
    ...(notes.length === 0 ? {} : { opmerkingen: notes }),
    bron: PAGES,
    register: BRON,
  };
});
