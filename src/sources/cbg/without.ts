/**
 * "Without X" and "with X". A row is without only when its excipients are filled in and none of them is, or may be, X:
 * for somebody with an allergy a wrong "without" is worse than a missing one. What is left out is counted per reason.
 */
import { closest } from "../../lib/closest.ts";
import { inputError, type ToolInputError } from "../../core/errors.ts";
import { isKnown, match, type Matched } from "./excipients.ts";
import type { Register } from "./file.ts";
import { vocabulary } from "./filters.ts";

/** Ingredients named per answer; the count stays complete. */
const MAX_NAMED = 15;

export interface Ingredient {
  naam: string;
  aantal: number;
  reden: string;
}

/** Rows that may or may not have a term, and by which names. */
export interface UnclearRows {
  rows: number[];
  /** The unclear names of each row. */
  door: Map<number, string[]>;
  ingredienten: Ingredient[];
}

export interface Without {
  /** Rows that are without every term. */
  rows: number[];
  /** The excipient names that took a row out. */
  hulpstoffen: string[];
  bevatHet: number;
  onduidelijk: UnclearRows;
  /** Rows with no excipients filled in: nobody can say they are without. */
  nietIngevuld: number;
}

/** The excipient names each term stands for; a term the register has nothing for is refused, never ignored. */
export function excipientTerms(reg: Register, terms: readonly string[]): Matched[] | ToolInputError {
  const out: Matched[] = [];
  for (const term of terms) {
    const found = match(term, reg.dict.hulp);
    if (found.ids.size === 0 && found.unclear.size === 0 && !isKnown(term)) {
      const near = closest(term, vocabulary(reg.dict.hulp));
      return inputError(`No excipient in the register matches "${term}".`, `${near.length ? `Did you mean ${near.join(", ")}? ` : ""}Excipients are listed by their Dutch substance names, e.g. lactose, gluten, soja, gelatine, aspartaam, E102.`);
    }
    out.push(found);
  }
  return out;
}

function reasons(terms: readonly Matched[]): Map<number, string> {
  return new Map(terms.flatMap((t) => [...t.unclear]));
}

/** Collects the rows with an unclear name and counts each name. */
function collector(reg: Register, why: ReadonlyMap<number, string>) {
  const rows: number[] = [];
  const door = new Map<number, string[]>();
  const counts = new Map<number, number>();
  return {
    /** True when the row has an unclear name: it is taken in. */
    take(row: number): boolean {
      const ids = reg.hulp[row]?.filter((id) => why.has(id)) ?? [];
      if (ids.length === 0) return false;
      rows.push(row);
      door.set(row, ids.map((id) => reg.dict.hulp[id] as string));
      for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
      return true;
    },
    done(): UnclearRows {
      const ingredienten = [...counts]
        .sort((a, b) => b[1] - a[1])
        .slice(0, MAX_NAMED)
        .map(([id, aantal]) => ({ naam: reg.dict.hulp[id] as string, aantal, reden: why.get(id) as string }));
      return { rows, door, ingredienten };
    },
  };
}

/** The substance names that are, or may be, one of the terms: what is asked away may also be the active substance. */
function substanceHits(reg: Register, terms: readonly Matched[]): Set<number> {
  const out = new Set<number>();
  for (const t of terms) for (const id of match(t.term, reg.dict.stof).ids) out.add(id);
  return out;
}

/** Split the matching rows into those that are without all terms and those that cannot be said to be. */
export function without(reg: Register, rows: readonly number[], terms: readonly Matched[]): Without {
  const excluded = new Set(terms.flatMap((m) => [...m.ids]));
  const substances = substanceHits(reg, terms);
  const unclear = collector(reg, reasons(terms));
  const used = new Set<number>();
  const out = { rows: [] as number[], bevatHet: 0, nietIngevuld: 0 };
  for (const row of rows) {
    const hulp = reg.hulp[row];
    const hits = hulp?.filter((id) => excluded.has(id)) ?? [];
    for (const id of hits) used.add(id);
    if (hits.length > 0 || reg.stof[row]?.some((id) => substances.has(id))) out.bevatHet++;
    else if (!hulp) out.nietIngevuld++;
    else if (!unclear.take(row)) out.rows.push(row);
  }
  return { ...out, hulpstoffen: [...used].map((id) => reg.dict.hulp[id] as string).sort(), onduidelijk: unclear.done() };
}

/** Rows with every term, and those that miss one only as far as the names say. */
export function withAll(reg: Register, rows: readonly number[], terms: readonly Matched[]): { rows: number[]; hulpstoffen: string[]; misschien: UnclearRows } {
  const maybe = collector(reg, reasons(terms));
  const used = new Set<number>();
  const out: number[] = [];
  for (const row of rows) {
    const hulp = reg.hulp[row] ?? [];
    const has = terms.map((t) => hulp.filter((id) => t.ids.has(id)));
    if (has.every((ids) => ids.length > 0)) {
      out.push(row);
      for (const id of has.flat()) used.add(id);
    } else if (terms.every((t) => hulp.some((id) => t.ids.has(id) || t.unclear.has(id)))) {
      maybe.take(row);
    }
  }
  return { rows: out, hulpstoffen: [...used].map((id) => reg.dict.hulp[id] as string).sort(), misschien: maybe.done() };
}
