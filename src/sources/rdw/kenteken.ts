/** Kenteken (licence plate) input: RDW stores plates uppercase without dashes, and matching is exact and case-sensitive. */
import { inputError } from "../../core/errors.ts";

const PLATE = /^[A-Z0-9]{1,8}$/;
/** Whitespace, dots, hyphens and the unicode dashes (‐ to ―) that word processors and phones substitute. */
const SEPARATORS = /[\s.\-\u2010-\u2015]/g;

/** A plate as RDW stores it: `gtz-35-h` → `GTZ35H`. Throws ToolInputError for anything else (wildcards included). */
export function normaliseKenteken(raw: string): string {
  const k = raw.replace(SEPARATORS, "").toUpperCase();
  if (!PLATE.test(k)) {
    throw inputError(`"${raw}" is not a kenteken`, "Give the full plate, e.g. GTZ-35-H (letters, digits, dashes). Wildcards and partial plates are not supported.");
  }
  return k;
}

/** Plates normalised, duplicates removed, first-seen order. */
export function normaliseKentekens(raw: readonly string[]): string[] {
  return [...new Set(raw.map(normaliseKenteken))];
}
