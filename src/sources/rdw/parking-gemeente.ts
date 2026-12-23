/** rdw_parking: the area managers (gemeenten, provincies, garage operators) and the gemeente name → areamanagerid step. */
import { inputError } from "../../core/errors.ts";
import { closest, fold } from "../../lib/closest.ts";
import { base, escapeRegExp, norm } from "../../lib/text.ts";
import type { Row } from "./client.ts";

/** An area manager as RDW lists it; dates are the stored `YYYYMMDD` strings (`29991231` = open). */
export interface Beheerder {
  id: string;
  naam: string;
  start: string;
  end: string;
}

function text(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

export function beheerderRows(rows: readonly Row[]): Beheerder[] {
  const out: Beheerder[] = [];
  for (const r of rows) {
    const id = text(r.areamanagerid);
    const naam = text(r.areamanagerdesc);
    if (id && naam) out.push({ id, naam, start: text(r.startdateareamanagerid), end: text(r.enddateareamanagerid) });
  }
  return out;
}

/** The entry that applies on `today` (`YYYYMMDD`): one whose period contains it, else the one that ended last. */
export function better(a: Beheerder, b: Beheerder, today: string): Beheerder {
  const aOpen = a.end >= today && a.start <= today;
  const bOpen = b.end >= today && b.start <= today;
  if (aOpen !== bOpen) return aOpen ? a : b;
  return a.end >= b.end ? a : b;
}

/** One entry per areamanagerid (the same id can be listed for several periods). */
export function byId(list: readonly Beheerder[], today: string): Map<string, Beheerder> {
  const m = new Map<string, Beheerder>();
  for (const b of list) {
    const cur = m.get(b.id);
    m.set(b.id, cur ? better(cur, b, today) : b);
  }
  return m;
}

const NUMERIC = /^\d+$/;

function candidates(input: string, ids: ReadonlyMap<string, Beheerder>): Beheerder[] {
  if (NUMERIC.test(input)) {
    const b = ids.get(input);
    return b ? [b] : [];
  }
  const want = fold(input);
  return want === "" ? [] : [...ids.values()].filter((b) => fold(b.naam) === want);
}

/** A gemeente name (case, diacritics and punctuation ignored) or numeric areamanagerid → its manager. */
export function resolveGemeente(input: string, list: readonly Beheerder[], today: string): Beheerder {
  const ids = byId(list, today);
  const found = candidates(input.trim(), ids);
  const [first, ...rest] = found;
  if (!first) {
    const near = closest(input, [...new Set(list.map((b) => b.naam))]);
    throw inputError(`no area manager "${input}" in the RDW parking data`, near.length > 0 ? `Did you mean: ${near.join(", ")}?` : "Give the gemeente name as in the RDW list (e.g. Utrecht) or its numeric areamanagerid.");
  }
  return rest.reduce((a, b) => better(a, b, today), first);
}

/** RDW numbers gemeenten below 2060; garage operators, companies and others from 2060, provinces from 3000. */
export const EERSTE_OVERIGE_ID = 2060;
const EERSTE_PROVINCIE_ID = 3000;

export function isGemeente(id: string): boolean {
  return Number(id) < EERSTE_OVERIGE_ID;
}

/**
 * The other managers that carry the gemeente's name as a whole word ("Parkeren Amersfoort BV"): some municipal garages
 * sit under a municipal company. No aliases for the manager's name: "Rotterdam The Hague Airport" is not of
 * 's-Gravenhage. None for an input that is no gemeente.
 */
export function relatedManagers(gemeente: Beheerder, list: readonly Beheerder[], today: string): Beheerder[] {
  if (!isGemeente(gemeente.id)) return [];
  const name = new RegExp(`(?<![a-z0-9])${escapeRegExp(base(gemeente.naam))}(?![a-z0-9])`);
  return [...byId(list, today).values()].filter((b) => {
    const id = Number(b.id);
    return id >= EERSTE_OVERIGE_ID && id < EERSTE_PROVINCIE_ID && name.test(norm(b.naam));
  });
}
