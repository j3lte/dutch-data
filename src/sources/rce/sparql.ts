/**
 * Everything that puts a value into a query. There is no raw query tool: queries are fixed templates, user text enters
 * only through `literal`, numbers and concept ids only after a pattern check.
 */

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const BACKSLASH_OR_QUOTE = /[\\"]/g;
const CONCEPT = /^https:\/\/data\.cultureelerfgoed\.nl\/term\/id\/rn\/2\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;
const NUMBER_WORD = /^\s*(?:rijksmonument(?:nummer)?|monument(?:nummer)?|nummer|nr\.?|#)?\s*/i;
const SPACE_OR_DOT = /[\s.]/g;
const MONUMENT_NUMBER = /^[1-9]\d{0,6}$/;
/** A quoted phrase, or a word; a quote without its partner is skipped. */
const TERM = /["“”„]([^"“”„]*)["“”„]|([^\s,;"“”„]+)/g;
const SPACES = /\s+/g;
const REGEX_SYNTAX = /[.*+?^${}()|[\]\\]/g;
/** Words this short sit inside too many others ("art" in "kwart"): they must start a word. */
const SHORT_WORD = 4;
const HAS_LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
const MAX_TERMS = 6;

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

/** A thesaurus concept IRI from the register as its prefixed name, or undefined for anything else. */
export function conceptRef(iri: string): string | undefined {
  const id = CONCEPT.exec(iri)?.[1];
  return id ? `rm:${id}` : undefined;
}

/** The words and quoted phrases of a text search, lower case (queries compare with LCASE). */
export function textTerms(text: string): string[] {
  const out: string[] = [];
  for (const [, phrase, word] of text.toLowerCase().matchAll(TERM)) {
    const term = (phrase ?? word ?? "").replace(SPACES, " ").trim();
    if (HAS_LETTER_OR_DIGIT.test(term)) out.push(term);
  }
  return out.slice(0, MAX_TERMS);
}

/** The test that `variable` holds `term`: anywhere for 5 characters and more (Dutch compounds), else at a word start. */
export function textFilter(variable: string, term: string): string {
  if ([...term].length > SHORT_WORD) return `CONTAINS(LCASE(${variable}), ${literal(term)})`;
  return `REGEX(LCASE(${variable}), ${literal(`(^|[^\\p{L}\\p{N}])${term.replace(REGEX_SYNTAX, "\\$&")}`)})`;
}
