/** Mergers, splits, name changes, new and abolished organisations: the seed's events plus what came after. */
import { Effect } from "effect";
import { inputError, type ToolInputError } from "../../core/errors.ts";
import * as api from "./client.ts";
import type { RooError, RooFn, RooServices } from "./client.ts";
import type { ChangeEvent } from "./events.ts";
import type { Org } from "./match.ts";
import { BRON, PAGES, segmentOf, type OrgType } from "./model.ts";
import { resolve } from "./resolve.ts";
import { changeRow, droppedNote, involves, isEmpty, newestFirst } from "./rows.ts";
import { knownStatuses, lastDay, today, unsettled, verify } from "./status.ts";
import { timeline, versions, type Timeline } from "./timeline.ts";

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

interface Asked {
  code: string;
  naam: string;
}

interface About extends Asked {
  status: string;
  tot: string | null;
}

/** The organisation asked about: one, or the codes to choose from. */
const about = Effect.fn("roo.about")(function* (input: string, notes: string[]): Effect.fn.Return<Asked, RooError | ToolInputError, RooServices> {
  const r = yield* resolve(input);
  const names = new Map((yield* api.listOrgs()).map((o) => [o.code, o.naam]));
  const [code, ...more] = r.codes;
  if (code === undefined || more.length > 0) {
    return yield* inputError(`"${input}" names ${r.codes.length} organisations`, `Give one code: ${r.codes.slice(0, 20).map((c) => `${names.get(c) ?? c} (${c})`).join(", ")}.`);
  }
  const naam = names.get(code);
  if (naam === undefined) return yield* inputError(`No organisation with code ${code} in the Register van Overheidsorganisaties`, "Give a name, or find the code with roo_search.");
  notes.push(...r.notes);
  return { code, naam };
});

/** Whether it still exists. */
const standing = Effect.fn("roo.standing")(function* (who: Asked, line: Timeline): RooFn<{ about: About; notes: string[] }> {
  const { statuses, facts, line: told } = yield* knownStatuses([who.code], line);
  const s = statuses.get(who.code);
  if (unsettled(statuses, [who.code]).length > 0 || (s?.status === "opgeheven" && s.tot === undefined)) yield* verify([who.code], statuses, facts, 1);
  const found = statuses.get(who.code);
  return { about: { ...who, status: found?.status ?? "onbekend", tot: lastDay(found) }, notes: told.notes };
});

function emptyNote(who: About | undefined, missed: number): string {
  if (missed > 0) return "Onder de opgehaalde gebeurtenissen past er geen; niet alle nieuwe zijn opgehaald, vraag met type of organisatie.";
  if (who === undefined) return "Geen wijzigingsgebeurtenissen die hierbij passen.";
  return `Het register heeft geen wijzigingsgebeurtenis voor ${who.naam} die hierbij past; dat zegt niets over of de organisatie bestaat (zie organisatie.status).`;
}

/** What was cut off, or why there is nothing. */
function countNotes(total: number, shown: number, who: About | undefined, missed: number): string[] {
  if (total === 0) return [emptyNote(who, missed)];
  return total > shown ? [`${shown} van ${total} getoond (nieuwste eerst); verfijn met van, tot, type of soort, of verhoog max.`] : [];
}

export const changes = Effect.fn("roo.changes")(function* (input: ChangesInput): Effect.fn.Return<object, RooError | ToolInputError, RooServices> {
  const from = bound(input.van, false);
  const to = bound(input.tot, true);
  if (from !== undefined && to !== undefined && from > to) return yield* inputError(`van (${input.van}) is after tot (${input.tot})`, "Swap them.");
  const notes: string[] = [];
  const found = input.organisatie === undefined ? undefined : yield* about(input.organisatie, notes);
  const prefer = input.type === undefined ? (found === undefined ? [] : [segmentOf(found.code)]) : SEGMENTS[input.type];
  const [orgs, line] = yield* Effect.all([api.listOrgs(), timeline(prefer, found === undefined ? undefined : new Set([found.code]))], { concurrency: 2 });
  const who = found === undefined ? undefined : yield* standing(found, line);
  const filter: Filter = {
    from,
    to,
    codes: who === undefined ? undefined : new Set([who.about.code]),
    segments: input.type === undefined ? undefined : SEGMENTS[input.type],
    kinds: input.soort === undefined ? undefined : KIND_NAMES[input.soort],
  };
  const hits = select(line.events, filter, notes);
  const day = yield* today;
  const shown = hits.slice(0, input.max);
  const now = new Map(orgs.map((o: Org) => [o.code, o.naam]));
  const { was, failed, notes: unnamed } = yield* versions(line.events, shown);
  const names = { now, was, failed };
  notes.push(...(who?.notes ?? line.notes), ...unnamed, ...select(line.dropped, filter, []).map((e) => droppedNote(e, now)));
  notes.push(...countNotes(hits.length, shown.length, who?.about, line.missed));
  return {
    ...(who === undefined ? {} : { organisatie: who.about }),
    aantal: hits.length,
    wijzigingen: shown.map((e) => changeRow(e, names, day)),
    ...(notes.length === 0 ? {} : { opmerkingen: notes }),
    bron: PAGES,
    register: BRON,
  };
});
