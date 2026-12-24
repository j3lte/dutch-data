/**
 * rdw_parking_now: which registrations are one live facility, and the readings as the rows, totals and notes of the
 * answer. Pure.
 */
import { amsterdamFormatter } from "../../lib/dates.ts";
import { pushTo } from "../../lib/multimap.ts";
import { pct } from "../../lib/numbers.ts";
import { assess, type Access, type Assessment, type Reading } from "./npr.ts";
import { idsOf, matcher, type Matcher } from "./parking-answer.ts";
import { mergeSites } from "./parking-merge.ts";
import { areaKey, areasOf, type Area, type Entry, type Joined, type Site } from "./parking-rows.ts";
import { classifyParkeren, siteName, type ParkeerKlasse } from "./parking-soort.ts";

/** Requests per call: the most a gemeente has is 45. */
export const MAX_READINGS = 60;
const NAMES_MAX = 25;

const SOORTEN = ["garage", "parkride", "terrein", "overig"] as const;
export type NowSoort = (typeof SOORTEN)[number];

/** The usage ids under which garages and P+R are registered. */
const SITE_REGISTRATIONS: ReadonlySet<string> = new Set(["GARAGEP", "PARKRIDE", "PARKEREN"]);
const LOT_USAGE: ReadonlySet<string> = new Set(["TERREINP", "CARPOOL"]);
const BY_CLASS: ReadonlyMap<ParkeerKlasse, NowSoort> = new Map([["garage", "garage"], ["parkride", "parkride"], ["terrein", "terrein"]]);

export type Index = Readonly<Record<string, Access>>;

/** One area of the registry with what the live answer needs of it. */
export interface Registration {
  area: Area;
  soort: NowSoort;
  uuids: readonly string[];
}

/** One live id with the areas that carry it, the one that names it first. */
export interface Facility {
  uuid: string;
  areas: readonly Registration[];
}

/** A facility that was asked: its reading, null when it has none, undefined when the request failed. */
export interface Outcome {
  facility: Facility;
  reading: Reading | null | undefined;
}

export interface Plaats {
  areaId: string;
  naam: string;
  soort: NowSoort;
  vrij: number;
  capaciteit: number;
  bezettingPct: number;
  open: boolean | null;
  vol: boolean | null;
  gemeten: string;
  exploitant: string | null;
}

export interface Totaal {
  soort: NowSoort;
  aantal: number;
  vrij: number;
  capaciteit: number;
  bezettingPct: number;
}

export interface NowParts {
  totalen: Totaal[];
  plaatsen: Plaats[];
  nietActueel?: { naam: string; laatste: string }[];
  onbetrouwbaar?: { naam: string; vrij: number | null; capaciteit: number | null; gemeten: string }[];
  zonderLive?: { aantal: number; besloten: number; namen: string[] };
  mislukt?: string[];
  noot: string;
}

export interface NowInput {
  gemeente: string;
  /** The gemeente whose double registrations are merged; undefined for another area manager. */
  mergeFor: string | undefined;
  registrations: readonly Registration[];
  facilities: readonly Facility[];
  outcomes: readonly Outcome[];
  /** Matching facilities above the bound, not asked. */
  skipped: number;
  index: Index;
  zoek: string | undefined;
  nowMs: number;
}

function usagesOf(e: { usage: string | null }): string[] {
  return e.usage?.split(", ") ?? [];
}

/** The areas whose names and periods are needed: those with live data, and every garage and P+R, live or not. */
export function relevantEntries(entries: Iterable<Entry>, index: Index): Entry[] {
  return [...entries].filter((e) => e.uuids.some((u) => Object.hasOwn(index, u)) || usagesOf(e).some((u) => SITE_REGISTRATIONS.has(u)));
}

/** Live ones are registered under any usage, so the names decide where the usage does not. */
function soortOf(e: Entry, desc: unknown): NowSoort {
  const usages = usagesOf(e);
  if (usages.includes("GARAGEP")) return "garage";
  if (usages.includes("PARKRIDE")) return "parkride";
  const klasse = classifyParkeren([e.name, typeof desc === "string" ? desc : null]);
  return BY_CLASS.get(klasse) ?? (usages.some((u) => LOT_USAGE.has(u)) ? "terrein" : "overig");
}

export function registrationsOf(entries: readonly Entry[], joined: Joined): Registration[] {
  const areas = areasOf(entries, joined, false);
  return entries.map((e, i) => ({ area: areas[i] as Area, soort: soortOf(e, joined.gebied.get(areaKey(e))?.areadesc), uuids: e.uuids }));
}

/** Current before ended, then the newest. */
function precedence(a: Registration, b: Registration): number {
  return Number(b.area.row.actief) - Number(a.area.row.actief) || b.area.start.localeCompare(a.area.start) || a.area.row.areaId.localeCompare(b.area.row.areaId);
}

function registeredName(f: Facility): string {
  const { row } = (f.areas[0] as Registration).area;
  return row.naam ?? row.areaId;
}

function byNaam(a: { naam: string }, b: { naam: string }): number {
  return a.naam.localeCompare(b.naam, "nl");
}

/** The facilities with public live data, one per live id, sorted by name. */
export function facilitiesOf(registrations: readonly Registration[], index: Index): Facility[] {
  const byUuid = new Map<string, Registration[]>();
  for (const r of registrations) {
    for (const uuid of r.uuids) if (index[uuid] === "open") pushTo(byUuid, uuid, r);
  }
  const facilities = [...byUuid].map(([uuid, areas]) => ({ uuid, areas: areas.sort(precedence) }));
  const names = new Map(facilities.map((f) => [f, registeredName(f)]));
  return facilities.sort((a, b) => (names.get(a) as string).localeCompare(names.get(b) as string, "nl") || a.uuid.localeCompare(b.uuid));
}

function facilityMatcher(zoek: string | undefined, registrations: readonly Registration[]): Matcher {
  return matcher(zoek, registrations.map((r) => r.area));
}

/** The facilities `zoek` means, cut to the bound. */
export function select(facilities: readonly Facility[], registrations: readonly Registration[], zoek: string | undefined): { asked: Facility[]; skipped: number } {
  const matches = facilityMatcher(zoek, registrations);
  const found = facilities.filter((f) => f.areas.some(({ area: { row } }) => matches([row.areaId, ...usagesOf({ usage: row.gebruik })], row.naam)));
  return { asked: found.slice(0, MAX_READINGS), skipped: Math.max(found.length - MAX_READINGS, 0) };
}

interface Answered {
  facility: Facility;
  naam: string;
  reading: Reading;
  assessment: Assessment;
}

function answered(outcomes: readonly Outcome[], nowMs: number): Answered[] {
  const out: Answered[] = [];
  for (const { facility, reading } of outcomes) {
    if (!reading) continue;
    const { row } = (facility.areas[0] as Registration).area;
    out.push({ facility, naam: row.naam ?? (reading.naam || row.areaId), reading, assessment: assess(reading, nowMs) });
  }
  return out;
}

/** An ended area that no longer reports is closed: it is not mentioned at all. */
function isGone({ facility, assessment }: Answered): boolean {
  return assessment.status === "verouderd" && !(facility.areas[0] as Registration).area.row.actief;
}

interface Buckets {
  plaatsen: Plaats[];
  nietActueel: NonNullable<NowParts["nietActueel"]>;
  onbetrouwbaar: NonNullable<NowParts["onbetrouwbaar"]>;
}

function bucketsOf(list: readonly Answered[]): Buckets {
  const stamp = amsterdamFormatter();
  const out: Buckets = { plaatsen: [], nietActueel: [], onbetrouwbaar: [] };
  for (const { facility, naam, reading, assessment } of list) {
    const first = facility.areas[0] as Registration;
    const gemeten = stamp(reading.tijd * 1000);
    if (assessment.status === "verouderd") out.nietActueel.push({ naam, laatste: gemeten });
    else if (assessment.status === "onbetrouwbaar") out.onbetrouwbaar.push({ naam, vrij: reading.vrij, capaciteit: reading.capaciteit, gemeten });
    else {
      const { vrij, capaciteit, bezettingPct } = assessment as { vrij: number; capaciteit: number; bezettingPct: number };
      const { areaId, exploitant } = first.area.row;
      out.plaatsen.push({ areaId, naam, soort: first.soort, vrij, capaciteit, bezettingPct, open: reading.open, vol: reading.vol, gemeten, exploitant });
    }
  }
  out.plaatsen.sort(byNaam);
  out.nietActueel.sort(byNaam);
  out.onbetrouwbaar.sort(byNaam);
  return out;
}

/** No site of a gemeente had two live ids in the data of 2026-12-23, so its rows can simply be added up. */
function totalsOf(open: readonly Plaats[]): Totaal[] {
  const bySoort = new Map<NowSoort, Plaats[]>();
  for (const p of open) pushTo(bySoort, p.soort, p);
  return SOORTEN.flatMap((soort) => {
    const rows = bySoort.get(soort);
    if (!rows) return [];
    // one operator reports full with every space free
    const vrij = rows.reduce((n, p) => n + (p.vol === true ? 0 : p.vrij), 0);
    const capaciteit = rows.reduce((n, p) => n + p.capaciteit, 0);
    return [{ soort, aantal: rows.length, vrij, capaciteit, bezettingPct: pct(capaciteit - vrij, capaciteit, 0) as number }];
  });
}

/** The current garages and P+R, one per site. */
function currentSites(registrations: readonly Registration[], mergeFor: string | undefined): Site[] {
  return (["garage", "parkride"] as const).flatMap((soort) => {
    const areas = registrations.filter((r) => r.soort === soort && r.area.row.actief).map((r) => r.area);
    return mergeFor === undefined ? areas.map((a) => ({ row: a.row, refs: [a.ref] })) : mergeSites(areas, mergeFor);
  });
}

/**
 * The garages and P+R without a live reading. `silent` are the facilities that turned out to have none: every other live
 * one is in the answer, or was not asked, and then neither its site nor a second registration of it is listed here.
 */
function withoutLive(input: NowInput, silent: ReadonlySet<Facility>): Site[] {
  const ids = new Set<string>();
  const names = new Set<string>();
  const nameOf = (naam: string | null): string => (naam === null || input.mergeFor === undefined ? "" : siteName(naam, input.mergeFor));
  for (const f of input.facilities) {
    if (silent.has(f)) continue;
    for (const { area } of f.areas) {
      ids.add(areaKey(area.ref));
      const name = nameOf(area.row.naam);
      if (name !== "") names.add(name);
    }
  }
  return currentSites(input.registrations, input.mergeFor).filter((s) => !s.refs.some((ref) => ids.has(areaKey(ref))) && !names.has(nameOf(s.row.naam)));
}

function zonderLiveOf(sites: readonly Site[], input: NowInput): NowParts["zonderLive"] {
  if (sites.length === 0) return undefined;
  const closed = new Set<string>();
  for (const r of input.registrations) if (r.uuids.some((u) => input.index[u] === "besloten")) closed.add(areaKey(r.area.ref));
  const namen = sites.map((s) => s.row.naam ?? s.row.areaId).sort((a, b) => a.localeCompare(b, "nl"));
  return { aantal: sites.length, besloten: sites.filter((s) => s.refs.some((ref) => closed.has(areaKey(ref)))).length, namen: namen.slice(0, NAMES_MAX) };
}

function plural(n: number, one: string, more: string): string {
  return `${n} ${n === 1 ? one : more}`;
}

function zoekNote(input: NowInput, found: number): string[] {
  if (input.zoek === undefined || found > 0) return [];
  const current = input.facilities.filter((f) => (f.areas[0] as Registration).area.row.actief);
  const all = current.length + withoutLive(input, new Set()).length;
  if (all === 0) return [];
  return [`Nothing here matches zoek "${input.zoek}": without zoek there ${all === 1 ? "is" : "are"} ${plural(all, "facility", "facilities")}.`];
}

function readNote(input: NowInput, read: number, closed: number, failed: number): string[] {
  const notes: string[] = [];
  if (input.facilities.length === 0) notes.push(`No garage, P+R or lot of ${input.gemeente} has a public live feed in RDW's lists.`);
  if (read > 0) notes.push(`${plural(read, "live facility", "live facilities")} read.`);
  if (input.skipped > 0) notes.push(`${input.skipped} more with live data ${input.skipped === 1 ? "was" : "were"} not read (at most ${MAX_READINGS} per call): use zoek.`);
  if (failed > 0) notes.push(`${plural(failed, "reading", "readings")} failed (mislukt): try again later.`);
  if (closed > 0) notes.push(`${plural(closed, "facility reports", "facilities report")} closed (open false) and ${closed === 1 ? "is" : "are"} not in totalen.`);
  return notes;
}

const VRIJ_NOTE = "`vrij` is what the operator reports as free for short-stay parking at `gemeten`, not a guarantee.";
const SILENT_NOTE = "For those in zonderLive the operator publishes no public reading through RDW, or RDW does not list it; that does not mean they are full or closed.";

function optional<K extends keyof NowParts>(key: K, list: NowParts[K] & readonly unknown[]): Partial<NowParts> {
  return list.length > 0 ? { [key]: list } : {};
}

export function nowParts(input: NowInput): NowParts {
  const all = answered(input.outcomes, input.nowMs);
  const gone = all.filter(isGone);
  const kept = all.filter((a) => !isGone(a));
  const { plaatsen, nietActueel, onbetrouwbaar } = bucketsOf(kept);
  const mislukt = input.outcomes.filter((o) => o.reading === undefined).map((o) => registeredName(o.facility));
  const silent = new Set([...input.outcomes.filter((o) => o.reading === null).map((o) => o.facility), ...gone.map((a) => a.facility)]);
  const matches = facilityMatcher(input.zoek, input.registrations);
  const sites = withoutLive(input, silent).filter((s) => matches(idsOf(s), s.row.naam));
  const zonderLive = zonderLiveOf(sites, input);
  const open = plaatsen.filter((p) => p.open !== false);
  const noot = [
    ...zoekNote(input, kept.length + mislukt.length + sites.length),
    ...readNote(input, kept.length, plaatsen.length - open.length, mislukt.length),
    ...(plaatsen.length > 0 ? [VRIJ_NOTE] : []),
    ...(zonderLive ? [SILENT_NOTE] : []),
  ];
  return {
    totalen: totalsOf(open),
    plaatsen,
    ...optional("nietActueel", nietActueel),
    ...optional("onbetrouwbaar", onbetrouwbaar),
    ...(zonderLive ? { zonderLive } : {}),
    ...optional("mislukt", mislukt),
    noot: noot.join(" "),
  };
}
