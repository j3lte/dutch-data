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
const PERCENT = /(?<=\d\s*)(?:pct|procent)(?![a-z])/g;
/** "1 000 mg": thousands written apart, before a unit. */
const SPACED_THOUSANDS = /(?<![\d.,])([1-9]\d{0,2})((?:[ \u00a0]000)+)(?![\d.,])/g;
const INTERNATIONAL_UNITS = /(?<![a-z])(?:i\.e\.|iu(?![a-z])|eenheden(?![a-z])|eenheid(?![a-z]))/g;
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
    .replace(INTERNATIONAL_UNITS, "ie")
    .replace(E_UNIT, "ie")
    .replace(LONG_UNIT, (_, milli: string | undefined) => (milli ? "mg" : "g"))
    .replace(PERCENT, "%")
    .replace(SPACED_THOUSANDS, (_, head: string, tail: string) => head + tail.replace(/\D/g, ""));
}

export function words(s: string): string[] {
  const units = sameUnits(norm(s)).replace(PER, " per ");
  const numbers = units.replace(THOUSANDS, "$1$2").replace(LEADING_POINT, "$10.").replace(DECIMAL_COMMA, "$1.");
  const trimmed = numbers.replace(TRAILING_ZEROS, (_, whole: string, part: string) => (part ? `${whole}.${part}` : whole));
  return trimmed.replace(E_NUMBER, "e").match(WORD) ?? [];
}

const UNITS = new Set(["mg", "g", "microgram", "nanogram", "mmol", "mol", "ml", "l", "ie", "mbq", "gbq", "%"]);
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

const AMOUNT = /\d+(?:[.,]\d+|[ \u00a0]000(?!\d))*/.source;
const UNIT = /(?:%|(?:milligram|mg|microgram|mcg|[\u00b5\u03bc]g|nanogram|gram|g|mmol|mol|ml|i\.e\.|ie|iu|eenheden|e)(?![a-z]))/.source;
const WRITTEN = new RegExp(`${AMOUNT}\\s*${UNIT}(?:\\s*\\/\\s*(?:${AMOUNT}\\s*)?[a-z\\u00b5\\u03bc]+)?`, "gi");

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
