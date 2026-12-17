/** Text normalisation and caller-supplied search phrases. */
import { ToolInputError } from "../../errors.ts";
import { escapeRegExp } from "../../lib/text.ts";

const LIST_SEP = /\s*[,;]\s*/;
const WS_SPLIT = /\s+/;

/** Split list values that a caller packed into one string ("RBAMS, RBROT" or "a;b"). */
export function splitValues(values: readonly string[] | undefined): string[] {
  const out: string[] = [];
  for (const v of values ?? []) for (const part of v.split(LIST_SEP)) if (part) out.push(part);
  return out;
}

const MAX_PATTERN = 200;
const ALTERNATIVE = "|";

/**
 * Words or phrases separated by `|` (any one matches, case-insensitive) → one RegExp for client-side filtering.
 * No regex syntax: every alternative is escaped, so `(a+)+` or `(.|.)*Q` are plain text and matching stays linear.
 * It runs on our event loop (also in the HTTP server), where one catastrophic pattern would block every caller.
 * Whitespace inside a phrase matches any whitespace run, so "gewezen door" also finds "gewezen  door".
 */
export function phraseRegex(pattern: string, param: string): RegExp {
  if (pattern.length > MAX_PATTERN) throw new ToolInputError(`${param}: longer than ${MAX_PATTERN} characters`, "Use a few words or phrases separated by |.");
  const parts: string[] = [];
  for (const raw of pattern.split(ALTERNATIVE)) {
    const words = raw.trim().split(WS_SPLIT);
    if (words.length === 1 && words[0] === "") continue;
    parts.push(words.map(escapeRegExp).join("\\s+"));
  }
  if (!parts.length) throw new ToolInputError(`${param}: no words given`, "Use words or phrases separated by |, e.g. 'ontruiming|huurachterstand'.");
  return new RegExp(parts.join("|"), "i");
}

/** Regex syntax a caller may expect to work here: `.*`, `\`, `[`, `]`, `^`, `$`, `(?` or `+`. */
const REGEX_LIKE = /\.\*|[\\[\]^$+]|\(\?/;

/**
 * The note for a phrase filter that found nothing and looks like a regex: it was matched as plain text, so without
 * this the caller only sees an empty result. Undefined for an ordinary phrase.
 */
export function noRegexNote(pattern: string, param: string): string | undefined {
  if (!REGEX_LIKE.test(pattern)) return undefined;
  return `${param} is geen regex (tekens als .* [ ] ^ $ + \\ worden letterlijk gezocht): gebruik woorden of zinnen gescheiden door |, bv. 'ontruiming|huurachterstand'.`;
}
