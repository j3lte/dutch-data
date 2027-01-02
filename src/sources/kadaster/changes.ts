/**
 * Which objects of a building changed together on a day. The BAG records no split or merger: it shows objects that end,
 * start, shrink or grow on one day, often under one document. The rules say what that can be, and when it is not clear.
 */
import { Effect } from "effect";
import { addDays } from "../../lib/dates.ts";
import { objectsOfPand } from "./client.ts";
import type { ObjectFacts, ObjectHit } from "./model.ts";
import { isPlaceholderArea, type Row } from "./timeline.ts";

/** The statuses of an object that is there and can be used. */
export const ALIVE = new Set(["Verblijfsobject in gebruik", "Verblijfsobject in gebruik (niet ingemeten)", "Verbouwing verblijfsobject", "Verblijfsobject buiten gebruik", "Plaats aangewezen"]);
const PLANNED = "Verblijfsobject gevormd";
const WITHDRAWN = new Set(["Verblijfsobject ingetrokken", "Plaats ingetrokken"]);
/** Registered by mistake, or planned and never built: left out of every rule. */
const NEVER_THERE = new Set(["Verblijfsobject ten onrechte opgevoerd", "Niet gerealiseerd verblijfsobject"]);

/** The register was filled before this; a first version from later on is a new object. */
const FILLED = "2012-01-01";
const MAX_DAYS = 2;
/** An object can be in more than one pand; the lists of this many are read. */
const MAX_LISTS = 3;
const MAX_OBJECTS = 20;
const MAX_PLANNED = 5;

const REASONS = ["ingetrokken", "in gebruik genomen", "oppervlakte"] as const;

export interface Kandidaat {
  dag: string;
  /** The panden of the object on that day and the day before. */
  panden: string[];
  /** How many panden are left out. */
  meer?: number;
  reden: (typeof REASONS)[number];
}

export type Soort = "splitsing" | "samenvoeging" | "vervanging" | "onduidelijk";

export interface WijzigingObject {
  identificatie: string;
  adres: string | null;
  was: string | null;
  wasM2: number | null;
  werd: string;
  werdM2: number | null;
  gebruiksdoelen: string;
}

export interface Wijziging {
  datum: string;
  soort: Soort;
  zeker: boolean;
  document: string;
  /** The ids of the panden, joined with ", ". */
  pand: string;
  objecten: WijzigingObject[];
  /** How many objects are left out. */
  meer?: number;
}

export interface Uitkomst {
  entry: Wijziging | null;
  /** Without an entry: nothing else began that day, what did is no such change, a list was cut, or the object is in none. */
  reden?: "alleen" | "geen" | "onvolledig" | "ontbreekt";
  /** For a withdrawn object: the planned objects in the building that day. */
  gepland: string[];
  /** Objects that changed that day too, under another document, and are not in the entry. */
  ernaast: string[];
}

/** A measured area that differs: not from or to a placeholder, and not the first measurement. */
function otherArea(from: { status: string; oppervlakteM2: number | null }, to: { oppervlakteM2: number | null }): boolean {
  if (from.status.includes("niet ingemeten")) return false;
  return !isPlaceholderArea(from.oppervlakteM2) && !isPlaceholderArea(to.oppervlakteM2) && from.oppervlakteM2 !== to.oppervlakteM2;
}

function isNewUse(row: Row<ObjectFacts>, previous: Row<ObjectFacts> | undefined): boolean {
  if (!ALIVE.has(row.facts.status)) return false;
  return previous ? previous.facts.status === PLANNED : row.geregistreerd >= FILLED;
}

/** The place in REASONS of what happened when this row began; -1 for nothing of the kind. */
function reasonOf(row: Row<ObjectFacts>, previous: Row<ObjectFacts> | undefined): number {
  const status = row.facts.status;
  if (NEVER_THERE.has(status) || NEVER_THERE.has(previous?.facts.status ?? "")) return -1;
  if (WITHDRAWN.has(status) && !WITHDRAWN.has(previous?.facts.status ?? "")) return 0;
  if (isNewUse(row, previous)) return 1;
  return previous && otherArea(previous.facts, row.facts) ? 2 : -1;
}

function candidateOf(row: Row<ObjectFacts>, previous: Row<ObjectFacts> | undefined, today: string): (Kandidaat & { rank: number }) | undefined {
  const rank = reasonOf(row, previous);
  const panden = [...new Set([...row.facts.panden, ...(previous?.facts.panden ?? [])])];
  const reden = REASONS[rank];
  if (reden === undefined || !panden.length || row.vanaf === null || row.vanaf > today) return undefined;
  const meer = panden.length - MAX_LISTS;
  return { dag: row.vanaf, panden: panden.slice(0, MAX_LISTS), ...(meer > 0 ? { meer } : {}), reden, rank };
}

/** The days worth a look: withdrawn before taken into use before a new area, then the newest. */
export function candidateDays(rows: readonly Row<ObjectFacts>[], today: string): { dagen: Kandidaat[]; meer: number } {
  const found = rows.flatMap((row, i) => candidateOf(row, rows[i - 1], today) ?? []);
  found.sort((a, b) => a.rank - b.rank || b.dag.localeCompare(a.dag));
  const byDay = new Map<string, Kandidaat>();
  for (const { rank: _rank, ...kandidaat } of found) if (!byDay.has(kandidaat.dag)) byDay.set(kandidaat.dag, kandidaat);
  const all = [...byDay.values()];
  return { dagen: all.slice(0, MAX_DAYS), meer: Math.max(0, all.length - MAX_DAYS) };
}

type Role = "ended" | "started" | "shrunk" | "grown";

interface Part {
  role: Role;
  before: ObjectHit | undefined;
  after: ObjectHit;
}

function startedFrom(before: ObjectHit | undefined, after: ObjectHit): boolean {
  if (!ALIVE.has(after.facts.status)) return false;
  // an object that came from another pand is neither planned here nor in its first version
  return before ? before.facts.status === PLANNED : after.versie === 1;
}

function roleOf(before: ObjectHit | undefined, after: ObjectHit): Role | undefined {
  if (startedFrom(before, after)) return "started";
  if (!before || !ALIVE.has(before.facts.status)) return undefined;
  if (WITHDRAWN.has(after.facts.status)) return "ended";
  if (!ALIVE.has(after.facts.status) || !otherArea(before.facts, after.facts)) return undefined;
  return (after.facts.oppervlakteM2 as number) < (before.facts.oppervlakteM2 as number) ? "shrunk" : "grown";
}

interface Tally {
  ended: number;
  started: number;
  shrunk: number;
  grown: number;
  /** m2 of the new and the grown objects. */
  gain: number;
  /** m2 the ended objects had and the shrunk ones lost. */
  loss: number;
  /** Every area involved is measured. */
  measured: boolean;
}

/** The area of an object as far as it was measured; null for a placeholder or a status that says it was not. */
function measuredArea(hit: ObjectHit | undefined): number | null {
  if (!hit || hit.facts.status.includes("niet ingemeten") || isPlaceholderArea(hit.facts.oppervlakteM2)) return null;
  return hit.facts.oppervlakteM2;
}

/** What one object adds to the two sums; `area` null: not known. A shrunk or grown one is measured, see `otherArea`. */
function moved({ role, before, after }: Part): { side: "gain" | "loss"; area: number | null } {
  if (role === "ended") return { side: "loss", area: measuredArea(before) };
  if (role === "started") return { side: "gain", area: measuredArea(after) };
  const change = (after.facts.oppervlakteM2 as number) - (before?.facts.oppervlakteM2 ?? 0);
  return { side: role === "grown" ? "gain" : "loss", area: Math.abs(change) };
}

function tallyOf(parts: readonly Part[]): Tally {
  const t: Tally = { ended: 0, started: 0, shrunk: 0, grown: 0, gain: 0, loss: 0, measured: true };
  for (const part of parts) {
    t[part.role]++;
    const { side, area } = moved(part);
    if (area === null) t.measured = false;
    else t[side] += area;
  }
  return t;
}

/** What was gained is about what was lost. */
function fits(t: Tally): boolean {
  return t.gain >= 0.5 * t.loss && t.gain <= 1.5 * t.loss;
}

function isSplit(t: Tally): boolean {
  if (t.grown) return false;
  if (t.ended === 1) return t.shrunk === 0 && t.started >= 2;
  // a shrunk object says little by itself: the new ones must be measured and about as large as what it lost
  return t.ended === 0 && t.shrunk === 1 && t.started >= 1 && t.measured && fits(t);
}

function isMerger(t: Tally): boolean {
  if (t.shrunk) return false;
  return (t.ended >= 2 && t.started === 1 && t.grown === 0) || (t.ended >= 1 && t.grown === 1 && t.started === 0);
}

function isReplacement(t: Tally): boolean {
  return t.ended === 1 && t.started === 1 && t.shrunk + t.grown === 0;
}

/** Something ended or shrunk and something else gained, in a way none of the rules above names. */
function isUnclear(t: Tally): boolean {
  if (t.ended > 0) return t.started + t.shrunk + t.grown > 0;
  // what an unmeasured new object gained is not known, so no size rules it out
  return t.shrunk > 0 && t.started + t.grown > 0 && (!t.measured || t.gain <= 3 * t.loss);
}

const KINDS: readonly [Soort, (t: Tally) => boolean][] = [["splitsing", isSplit], ["samenvoeging", isMerger], ["vervanging", isReplacement], ["onduidelijk", isUnclear]];

const ORDER: readonly Role[] = ["ended", "started", "shrunk", "grown"];

function rowFor({ before, after }: Part): WijzigingObject {
  return {
    identificatie: after.id,
    adres: after.adres,
    was: before?.facts.status ?? null,
    wasM2: before?.facts.oppervlakteM2 ?? null,
    werd: after.facts.status,
    werdM2: after.facts.oppervlakteM2,
    gebruiksdoelen: after.facts.gebruiksdoelen.join(", "),
  };
}

/** The kind, and whether it is certain: areas that do not add up make it unclear, unmeasured ones uncertain. */
function judged(t: Tally, certain: boolean): { soort: Soort; zeker: boolean } | undefined {
  const soort = KINDS.find(([, is]) => is(t))?.[0];
  if (!soort) return undefined;
  if (soort === "onduidelijk" || (t.measured && !fits(t))) return { soort: "onduidelijk", zeker: false };
  return { soort, zeker: certain && t.measured };
}

function entryOf(parts: Part[], certain: boolean, self: ObjectHit, dag: string, pand: string): Wijziging | null {
  const kind = judged(tallyOf(parts), certain);
  if (!kind) return null;
  parts.sort((a, b) => ORDER.indexOf(a.role) - ORDER.indexOf(b.role));
  const meer = parts.length - MAX_OBJECTS;
  const objecten = parts.slice(0, MAX_OBJECTS).map(rowFor);
  return { datum: dag, ...kind, document: self.document, pand, objecten, ...(meer > 0 ? { meer } : {}) };
}

function isThere(before: ObjectHit | undefined, after: ObjectHit): boolean {
  return !NEVER_THERE.has(after.facts.status) && !NEVER_THERE.has(before?.facts.status ?? "");
}

function plannedBeside(self: ObjectHit | undefined, after: readonly ObjectHit[]): string[] {
  if (!self || !WITHDRAWN.has(self.facts.status)) return [];
  return after.filter((o) => o.id !== self.id && o.facts.status === PLANNED).slice(0, MAX_PLANNED).map((o) => o.id);
}

function partsOf(objects: readonly ObjectHit[], earlier: ReadonlyMap<string, ObjectHit>): Part[] {
  return objects.flatMap((after): Part[] => {
    const before = earlier.get(after.id);
    const role = roleOf(before, after);
    return role ? [{ role, before, after }] : [];
  });
}

/**
 * The objects under the own document, unless only all of them together give a clear kind. Certain only when no change
 * that counts is under another document.
 */
function chosen(all: readonly Part[], self: ObjectHit, dag: string, pand: string): Pick<Uitkomst, "entry" | "ernaast"> {
  const own = all.filter((p) => p.after.document === self.document);
  const mine = entryOf([...own], own.length === all.length, self, dag, pand);
  const whole = mine && mine.soort !== "onduidelijk" ? null : entryOf([...all], false, self, dag, pand);
  // with an area that is not known, the sums cannot make all of them clearer than the own ones
  if (whole && (!mine || (whole.soort !== "onduidelijk" && tallyOf(all).measured))) return { entry: whole, ernaast: [] };
  return { entry: mine, ernaast: mine ? all.filter((p) => p.after.document !== self.document).map((p) => p.after.id) : [] };
}

/**
 * What the lists of the panden on `dag` and the day before say about `objectId`. Touched are the objects with a version
 * that begins that day. A neighbour with a new version that says nothing must not hide a split.
 */
export function classify(objectId: string, dag: string, pand: string, after: readonly ObjectHit[], before: readonly ObjectHit[]): Uitkomst {
  const self = after.find((o) => o.id === objectId);
  if (!self) return { entry: null, reden: "ontbreekt", gepland: [], ernaast: [] };
  const gepland = plannedBeside(self, after);
  const earlier = new Map(before.map((o) => [o.id, o]));
  const touched = after.filter((o) => o.begin === dag && isThere(earlier.get(o.id), o));
  if (!touched.some((o) => o.id !== objectId)) return { entry: null, reden: "alleen", gepland, ernaast: [] };
  const found = chosen(partsOf(touched, earlier), self, dag, pand);
  return { ...found, ...(found.entry ? {} : { reden: "geen" as const }), gepland };
}

const CUT: Uitkomst = { entry: null, reden: "onvolledig", gepland: [], ernaast: [] };

/** The objects of all these panden on a day, each once. */
const listOn = Effect.fn("kadaster.listOn")(function* (panden: readonly string[], dag: string) {
  const lists = yield* Effect.forEach(panden, (pand) => objectsOfPand(pand, dag), { concurrency: MAX_LISTS });
  const byId = new Map(lists.flatMap((l) => l.objecten).map((o) => [o.id, o]));
  return { objecten: [...byId.values()], compleet: lists.every((l) => l.compleet) };
});

/** The lists of one candidate day, the day before only when another object began something that day. */
export const changesOn = Effect.fn("kadaster.changesOn")(function* (objectId: string, { dag, panden, meer }: Kandidaat) {
  const pand = panden.join(", ");
  const after = yield* listOn(panden, dag);
  // two lists that are cut are cut at different places
  if (!after.compleet) return { dag, pand, ...CUT };
  const compare = after.objecten.some((o) => o.id === objectId) && after.objecten.some((o) => o.id !== objectId && o.begin === dag);
  const before = compare ? yield* listOn(panden, addDays(dag, -1)) : { objecten: [], compleet: true };
  if (!before.compleet) return { dag, pand, ...CUT };
  const found = classify(objectId, dag, pand, after.objecten, before.objecten);
  // what is in a pand that was not read can make it another change
  return { dag, pand, ...found, ...(meer && found.entry ? { entry: { ...found.entry, zeker: false } } : {}) };
});
