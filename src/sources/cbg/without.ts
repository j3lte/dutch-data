/**
 * "Without X" and "with X", over the excipients and the active substances. A row is "not listed" only when its
 * excipients are filled in and no name in it is, or may be, X: for somebody with an allergy a wrong "without" is worse
 * than a missing one. What is left out is counted per reason.
 */
import { closest } from "../../lib/closest.ts";
import { inputError, type ToolInputError } from "../../core/errors.ts";
import { ingredient, match, SUPPORTED, type Matched } from "./excipients.ts";
import type { Register } from "./file.ts";
import { vocabulary } from "./filters.ts";
import { homeopathic } from "./answer.ts";

const GELATINES: ReadonlySet<string> = new Set(["gelatine", "varkensgelatine", "rundergelatine"]);
/** What a capsule shell is made of: a capsule that lists none of these does not say what it is in. */
const SHELL = /GELATIN|HYPROMELLOSE|PULLULAN|CARRAGE/i;
const NO_SHELL: readonly [string, string] = ["capsule shell", "the capsule shell is not listed"];
const HOMEOPATHIC: readonly [string, string] = ["homeopathic product", "homeopathic product: mother tinctures and dilutions are made with ethanol"];

/** Ingredients named per answer; the counts stay complete. */
const MAX_NAMED = 15;

export interface Named {
  naam: string;
  aantal: number;
  reden: string;
}

/** Rows that may or may not have a term, and by which names. */
export interface UnclearRows {
  rows: number[];
  /** The unclear names of each row. */
  door: Map<number, string[]>;
  ingredienten: Named[];
  /** How many names there are in all: `ingredienten` holds the most frequent ones. */
  namen: number;
}

/** A term in the two name lists of the register. */
export interface Term {
  term: string;
  als: string | undefined;
  hulp: Matched;
  stof: Matched;
}

export interface Without {
  /** Rows where none of the terms is listed or may be. */
  rows: number[];
  /** The excipient names that took a row out. */
  hulpstoffen: string[];
  bevatHet: number;
  onduidelijk: UnclearRows;
  /** Rows with no excipients filled in: nobody can say they are without. */
  nietIngevuld: number;
}

function both(reg: Register, term: string): Term {
  const hulp = match(term, reg.dict.hulp, "hulp");
  return { term, als: hulp.als, hulp, stof: match(term, reg.dict.stof, "stof") };
}

/** The terms of zonder: only supported ingredients, since a text search cannot show that something is absent. */
export function zonderTerms(reg: Register, asked: readonly string[]): Term[] | ToolInputError {
  const other = asked.filter((t) => !ingredient(t));
  if (other.length === 0) return asked.map((t) => both(reg, t));
  return inputError(
    `zonder cannot answer for "${other.join('", "')}".`,
    `Supported: ${SUPPORTED.join(", ")}. For anything else only the leaflet (bijsluiter, see cbg_medicine) or a pharmacist can say; bevat finds the names that hold a text.`,
  );
}

/** The terms of bevat: an unsupported one that no name holds is refused, never ignored. */
export function bevatTerms(reg: Register, asked: readonly string[]): Term[] | ToolInputError {
  const out: Term[] = [];
  for (const term of asked) {
    const found = both(reg, term);
    if (found.als === undefined && found.hulp.ids.size === 0 && found.stof.ids.size === 0) {
      const near = closest(term, vocabulary(reg.dict.hulp));
      return inputError(`No excipient or substance in the register matches "${term}".`, `${near.length ? `Did you mean ${near.join(", ")}? ` : ""}Excipients are listed by their Dutch substance names, e.g. lactose, gelatine, povidon, E102.`);
    }
    out.push(found);
  }
  return out;
}

interface Names {
  hulp: ReadonlyMap<number, string>;
  stof: ReadonlyMap<number, string>;
}

function reasons(terms: readonly Term[]): Names {
  return { hulp: new Map(terms.flatMap((t) => [...t.hulp.unclear])), stof: new Map(terms.flatMap((t) => [...t.stof.unclear])) };
}

/** A capsule with excipients of which none is a shell material, asked about gelatine. */
function bareCapsule(reg: Register, row: number, terms: readonly Term[]): boolean {
  if (!terms.some((t) => GELATINES.has(t.als ?? ""))) return false;
  const hulp = reg.hulp[row];
  if (!hulp || !/capsule/i.test(reg.dict.vorm[reg.vorm[row] as number] ?? "")) return false;
  return !hulp.some((id) => SHELL.test(reg.dict.hulp[id] as string));
}

/** A homeopathic product asked about alcohol: its names are plant names, which say nothing of the ethanol. */
function homeopathicAlcohol(reg: Register, row: number, terms: readonly Term[]): boolean {
  return homeopathic(reg, row).homeopathisch === true && terms.some((t) => t.als === "alcohol");
}

/** What can make a row unclear besides its names. */
function byProduct(reg: Register, row: number, terms: readonly Term[]): (readonly [string, string])[] {
  return [...(bareCapsule(reg, row, terms) ? [NO_SHELL] : []), ...(homeopathicAlcohol(reg, row, terms) ? [HOMEOPATHIC] : [])];
}

/** Collects the rows with an unclear name and counts each name. */
function collector(reg: Register, why: Names, terms: readonly Term[]) {
  const rows: number[] = [];
  const door = new Map<number, string[]>();
  const counts = new Map<string, Named>();
  function found(row: number): (readonly [string, string])[] {
    const of = (list: "hulp" | "stof") => (reg[list][row] ?? []).flatMap((id): [string, string][] => (why[list].has(id) ? [[reg.dict[list][id] as string, why[list].get(id) as string]] : []));
    return [...of("hulp"), ...of("stof"), ...byProduct(reg, row, terms)];
  }
  return {
    /** True when the row has an unclear name: it is taken in. */
    take(row: number): boolean {
      const names = new Map(found(row));
      if (names.size === 0) return false;
      rows.push(row);
      door.set(row, [...names.keys()]);
      for (const [naam, reden] of names) counts.set(naam, { naam, aantal: (counts.get(naam)?.aantal ?? 0) + 1, reden });
      return true;
    },
    done(): UnclearRows {
      const all = [...counts.values()].sort((a, b) => b.aantal - a.aantal);
      return { rows, door, ingredienten: all.slice(0, MAX_NAMED), namen: all.length };
    },
  };
}

const sorted = (reg: Register, ids: ReadonlySet<number>) => [...ids].map((id) => reg.dict.hulp[id] as string).sort();

/** Split the matching rows into those where no term is listed and those that cannot be said to be so. */
export function without(reg: Register, rows: readonly number[], terms: readonly Term[]): Without {
  const excluded = { hulp: new Set(terms.flatMap((t) => [...t.hulp.ids])), stof: new Set(terms.flatMap((t) => [...t.stof.ids])) };
  const unclear = collector(reg, reasons(terms), terms);
  const used = new Set<number>();
  const out = { rows: [] as number[], bevatHet: 0, nietIngevuld: 0 };
  for (const row of rows) {
    const hulp = reg.hulp[row];
    const hits = hulp?.filter((id) => excluded.hulp.has(id)) ?? [];
    for (const id of hits) used.add(id);
    if (hits.length > 0 || reg.stof[row]?.some((id) => excluded.stof.has(id))) out.bevatHet++;
    else if (!hulp) out.nietIngevuld++;
    else if (!unclear.take(row)) out.rows.push(row);
  }
  return { ...out, hulpstoffen: sorted(reg, used), onduidelijk: unclear.done() };
}

/** Does the row hold the term, as far as `set` of each name list says? */
function holds(reg: Register, row: number, t: Term, set: (m: Matched) => { has(id: number): boolean }): boolean {
  return (reg.hulp[row]?.some((id) => set(t.hulp).has(id)) ?? false) || (reg.stof[row]?.some((id) => set(t.stof).has(id)) ?? false);
}

/** Rows with every term, and those that miss one only as far as the names say. */
export function withAll(reg: Register, rows: readonly number[], terms: readonly Term[]): { rows: number[]; hulpstoffen: string[]; misschien: UnclearRows } {
  const maybe = collector(reg, reasons(terms), terms);
  const used = new Set<number>();
  const out: number[] = [];
  for (const row of rows) {
    if (terms.every((t) => holds(reg, row, t, (m) => m.ids))) {
      out.push(row);
      for (const id of reg.hulp[row] ?? []) if (terms.some((t) => t.hulp.ids.has(id))) used.add(id);
    } else if (terms.every((t) => holds(reg, row, t, (m) => m.ids) || holds(reg, row, t, (m) => m.unclear) || bareCapsule(reg, row, [t]))) {
      maybe.take(row);
    }
  }
  return { rows: out, hulpstoffen: sorted(reg, used), misschien: maybe.done() };
}
