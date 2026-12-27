/**
 * Text helpers for catalog metadata (OWMS/EU URIs → labels) and for routing questions (stopwords, Dutch stems).
 * Pure functions; regexes and word lists are built once at module load.
 */

import { norm } from "../../lib/text.ts";

const SPACES = /\s+/g;
const DOUBLED = /(.)\1+/g;
const ENDINGS = ["", "s", "es", "en", "e", "n"];
const TRAILING_SLASHES = /\/+$/;
const URI_SEGMENT = /[/#]/;
const LABEL_SUFFIX = /\s*\((thema|gemeente|verkeer-thema)\)$/i;
const GEMEENTE = /gemeente/i;
const NON_WORD = /[^a-z0-9\- ]/g;
const DIGITS = /^\d+$/;
export const YEAR = /^(19|20)\d\d$/;
const CC_LICENSE = /creativecommons\.org\/(licenses|publicdomain)\/([a-z-]+)\/([\d.]+)/;

/** Last URI segment, humanized: ".../owms/terms/Openbare_orde_en_veiligheid" → "Openbare orde en veiligheid" */
export function label(uri?: string | null): string | undefined {
  if (!uri) return undefined;
  const last = uri.replace(TRAILING_SLASHES, "").split(URI_SEGMENT).pop() ?? uri;
  let t: string;
  try {
    t = decodeURIComponent(last);
  } catch {
    t = last; // a stray % in harvested metadata
  }
  return t.replace(/_/g, " ").replace(LABEL_SUFFIX, (m) => (GEMEENTE.test(m) ? m : ""));
}

/** EU file-type URI → "CSV", "WFS", "WMS" … ("?" when unknown) */
export function fmt(uri?: string | null): string {
  if (!uri) return "?";
  return (uri.replace(TRAILING_SLASHES, "").split("/").pop() ?? uri)
    .replace(/_SRVC$/, "")
    .replace(/_/g, " ")
    .replace(/^unknown$/, "?");
}

const LICENSE_LABELS: ReadonlyMap<string, string> = new Map(Object.entries({
  geslotenlicentie: "gesloten licentie",
  licentieonbekend: "onbekend",
  geogedeeld: "geo gedeeld",
}));

/** License URI → short name (CC-BY-4.0, CC0-1.0, Public Domain Mark, gesloten licentie …) */
export function licentie(uri?: string | null): string | undefined {
  if (!uri) return undefined;
  const m = CC_LICENSE.exec(uri);
  if (m) {
    const [, , kind = "", version = ""] = m;
    if (kind === "zero") return `CC0-${version}`;
    if (kind === "mark") return "Public Domain Mark";
    return `CC-${kind.toUpperCase()}-${version}`;
  }
  return LICENSE_LABELS.get(label(uri) ?? "") ?? uri;
}

const STOP = new Set(
  (
    "de het een en of in op van voor naar met bij per uit over tot als dat die dit wat welke welk hoe hoeveel waar wanneer wie " +
    "is zijn was waren wordt worden kan kun kunnen mag moet ik je jij we wij ze zij mijn er ook niet nog al alle meer meest " +
    "graag wil willen zoek zoeken vind vinden data gegevens open api cijfers informatie overzicht lijst aantal aantallen " +
    "nederland nederlandse the a an of and for in on to how many which where data dataset api from per by with"
  ).split(" "),
);

/** Content words of a question (stopwords and numbers removed, years kept). */
export function terms(q: string): string[] {
  const out: string[] = [];
  for (const t of norm(q).replace(NON_WORD, " ").split(" ")) {
    if (t.length > 1 && !STOP.has(t) && (!DIGITS.test(t) || YEAR.test(t))) out.push(t);
  }
  return out;
}

/** A word without what Dutch and English spelling changes in a plural: boom~bomen, misdrijf~misdrijven, burglary~burglaries. */
function fold(w: string): string {
  return w.replace(DOUBLED, "$1").replace(/v$/, "f").replace(/z$/, "s").replace(/y$/, "i").replace(/led$/, "lid");
}

function inflects(long: string, short: string): boolean {
  return ENDINGS.some((e) => long.endsWith(e) && fold(long.slice(0, long.length - e.length)) === fold(short));
}

/**
 * One word in two forms (singular and plural, or an inflection). Stricter than `tokMatch`, which only suggests a word:
 * "rechter"/"rechtbank" and "kamer"/"kamerlid" stay two words, "wet"/"wetten" and "car"/"cars" are one.
 */
export function sameWord(a: string, b: string): boolean {
  return inflects(a, b) || inflects(b, a);
}

/** The last stop of an abbreviation ("t.o.v. NAP", "t. o. v. NAP") ends no sentence. */
const SENTENCE_END = /(?<![.\s]\p{L})[.?!]\s+(?=\p{Lu})/u;

/**
 * Question as " w1 w2 … " for phrase matching: punctuation dropped, so "Eerste Kamer?" still matches "eerste kamer". A
 * new sentence (a capital after the full stop) leaves a "." behind: no phrase runs from one into the next.
 */
export function phraseText(q: string): string {
  const sentences = q.split(SENTENCE_END).map((s) => norm(s).replace(NON_WORD, " ").replace(SPACES, " ").trim());
  return ` ${sentences.join(" . ")} `;
}

/** 2 = same word, 1 = same stem (prefix, or Dutch plural/inflection: inbraak~inbraken, kamerlid~kamerleden), 0 = no match */
export function tokMatch(t: string, k: string): 0 | 1 | 2 {
  if (t === k) return 2;
  const [a, b] = t.length < k.length ? [t, k] : [k, t];
  if (a.length >= 4 && b.startsWith(a)) return 1;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return i >= 5 && i >= a.length - 2 && b.length - i <= 4 ? 1 : 0;
}
