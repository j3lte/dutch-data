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

const LETTER_AFTER_NUMERAL = /^([IVXL]+)[A-HJKM-UWYZ]$/;

/** The hoofdstukken with the same roman numeral: Financiën is IX in most tables, IXA and IXB in the OWB of 2025. */
export function relatedChapters(code: string, chapters: readonly Chapter[]): Chapter[] {
  const base = (c: string): string => c.replace(LETTER_AFTER_NUMERAL, "$1");
  return chapters.filter((c) => base(c.code) === base(code));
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
