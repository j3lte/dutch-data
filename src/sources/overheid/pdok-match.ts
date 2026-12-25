/**
 * Which nationwide PDOK APIs a question, or a catalog record, is about. Pure. A question is matched on the words of the
 * API titles (plus pdok-words.ts); the index is ~140 entries and a question a sentence, so the passes over both are
 * small. A record matches only on its exact title.
 */
import { norm } from "../../lib/text.ts";
import { organisationName, type CkanPackage } from "./access.ts";
import { shorten, type PdokApi } from "./pdok-index.ts";
import { CERTAIN, COMMON, ELSEWHERE, IGNORED, PHRASES, SYNONYMS, WEAK } from "./pdok-words.ts";
import { terms, YEAR } from "./text.ts";

export interface PdokHit extends PdokApi {
  /** Share of the question's words (place words only when they match) that this API covers. */
  dekking: number;
  /** Every word of the question is covered, a place included. */
  volledig: boolean;
}

const INSPIRE_MARKER = /\s*\(inspire[ -]geharmoniseerd\)\s*$/i;
const HARMONISED_PATH = /-geharmoniseerd$/;
const NATURA = /natura 2000/i;
const TITLE_YEAR = /\b(?:19|20)\d\d\b/;
const YEARS = /\b(19|20)\d\d\b/g;
const SPACES = / +/g;
/** Words after one of these are usually the place, not the subject. */
const PLACE = / (?:in|bij|rond|nabij|near|around|within|binnen|langs|along|te) /;
/** Sets of reports about another set: only offered when asked for. */
const FEEDBACK_TITLE = /terugmelding|kwaliteitsbevinding|kwaliteitsdashboard/i;
const FEEDBACK_ASKED = /terugmeld|kwaliteit/;
const MAX_HITS = 3;
/** "wegen in Den Haag": at most this many words can be only a place name. */
const MAX_PLACE_WORDS = 2;
/** Hits scoring further than this below the best one are noise next to it. */
const CUTOFF = 3;

function phrase(s: string): string {
  return PHRASES.reduce((x, [re, to]) => x.replace(re, to), norm(s));
}

/** The words of a title or question that say something about the subject; hyphenated words in their parts. */
function content(s: string): string[] {
  return terms(phrase(s).replaceAll("-", " ")).filter((w) => !IGNORED.has(w));
}

/** A crude Dutch stem: plural endings, doubled letters, v/f and z/s. */
function stem(w: string): string {
  return w
    .replace(/heden$/, "heid")
    .replace(/(.{4,})(en|s|e)$/, "$1")
    .replace(/([aeou])\1/g, "$1")
    .replace(/([bdfgklmnprst])\1$/, "$1")
    .replace(/v$/, "f")
    .replace(/z$/, "s");
}

/** What does not depend on the question. */
interface Candidate {
  api: PdokApi;
  words: string[];
  /** Stems of the title words and the synonyms. */
  stems: ReadonlySet<string>;
  /** Stems of the title's COMMON words: they fit only next to another word of this API. */
  common: ReadonlySet<string>;
  inspire: boolean;
  year: number;
  /** The title without INSPIRE marker and year: versions of one set share it. */
  family: string;
}

/** The title without its INSPIRE marker, lower case. */
function baseTitle(titel: string): string {
  return titel.toLowerCase().replace(INSPIRE_MARKER, "").trim();
}

function candidate(api: PdokApi): Candidate {
  const all = content(api.titel);
  const words = all.filter((w) => !COMMON.has(w));
  return {
    api,
    words,
    stems: new Set([...words, ...(SYNONYMS.get(api.pad) ?? [])].map(stem)),
    common: new Set(all.filter((w) => COMMON.has(w)).map(stem)),
    inspire: INSPIRE_MARKER.test(api.titel),
    year: Number(TITLE_YEAR.exec(api.titel.replace(NATURA, ""))?.[0] ?? 0),
    family: baseTitle(api.titel).replace(YEARS, "").replace(SPACES, " ").trim(),
  };
}

/** The offerable APIs; an INSPIRE double of a plain set is marked so it can be dropped. */
function candidates(apis: readonly PdokApi[]): { all: Candidate[]; isDouble: (c: Candidate) => boolean } {
  const all = apis.filter((a) => !ELSEWHERE.test(a.pad)).map(candidate);
  const plain = all.filter((c) => !c.inspire);
  const titles = new Set(plain.map((c) => baseTitle(c.api.titel)));
  const paths = new Set(plain.map((c) => c.api.pad));
  return { all, isDouble: (c) => c.inspire && (titles.has(baseTitle(c.api.titel)) || paths.has(c.api.pad.replace(HARMONISED_PATH, ""))) };
}

interface Asked {
  words: string[];
  /** Words that only follow a place preposition: they need not be covered. */
  optional: ReadonlySet<string>;
  years: ReadonlySet<number>;
  inspire: boolean;
  feedback: boolean;
}

/** The words after the first place preposition that don't also stand before it. */
function placeWords(text: string): Set<string> {
  const [head = "", ...tail] = ` ${text} `.split(PLACE);
  const optional = new Set(content(tail.join(" ")));
  for (const w of content(head)) optional.delete(w);
  return optional;
}

function parseQuestion(question: string): Asked {
  const text = phrase(question);
  const all = [...new Set(content(text))];
  const words = all.filter((w) => !YEAR.test(w));
  const optional = placeWords(text);
  const strong = words.filter((w) => !WEAK.has(w));
  const place = strong.length <= MAX_PLACE_WORDS && strong.every((w) => optional.has(w));
  return {
    words: place ? words.map((w) => WEAK.get(w) ?? w) : strong,
    optional,
    years: new Set(all.filter((w) => YEAR.test(w)).map(Number)),
    inspire: text.includes("inspire"),
    feedback: FEEDBACK_ASKED.test(text),
  };
}

/** 1 = a title word or synonym (same stem), 0.5 = the start of a long title word, 0 = no. */
function fit(word: string, c: Candidate): number {
  if (COMMON.has(word)) return 0;
  if (c.stems.has(stem(word))) return 1;
  return word.length >= 7 && c.words.some((k) => k.startsWith(word)) ? 0.5 : 0;
}

interface Scored {
  c: Candidate;
  score: number;
  coverage: number;
  complete: boolean;
}

/** Undefined when the API covers less than half of what was asked. */
function score(c: Candidate, asked: Asked): Scored | undefined {
  const own = asked.words.some((w) => fit(w, c) > 0);
  const fits = asked.words.map((w) => ({ w, fit: own && c.common.has(stem(w)) && COMMON.has(w) ? 1 : fit(w, c), place: asked.optional.has(w) }));
  const hits = fits.reduce((n, f) => n + f.fit, 0);
  // place words are free only next to a subject: "in welke wijk ..." has none before the preposition
  const subject = fits.some((f) => f.fit > 0 && !f.place);
  const needed = fits.filter((f) => f.fit > 0 || !(subject && f.place)).length;
  const coverage = needed ? hits / needed : 0;
  const certain = fits.some((f) => f.fit === 1 && CERTAIN.has(f.w));
  if (!hits || (coverage < 0.5 && !certain)) return undefined;
  const specific = Math.min(1, hits / Math.max(1, c.words.length));
  const year = asked.years.has(c.year) ? 2 : 0;
  const harmonised = c.inspire && !asked.inspire ? 1.5 : 0;
  return { c, score: Number((coverage * 10 + hits * 2 + specific * 3 + year - harmonised).toFixed(1)), coverage, complete: hits === fits.length };
}

/** The first (best, then newest) of each family. */
function newestPerFamily(sorted: readonly Scored[]): Scored[] {
  const seen = new Map<string, Scored>();
  for (const s of sorted) if (!seen.has(s.c.family)) seen.set(s.c.family, s);
  return [...seen.values()];
}

/** At most three APIs that a question is about, best first; none when the subject is elsewhere or unknown. */
export function matchPdok(question: string, apis: readonly PdokApi[]): PdokHit[] {
  const asked = parseQuestion(question);
  if (!asked.words.length) return [];
  const { all, isDouble } = candidates(apis);
  const scored: Scored[] = [];
  for (const c of all) {
    if (!asked.inspire && isDouble(c)) continue;
    if (!asked.feedback && FEEDBACK_TITLE.test(c.api.titel)) continue;
    const s = score(c, asked);
    if (s) scored.push(s);
  }
  scored.sort((a, b) => b.score - a.score || b.c.year - a.c.year);
  const best = newestPerFamily(scored);
  const floor = (best[0]?.score ?? 0) - CUTOFF;
  return best
    .filter((s) => s.score >= floor)
    .slice(0, MAX_HITS)
    // the title is cut only here: matching and `sameData` need all of it (the INSPIRE marker is at its end)
    .map((s) => ({ ...s.c.api, titel: shorten(s.c.api.titel), dekking: Number(s.coverage.toFixed(2)), volledig: s.complete }));
}

/** The APIs by normalised title, for `sameData`: built once per answer, not once per record. */
export function pdokByTitle(apis: readonly PdokApi[]): ReadonlyMap<string, PdokApi> {
  return new Map(apis.map((a) => [norm(a.titel), a]));
}

/** The API with a record's exact title (an INSPIRE marker counts), for records of the Nationaal Georegister only. */
export function sameData(d: CkanPackage, byTitle: ReadonlyMap<string, PdokApi>): PdokApi | undefined {
  return organisationName(d.organization) === "nationaalgeoregister-nl" ? byTitle.get(norm(d.title ?? "")) : undefined;
}
