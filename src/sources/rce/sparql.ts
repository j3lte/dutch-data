/**
 * Everything that puts a value into a query. There is no raw query tool: queries are fixed templates, user text enters
 * only through `literal`, numbers and concept ids only after a pattern check.
 */
import { escapeRegExp } from "../../lib/text.ts";

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const BACKSLASH_OR_QUOTE = /[\\"]/g;
const CONCEPT = /^https:\/\/data\.cultureelerfgoed\.nl\/term\/id\/rn\/2\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;
/** What is written before a number: "RM 518422", "rijksmonument nr. 518422", "rijksmonumentnummer: 518422". */
const NUMBER_WORD = /^\s*(?:(?:(?:rijks)?monument(?:nummer|nr)?|rm|nummer|nr|#)\s*[.:]?\s*)*/i;
const COMPLEX_WORD = /^\s*complex(?:nummer|nr)?\s*[.:]?\s*/i;
const SPACE_OR_DOT = /[\s.]/g;
const MONUMENT_NUMBER = /^[1-9]\d{0,6}$/;
/** A quoted phrase, or a word; a quote without its partner is skipped. */
const TERM = /["“”„]([^"“”„]*)["“”„]|([^\s,;"“”„]+)/g;
const SPACES = /\s+/g;
/** Words this short sit inside too many others ("art" in "kwart"): they must start a word. */
const SHORT_WORD = 4;
/** In a pattern for the endpoint: a character that is no part of a word. */
const NOT_IN_WORD = "[^\\p{L}\\p{N}]";
const HAS_LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
/** More words make a query the endpoint takes many seconds for, or cannot compile at all. */
export const MAX_TERMS = 4;
/** Words that say nothing about a monument; inside a quoted phrase they stay. */
const STOPWORDS: ReadonlySet<string> = new Set("de het een en of in op aan te bij met van voor der den des ten ter die dat dit is 't".split(" "));

/**
 * `s` as a SPARQL string literal, quotes included. Backslash and quote are escaped, so the value can never end the
 * literal, whatever follows (a `\u0022` in the input is the six characters, checked against the endpoint). Control
 * characters and line separators become a space; a lone surrogate (not encodable in a URL) is replaced.
 */
export function literal(s: string): string {
  return `"${s.toWellFormed().replace(CONTROL, " ").replace(BACKSLASH_OR_QUOTE, "\\$&")}"`;
}

/** A rijksmonumentnummer as typed ("518 422", "nr. 9"), or undefined when it is not a number. */
export function monumentNumber(input: string): string | undefined {
  const digits = input.replace(NUMBER_WORD, "").replace(SPACE_OR_DOT, "");
  return MONUMENT_NUMBER.test(digits) ? digits : undefined;
}

/** The number in "complex 530907", or undefined when the input does not say it is a complex. */
export function complexNumber(input: string): string | undefined {
  return COMPLEX_WORD.test(input) ? monumentNumber(input.replace(COMPLEX_WORD, "")) : undefined;
}

/** A thesaurus concept IRI from the register as its prefixed name, or undefined for anything else. */
export function conceptRef(iri: string): string | undefined {
  const id = CONCEPT.exec(iri)?.[1];
  return id ? `rm:${id}` : undefined;
}

/** The words and quoted phrases of a text search, lower case (queries compare with LCASE), each once. */
export function textTerms(text: string): string[] {
  const out = new Set<string>();
  for (const [, phrase, word] of text.toLowerCase().matchAll(TERM)) {
    const term = (phrase ?? word ?? "").replace(SPACES, " ").trim();
    if (HAS_LETTER_OR_DIGIT.test(term) && !(word && STOPWORDS.has(term))) out.add(term);
  }
  return [...out];
}

/** The test that `variable` holds `term`: anywhere for 5 characters and more (Dutch compounds), else at a word start. */
export function textFilter(variable: string, term: string): string {
  // STR: Virtuoso reorders tests, and a string function on a value that is no string fails the whole query
  const value = `LCASE(STR(${variable}))`;
  if ([...term].length > SHORT_WORD) return `CONTAINS(${value}, ${literal(term)})`;
  return wordStart(value, term);
}

/** The test that the text `value` has a word that starts with `term`. */
function wordStart(value: string, term: string): string {
  return `REGEX(${value}, ${literal(`(^|${NOT_IN_WORD})${escapeRegExp(term)}`)})`;
}

/** The test that `term` stands in the text `value` as whole words: "oud" is not in "Oudkerk". */
export function wholeWord(value: string, term: string): string {
  return `REGEX(${value}, ${literal(`(^|${NOT_IN_WORD})${escapeRegExp(term)}($|${NOT_IN_WORD})`)})`;
}
