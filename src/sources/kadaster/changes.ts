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
const MAX_OBJECTS = 20;
const MAX_PLANNED = 5;

const REASONS = ["ingetrokken", "in gebruik genomen", "oppervlakte"] as const;

export interface Kandidaat {
  dag: string;
  pand: string;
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
  pand: string;
  objecten: WijzigingObject[];
  /** How many objects are left out. */
  meer?: number;
}

export interface Uitkomst {
  entry: Wijziging | null;
  /** Without an entry: nothing else began that day, what did is no such change, or a list was cut. */
  reden?: "alleen" | "geen" | "onvolledig";
  /** For a withdrawn object: the planned objects in the building that day. */
  gepland: string[];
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
  const pand = row.facts.panden[0] ?? previous?.facts.panden[0];
  const reden = REASONS[rank];
  if (reden === undefined || pand === undefined || row.vanaf === null || row.vanaf > today) return undefined;
  return { dag: row.vanaf, pand, reden, rank };
}

/** The days worth a look: withdrawn before taken into use before a new area, then the newest. */
export function candidateDays(rows: readonly Row<ObjectFacts>[], today: string): { dagen: Kandidaat[]; meer: number } {
  const found = rows.flatMap((row, i) => candidateOf(row, rows[i - 1], today) ?? []);
  found.sort((a, b) => a.rank - b.rank || b.dag.localeCompare(a.dag));
  const byDay = new Map<string, Kandidaat>();
  for (const { dag, pand, reden } of found) if (!byDay.has(dag)) byDay.set(dag, { dag, pand, reden });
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
  /** m2 the shrunk objects lost. */
  loss: number;
  startedArea: number;
  /** Every new object has a measured area. */
  measured: boolean;
}

function tallyOf(parts: readonly Part[]): Tally {
  const t: Tally = { ended: 0, started: 0, shrunk: 0, grown: 0, gain: 0, loss: 0, startedArea: 0, measured: true };
  for (const { role, before, after } of parts) {
    t[role]++;
    const now = after.facts.oppervlakteM2;
    const was = before?.facts.oppervlakteM2 ?? 0;
    if (role === "started") {
      if (isPlaceholderArea(now)) t.measured = false;
      else t.startedArea += now as number;
    }
    if (role === "shrunk") t.loss += was - (now as number);
    if (role === "grown") t.gain += (now as number) - was;
  }
  t.gain += t.startedArea;
  return t;
}

function isSplit(t: Tally): boolean {
  if (t.grown) return false;
  if (t.ended === 1) return t.shrunk === 0 && t.started >= 2;
  const aboutLost = t.measured && t.startedArea >= 0.5 * t.loss && t.startedArea <= 1.5 * t.loss;
  return t.ended === 0 && t.shrunk === 1 && t.started >= 1 && aboutLost;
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
  return t.shrunk > 0 && t.gain > 0 && t.gain <= 3 * t.loss;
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

function entryOf(parts: Part[], certain: boolean, self: ObjectHit, dag: string, pand: string): Wijziging | null {
  const soort = KINDS.find(([, is]) => is(tallyOf(parts)))?.[0];
  if (!soort) return null;
  parts.sort((a, b) => ORDER.indexOf(a.role) - ORDER.indexOf(b.role));
  const meer = parts.length - MAX_OBJECTS;
  const objecten = parts.slice(0, MAX_OBJECTS).map(rowFor);
  return { datum: dag, soort, zeker: certain && soort !== "onduidelijk", document: self.document, pand, objecten, ...(meer > 0 ? { meer } : {}) };
}

function isThere(before: ObjectHit | undefined, after: ObjectHit): boolean {
  return !NEVER_THERE.has(after.facts.status) && !NEVER_THERE.has(before?.facts.status ?? "");
}

function plannedBeside(self: ObjectHit | undefined, after: readonly ObjectHit[]): string[] {
  if (!self || !WITHDRAWN.has(self.facts.status)) return [];
  return after.filter((o) => o.id !== self.id && o.facts.status === PLANNED).slice(0, MAX_PLANNED).map((o) => o.id);
}

/**
 * What the lists of `pand` on `dag` and the day before say about `objectId`. Touched are the objects with a version
 * that begins that day: those under the object's own document, or when it is alone under it, all of them (never
 * certain).
 */
export function classify(objectId: string, dag: string, pand: string, after: readonly ObjectHit[], before: readonly ObjectHit[]): Uitkomst {
  const self = after.find((o) => o.id === objectId);
  const gepland = plannedBeside(self, after);
  const earlier = new Map(before.map((o) => [o.id, o]));
  const touched = after.filter((o) => o.begin === dag && isThere(earlier.get(o.id), o));
  if (!self || !touched.some((o) => o.id !== objectId)) return { entry: null, reden: "alleen", gepland };
  const ownDocument = touched.filter((o) => o.document === self.document);
  const certain = ownDocument.some((o) => o.id !== objectId);
  const parts = (certain ? ownDocument : touched).flatMap((o): Part[] => {
    const was = earlier.get(o.id);
    const role = roleOf(was, o);
    return role ? [{ role, before: was, after: o }] : [];
  });
  const entry = entryOf(parts, certain, self, dag, pand);
  return entry ? { entry, gepland } : { entry, reden: "geen", gepland };
}

const CUT: Uitkomst = { entry: null, reden: "onvolledig", gepland: [] };

/** The lists of one candidate day, the day before only when another object began something that day. */
export const changesOn = Effect.fn("kadaster.changesOn")(function* (objectId: string, { dag, pand }: Kandidaat) {
  const after = yield* objectsOfPand(pand, dag);
  // two lists that are cut are cut at different places
  if (!after.compleet) return { dag, pand, ...CUT };
  const others = after.objecten.some((o) => o.id !== objectId && o.begin === dag);
  const before = others ? yield* objectsOfPand(pand, addDays(dag, -1)) : { objecten: [], compleet: true };
  if (!before.compleet) return { dag, pand, ...CUT };
  return { dag, pand, ...classify(objectId, dag, pand, after.objecten, before.objecten) };
});
