/**
 * How names are compared: regardless of case and accents, by whole numbers and by the start of words. "1 mg" is not
 * found in "0,1 mg" or "1,34 mg", "codeine" not in "DIHYDROCODEINE".
 */
import { norm } from "../../lib/text.ts";

const E_NUMBER = /\be[ -]?(?=\d{3})/g;
const DECIMAL_COMMA = /(\d),(?=\d)/g;
/** A code or E number (letters then digits) stays whole; "500mg" is a number and a unit. */
const WORD = /[a-z]+\d[a-z0-9]*|\d+(?:\.\d+)*|[a-z]+/g;
const DIGIT = /\d/;

export function words(s: string): string[] {
  return norm(s).replace(DECIMAL_COMMA, "$1.").replace(E_NUMBER, "e").match(WORD) ?? [];
}

/** The words of a name between spaces, for `has`. */
export function haystack(s: string): string {
  return ` ${words(s).join(" ")} `;
}

/** A word with a digit matches whole, another one the start of a word. */
export function has(hay: string, word: string): boolean {
  return hay.includes(DIGIT.test(word) ? ` ${word} ` : ` ${word}`);
}

/** Every one of `wanted` in one name. */
export function hasAll(hay: string, wanted: readonly string[]): boolean {
  return wanted.every((w) => has(hay, w));
}
