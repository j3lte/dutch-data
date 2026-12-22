/**
 * The function thesaurus: about 1 000 concepts whose labels carry code suffixes and stray spaces ("Woonhuis(K)",
 * "Brug(C) "), with one everyday word spread over several ("boerderijen" is "Boerderij (M)", "Boerderij(M1)",
 * "Woonboerderij", …). A typed word is matched on the head of a label (Dutch compounds end in it); a whole label of
 * several words that is a category also counts everything under it.
 */
import { norm } from "../../lib/text.ts";

export interface Concept {
  /** Concept id; the loader gives the prefixed name (`rm:<uuid>`). */
  id: string;
  label: string;
  parent: string | null;
}

export interface FunctionMatch {
  ids: string[];
  /** The counted functions, code suffix removed, sorted. */
  labels: string[];
  /** Categories that hold the word but were not counted ("Kerk en kerkonderdeel"). */
  notCounted: string[];
}

const CODE_SUFFIX = /\s*\([^)]*\)\s*$/;
const DOUBLED_CONSONANT = /([b-df-hj-np-tv-xz])\1$/;
const SHORT_VOWEL = /([b-df-hj-np-tv-z]|^)([aeou])([b-df-hj-np-tv-z])$/;
const ALTERNATIVES = /\s*,\s*/;
const SPACE = /\s+/;
const NOT_WORD = /[\s,]+/;
/** Shorter words match only a whole word: "hof" would otherwise take in "kerkhof". */
const MIN_HEAD = 4;
/** A category that lists different things ("Boerderijen, molens en bedrijven") stands for none of them alone. */
const ENUMERATION = /,.* en |(?:a|s|en) en \S+(?:s|en)$/;
/** A label ending that does not stand for the word: "piëdestal" is no stal, a "kolenbunker" no bunker of war. */
const FALSE_COMPOUNDS: ReadonlySet<string> = new Set(["piedestal", "kolenbunker"]);

/** Everyday words the thesaurus spells otherwise. */
const SYNONYMS: ReadonlyMap<string, readonly string[]> = new Map(Object.entries({
  school: ["school", "schoolgebouw"],
  station: ["station", "stationsgebouw"],
  huis: ["woonhuis"],
  woning: ["woning", "woonhuis"],
  stadhuis: ["stadhuis", "raadhuis", "gemeentehuis"],
  raadhuis: ["stadhuis", "raadhuis", "gemeentehuis"],
  gemeentehuis: ["stadhuis", "raadhuis", "gemeentehuis"],
  kerkgebouw: ["kerk"],
  bunker: ["bunker", "kazemat"],
  windmolen: ["windmolen", "molen"],
  musea: ["museum"],
}));

export function cleanLabel(label: string): string {
  return label.replace(CODE_SUFFIX, "").trim();
}

/** The word and every singular it may stand for; a form that is no word simply matches nothing. */
function singulars(word: string): string[] {
  const out = [word];
  if (word.endsWith("'s")) out.push(word.slice(0, -2));
  if (word.endsWith("s")) out.push(word.slice(0, -1));
  if (word.endsWith("n")) out.push(word.slice(0, -1));
  if (word.endsWith("en")) {
    const stem = word.slice(0, -2);
    out.push(stem, stem.replace(DOUBLED_CONSONANT, "$1"), stem.replace(SHORT_VOWEL, "$1$2$2$3"));
    out.push(stem.replace(/z$/, "s"), stem.replace(/v$/, "f"));
  }
  return out;
}

function termsFor(query: string): Set<string> {
  const terms = singulars(query);
  return new Set(terms.flatMap((t) => SYNONYMS.get(t) ?? [t]));
}

/** "huis" must not take in "pakhuis" when the asked word was mapped to "woonhuis": only the mapped terms are used. */
function headMatches(name: string, terms: ReadonlySet<string>): boolean {
  if (terms.has(name)) return true;
  const last = name.split(SPACE).at(-1) ?? "";
  for (const t of terms) {
    if (last === t || (t.length >= MIN_HEAD && !t.includes(" ") && !FALSE_COMPOUNDS.has(last) && last.endsWith(t))) return true;
  }
  return false;
}

interface Named {
  concept: Concept;
  label: string;
  /** Normalised label. */
  name: string;
}

function childMap(all: readonly Named[]): Map<string, Named[]> {
  const out = new Map<string, Named[]>();
  for (const n of all) {
    const p = n.concept.parent;
    if (p === null) continue;
    const list = out.get(p);
    if (list) list.push(n);
    else out.set(p, [n]);
  }
  return out;
}

/** `from` and everything under it, into `into`. */
function addSubtree(from: Named, children: ReadonlyMap<string, Named[]>, into: Set<Named>): void {
  if (into.has(from)) return;
  into.add(from);
  for (const c of children.get(from.concept.id) ?? []) addSubtree(c, children, into);
}

/** A whole label of several words that has functions under it ("religieuze gebouwen"). */
function categories(query: string, all: readonly Named[], children: ReadonlyMap<string, Named[]>): Named[] {
  if (!SPACE.test(query)) return [];
  return all.filter((n) => n.name === query && children.has(n.concept.id));
}

function wordMatches(n: Named, terms: ReadonlySet<string>, children: ReadonlyMap<string, Named[]>): boolean {
  if (children.has(n.concept.id) && ENUMERATION.test(n.name)) return false;
  return n.name.split(ALTERNATIVES).some((part) => headMatches(part, terms));
}

/** The words of a category label, with their singulars. */
function words(n: Named): string[] {
  return n.name.split(NOT_WORD).flatMap(singulars);
}

export function matchFunctions(input: string, concepts: readonly Concept[]): FunctionMatch | undefined {
  const query = norm(cleanLabel(input));
  if (!query) return undefined;
  const all = concepts.map((concept) => ({ concept, label: cleanLabel(concept.label), name: norm(cleanLabel(concept.label)) }));
  const children = childMap(all);
  const found = new Set<Named>();
  for (const c of categories(query, all, children)) addSubtree(c, children, found);
  const terms = termsFor(query);
  if (!found.size) for (const n of all) if (wordMatches(n, terms, children)) found.add(n);
  if (!found.size) return undefined;
  const hits = [...found];
  const related = all.filter((n) => !found.has(n) && children.has(n.concept.id) && [...terms].some((t) => t.length >= MIN_HEAD && words(n).includes(t)));
  return {
    ids: hits.map((n) => n.concept.id),
    labels: [...new Set(hits.map((n) => n.label))].sort((a, b) => a.localeCompare(b)),
    notCounted: related.map((n) => n.label),
  };
}
