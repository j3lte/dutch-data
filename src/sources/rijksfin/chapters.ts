/** Hoofdstukken (ministries and funds) by code or name. */
import { inputError, type ToolInputError } from "../../core/errors.ts";
import { norm } from "../../lib/text.ts";
import type { BudgetRow } from "./budget-data.ts";

export interface Chapter {
  code: string;
  naam: string;
}

/** Roman numerals with an optional letter (IIA, IXB) or one letter (A, B, K): how the budget codes its hoofdstukken. */
const CODE = /^(?:[IVXL]+[A-Z]?|[A-Z])$/i;
const MAX_LISTED = 40;

export function isChapterCode(s: string): boolean {
  return CODE.test(s.trim());
}

/** The distinct hoofdstukken of some rows, in order of appearance. */
export function chaptersOf(rows: readonly BudgetRow[]): Chapter[] {
  const seen = new Map<string, Chapter>();
  for (const r of rows) if (!seen.has(r.hoofdstukNr)) seen.set(r.hoofdstukNr, { code: r.hoofdstukNr, naam: r.hoofdstuk });
  return [...seen.values()];
}

function listed(chapters: readonly Chapter[]): string {
  return chapters.slice(0, MAX_LISTED).map((c) => `${c.code}: ${c.naam}`).join("; ");
}

/**
 * A hoofdstuk from a name or part of one ("Defensie", "Binnenlandse Zaken"): an exact name wins, else one name that
 * contains the words; several or none is an input error listing `code: naam`. Throws ToolInputError (run through fromPure).
 */
export function resolveChapterName(input: string, chapters: readonly Chapter[]): Chapter {
  const q = norm(input);
  const exact = chapters.filter((c) => norm(c.naam) === q);
  if (exact.length === 1) return exact[0] as Chapter;
  const part = chapters.filter((c) => norm(c.naam).includes(q));
  if (part.length === 1) return part[0] as Chapter;
  const failed: ToolInputError = part.length > 1
    ? inputError(`"${input}" matches ${part.length} hoofdstukken`, `Use the code: ${listed(part)}`)
    : inputError(`no hoofdstuk matches "${input}"`, `Hoofdstukken: ${listed(chapters)}`);
  throw failed;
}
