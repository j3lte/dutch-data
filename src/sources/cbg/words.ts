/**
 * How names are compared: regardless of case and accents, by whole numbers and by the start of words. "1 mg" is not
 * found in "0,1 mg" or "1,34 mg", "codeine" not in "DIHYDROCODEINE". An amount per ml, dose, hour or gram is another
 * strength than the amount alone: the slash stays as "per". A percentage is a unit of its own, and IE, IU, I.E., E
 * and eenheden are one unit.
 */
import { norm } from "../../lib/text.ts";

const E_NUMBER = /\be[ -]?(?=\d{3})/g;
/** µg, μg and mcg are one unit; without this "µg" would read as "g". */
const MICROGRAM = /(?<![a-z])(?:[\u00b5\u03bc]g|mcg)(?![a-z])/g;
const PER = /(?<=[a-z%])\s*\/\s*(?=(?:\d[\d.,]*\s*)?(?:ml|g|l|dosis|uur|u|h|verstuiving|puff|inhalatie|inhalation|druppel|spray|vial|flacon|ampul)(?![a-z]))/g;
/** "500/65 mg", "50/5 mg per ml": numbers of a combination that share the unit after the last one, and what it is per. */
const SHARED_UNIT = /(?<![a-z\d.,/])((?:\d+(?:\.\d+)*\s*\/\s*)+)(\d+(?:\.\d+)*)\s*(mg|g|microgram|nanogram|mmol|mol|ml|ie|kbq|mbq|gbq|%)(?![a-z])((?: per (?:\d+(?:\.\d+)*\s*)?[a-z]+)?)/g;
const PERCENT = /(?<=\d\s*)(?:pct|procent)(?![a-z])/g;
/** "1 000 mg" and "1 800 mg": thousands written apart. */
const SPACED_THOUSANDS = /(?<![\d.,])([1-9]\d{0,2})((?:[ \u00a0]000)+)(?![\d.,])|(?<![a-z\d.,])(\d)[ \u00a0](\d{3})(?=\s*(?:mg|g|microgram|ie)(?![a-z]))/g;
/** "20,000 IU" is 20000: before IE only, a comma before mg is a decimal one. */
const COMMA_THOUSANDS = /(?<![\d.,])([1-9]\d{0,2}),(000)(?=\s*ie(?![a-z]))/g;
const INTERNATIONAL_UNITS = /(?<![a-z])(?:i\.[eu]\.|iu(?![a-z])|(?:internationale\s+)?eenhe(?:den|id)(?![a-z]))/g;
/** "100U/ml"; after a slash "24 u" is a number of hours. */
const U_UNIT = /(?<=(?<![a-z\d.,/])(?<!\/\s)\d+(?:[.,]\d+)*\s*)u(?![a-z\d])/g;
const MICROGRAMS = /(?<![a-z])microgram(?:s|men)(?![a-z])/g;
/** "100 E/ml"; "D3 E" and "E 171" are no amounts. */
const E_UNIT = /(?<=(?<![a-z\d])\d+(?:[.,]\d+)*\s*)e(?![a-z\d]|[ -]?\d{3})/g;
const LONG_UNIT = /(?<=\d\s*)(milli)?gram(?:men)?(?![a-z])/g;
/** "25.000" is 25000: the Dutch thousands separator. */
const THOUSANDS = /(?<![\d.,])([1-9]\d{0,2})\.(\d{3})(?![\d.,])/g;
const LEADING_POINT = /(^|[\s(])[.,](?=\d)/g;
const DECIMAL_COMMA = /(\d),(?=\d)/g;
const TRAILING_ZEROS = /(\d+)\.(\d*?)0+(?![\d.])/g;
/** A code or E number (letters then digits) stays whole; "500mg" is a number and a unit. */
const WORD = /[a-z]+\d[a-z0-9]*|\d+(?:\.\d+)*|[a-z]+|%/g;
const DIGIT = /\d/;

function sameUnits(s: string): string {
  return s
    .replace(MICROGRAM, "microgram")
    .replace(MICROGRAMS, "microgram")
    .replace(INTERNATIONAL_UNITS, "ie")
    .replace(E_UNIT, "ie")
    .replace(U_UNIT, "ie")
    .replace(LONG_UNIT, (_, milli: string | undefined) => (milli ? "mg" : "g"))
    .replace(PERCENT, "%")
    .replace(SPACED_THOUSANDS, (match: string) => match.replace(/\D/g, ""))
    .replace(COMMA_THOUSANDS, "$1$2");
}

export function words(s: string): string[] {
  const units = sameUnits(norm(s)).replace(PER, " per ");
  const numbers = units.replace(THOUSANDS, "$1$2").replace(LEADING_POINT, "$10.").replace(DECIMAL_COMMA, "$1.");
  const trimmed = numbers.replace(TRAILING_ZEROS, (_, whole: string, part: string) => (part ? `${whole}.${part}` : whole));
  const each = trimmed.replace(SHARED_UNIT, (_, firsts: string, last: string, unit: string, per: string) =>
    [...firsts.split("/").slice(0, -1), last].map((number) => `${number.trim()} ${unit}${per}`).join(" "),
  );
  return each.replace(E_NUMBER, "e").match(WORD) ?? [];
}

const UNITS = new Set(["mg", "g", "microgram", "nanogram", "mmol", "mol", "ml", "l", "ie", "kbq", "mbq", "gbq", "%"]);
const NUMBER = /^\d+(?:\.\d+)*$/;

/** An amount asked for: number and unit, and whether it is per something. */
export interface Amount {
  text: string;
  per: boolean;
}

export function amounts(asked: readonly string[]): Amount[] {
  const out: Amount[] = [];
  asked.forEach((unit, i) => {
    const number = asked[i - 1];
    if (number !== undefined && UNITS.has(unit) && DIGIT.test(number) && asked[i - 2] !== "per") out.push({ text: `${number} ${unit}`, per: asked[i + 1] === "per" });
  });
  return out;
}

/** The words that are not part of a strength; "b12" is one of them. */
export function withoutAmounts(asked: readonly string[]): string[] {
  return asked.filter((w, i) => !(NUMBER.test(w) || w === "per" || w === "%" || (UNITS.has(w) && (DIGIT.test(asked[i - 1] ?? "") || asked[i - 1] === "per"))));
}

/** The name writes this amount the way it was asked: per something, or on its own. */
export function writes(hay: string, amount: Amount): boolean {
  const [, ...after] = hay.split(` ${amount.text} `);
  return after.some((rest) => rest.startsWith("per ") === amount.per);
}

/** The name has this amount only in the other way: "1 mg/ml" for "1 mg". */
export function clashes(hay: string, amount: Amount): boolean {
  return hay.includes(` ${amount.text} `) && !writes(hay, amount);
}

/** A number as a name writes it, thousands apart included: never only its last part. */
const AMOUNT = /(?:(?<![a-z\d.,])\d{1,2}[ \u00a0](?=\d{3}(?!\d))(?!100[ \u00a0]*ie\/))?\d+(?:[.,]\d+|[ \u00a0]000(?!\d))*/.source;
/** "100/25 mg": both numbers carry the unit. */
const FIRST_OF_TWO = /(?:(?<![a-z\d.,])\d+(?:[.,]\d+)*\s*\/\s*)*/.source;
const UNIT = /(?:%|(?:milligram|mg|micrograms?|microgrammen|microgam|microliter|mcg|[\u00b5\u03bc]g|nanogram|gram|g|mmol|mol|ml|kbq|mbq|gbq|i\.[eu]\.|ie|iu|u|internationale eenhe(?:den|id)|eenheden|e)(?![a-z]))/.source;
/** After a slash a unit, or a word such as "dosis". */
const PER_UNIT = `(?:\\s*\\/\\s*(?:${AMOUNT}\\s*)?(?:${UNIT}|[a-z\\u00b5\\u03bc]+))*`;
const WRITTEN = new RegExp(`${FIRST_OF_TWO}${AMOUNT}\\s*(?:miljoen\\s+)?${UNIT}${PER_UNIT}`, "gi");

/** The strength as the name writes it; null when it names none. */
export function strengthOf(name: string): string | null {
  return name.match(WRITTEN)?.join(" + ") ?? null;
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
