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

function tidy(s: string): string {
  const numbers = s.replace(THOUSANDS, "$1$2").replace(LEADING_POINT, "$10.").replace(DECIMAL_COMMA, "$1.");
  return numbers.replace(TRAILING_ZEROS, (_, whole: string, part: string) => (part ? `${whole}.${part}` : whole));
}

function split(s: string): string[] {
  return s.replace(E_NUMBER, "e").match(WORD) ?? [];
}

export function words(s: string): string[] {
  return split(tidy(sameUnits(norm(s)).replace(PER, " per ")));
}

/** One number of a chain "80 mg/400 mg/5 ml", "50/5 mg", "500+65 mg", with its own unit when it has one. */
const MEMBER = String.raw`\d+(?:\.\d+)*(?:\s*(?:mg|g|microgram|nanogram|mmol|mol|ml|ie|kbq|mbq|gbq|%)(?![a-z]))?`;
const CHAIN = new RegExp(String.raw`(?<![a-z\d.,/])(${MEMBER}(?:\s*[/+]\s*${MEMBER})+)((?: per (?:\d+(?:\.\d+)*\s*)?[a-z]+)?)`, "g");
/** "(80 mg + 20 mg) /ml": the bracket is between the last unit and what it is per. */
const BEFORE_PER = /\)(?=\s*\/)/g;

/** Every number of the chain with its unit (the next one written) and with what the chain is per. */
function spread(match: string, chain: string, per: string): string {
  const members = chain.split(/[/+]/).map((m) => m.trim());
  let unit = "";
  for (let i = members.length - 1; i >= 0; i--) {
    const own = members[i]!.replace(/^[\d.]+\s*/, "");
    if (own) unit = own;
    else if (unit) members[i] = `${members[i]} ${unit}`;
  }
  return unit ? members.map((m) => `${m}${per}`).join(" ") : match;
}

/**
 * The ways to read a text: as written, and with the numbers of a combination each given the unit and the "per" they
 * share. A name matches when any reading of the question fits any reading of the name, so the second never loses what
 * the first finds.
 */
export function readings(s: string): string[][] {
  const plain = words(s);
  const spelled = split(tidy(sameUnits(norm(s)).replace(BEFORE_PER, "").replace(PER, " per ")).replace(CHAIN, spread));
  return spelled.join(" ") === plain.join(" ") ? [plain] : [plain, spelled];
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
  const needle = ` ${amount.text} `;
  // not split(): two equal amounts in a row share the space between them
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + 1)) if (hay.startsWith("per ", at + needle.length) === amount.per) return true;
  return false;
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

/**
 * The amounts of the combination a text writes ("5/10 mg"), in its order; none when it writes no combination. Without a
 * unit ("5/10") they are bare numbers.
 */
function combination(s: string): string[] {
  const text = tidy(sameUnits(norm(s)).replace(BEFORE_PER, "").replace(PER, " per "));
  const [match] = text.matchAll(CHAIN);
  if (!match) return [];
  const members = split(spread(match[0], match[1]!, match[2]!));
  const own = amounts(members).map((a) => a.text);
  return own.length > 0 ? own : members.filter((w) => NUMBER.test(w));
}

const numberOf = (amount: string) => amount.split(" ")[0] ?? "";

/**
 * Names are matched whatever the order of a combination's strengths, so none is hidden. The order follows the
 * substances, which a name rarely states: say which names write another one.
 */
export function orderNote(asked: string, names: readonly string[]): string | undefined {
  const chain = combination(asked);
  if (chain.length < 2) return undefined;
  const bare = chain.every((a) => NUMBER.test(a));
  const written = chain.join(" ");
  const sorted = (list: readonly string[]) => [...list].sort().join(" ");
  const other = names.filter((name) => {
    const own = bare ? combination(name).map(numberOf) : combination(name);
    return own.join(" ") !== written && sorted(own) === sorted(chain);
  });
  if (other.length === 0) return undefined;
  const numbers = chain.map(numberOf).join("/");
  return `${other.length} of these names write the strengths in another order than ${numbers} (e.g. "${other[0]}"): in a combination the order follows the substances, so these can be other strengths.`;
}

/** A haystack per reading of a name. */
export function haystacks(s: string): string[] {
  return readings(s).map((r) => ` ${r.join(" ")} `);
}

/** A word with a digit matches whole, another one the start of a word. */
export function has(hay: string, word: string): boolean {
  return hay.includes(DIGIT.test(word) ? ` ${word} ` : ` ${word}`);
}

/** Every one of `wanted` in one name. */
export function hasAll(hay: string, wanted: readonly string[]): boolean {
  return wanted.every((w) => has(hay, w));
}

/** Some reading of the name writes every amount of this reading of the question. */
export function writesAll(hays: readonly string[], asked: readonly string[]): boolean {
  const strengths = amounts(asked);
  return hays.some((hay) => strengths.every((a) => writes(hay, a)));
}

/** A name has all words of the question and writes its amounts, in some reading of both. */
export function fits(hays: readonly string[], asked: readonly (readonly string[])[]): boolean {
  return asked.some((wanted) => hays.some((hay) => hasAll(hay, wanted) && amounts(wanted).every((a) => writes(hay, a))));
}

/** A name starts with the words of the question, in some reading of both. */
export function startsAs(hays: readonly string[], asked: readonly (readonly string[])[]): boolean {
  return asked.some((wanted) => hays.some((hay) => hay.startsWith(` ${wanted.join(" ")} `)));
}
