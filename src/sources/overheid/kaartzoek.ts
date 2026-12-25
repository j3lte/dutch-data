/**
 * What a question for a map layer is about, without the place it asks for: the catalog search needs a match for every
 * word, so with a street name it finds nothing. There is no list of places here: what tells is a house number, a
 * postcode, a coordinate or a word like "op" before a name.
 */
import { norm } from "../../lib/text.ts";
import { terms, YEAR } from "./text.ts";

/** Words that name the map source and say nothing of the map. */
export const MAP_ITSELF: ReadonlySet<string> = new Set(["kaartlaag", "kaartlagen"]);
/** "welke kaartlaag toont …", "geef me de kaart van …", "bij mijn huis", "10 bis" */
const FILLER = new Set("beschikbaar gaat info geef me gebruik gebruiken opvragen toon bekijk bekijken bestaat bestaan available give covers toont tonen laat laten zien geeft geven heeft hebben bevat bevatten staat staan gebruikt shows show kaart kaarten map maps huis thuis house home bis hs download haal find about".split(" "));

type Kind = "name" | "acronym" | "number" | "map" | "where" | "from" | "join" | "article" | "word";

/** The small words by what they say of the name behind them. */
const SMALL: ReadonlyMap<string, Kind> = new Map(
  (
    [
      ["map", [...MAP_ITSELF].join(" ")],
      // a name after one of these is a place
      ["where", "op bij in aan te rond rondom naast langs nabij at near on around adres address postcode lat lon gemeente wijk buurt provincie stad station municipality neighbourhood province city"],
      // topics come after these too
      ["from", "van voor for of"],
      ["join", "en and"],
      ["article", "de het den der the 's 't"],
    ] as const
  ).flatMap(([kind, words]) => words.split(" ").map((w): [string, Kind] => [w, kind])),
);

const NAME = /^\P{L}*(?:['’]\p{Ll}-)?\p{Lu}/u;
const NUMBER = /^\P{L}*\d/u;
const YEAR_START = /^\D*(?:19|20)\d\d(?!\d)/;
/** "Plein 1944": after "op" a name with such a year is a street, where "Natura 2000" is not. */
const LAST_CENTURY = /^\D*19/;
const DECIMAL = /\d[.,]\d/;
/** PFAS, NO2, NOx, PM2.5, LGN2021; "IJlst" is a name */
const ACRONYM = /^(?!IJ[a-z])[A-Z][A-Z\d](?:[A-Za-z\d.]{0,3}|[A-Z]*\d+)$/;
const ROAD = /^[AN]\d{1,3}$/;
const POSTCODE = /^\d{4}[a-z]{2}$/i;
const POSTCODE_DIGITS = /^\d{4}$/;
const POSTCODE_LETTERS = /^[a-z]{2}$/i;
/** The end is looked for only behind a letter or digit, so a long row of dots is read once. Exported for the test of that. */
export const EDGES = /^[^\p{L}\p{N}'’]+|(?<=[\p{L}\p{N}])[^\p{L}\p{N}]+$/gu;

interface Token {
  /** As written, without the punctuation around it. */
  text: string;
  /** Lower case, unaccented. */
  word: string;
  kind: Kind;
  comma: boolean;
  /** The end of a sentence. */
  stop: boolean;
  /** "(NH)" */
  aside: boolean;
}

function kindOf(raw: string, text: string, word: string, capitals: boolean): Kind {
  const small = SMALL.get(word);
  if (small) return small;
  if (NUMBER.test(raw)) return "number";
  if (!NAME.test(raw)) return "word";
  // a question in capitals has no acronyms to see
  return !capitals && ACRONYM.test(text) ? "acronym" : "name";
}

function tokensOf(q: string): Token[] {
  const capitals = q === q.toUpperCase();
  return q.trim().split(/\s+/).map((raw) => {
    const text = raw.replace(EDGES, "");
    const word = norm(text);
    return { text, word, kind: kindOf(raw, text, word, capitals), comma: raw.endsWith(","), stop: /[.;:?!]["')]*$/.test(raw), aside: raw.startsWith("(") };
  });
}

/** "Natura 2000": a year right after a name belongs to it. */
function namedYear(ts: readonly Token[], i: number): boolean {
  const [name, year] = [ts[i], ts[i + 1]];
  return (name?.kind === "name" || name?.kind === "acronym") && year?.kind === "number" && YEAR_START.test(year.text) && !name.comma && !name.stop;
}

/** "1012 JS", and "1012 js" when that is no year with a small word. */
function isPostcode(digits: Token | undefined, letters: Token | undefined): boolean {
  if (!digits || !letters || SMALL.has(letters.word)) return false;
  if (!POSTCODE_DIGITS.test(digits.text) || !POSTCODE_LETTERS.test(letters.text)) return false;
  return letters.kind !== "word" || (!YEAR.test(digits.text) && terms(letters.word).length > 0);
}

/** Before the article, if any, at `i - 1` stands a word like "op". */
function afterWhere(ts: readonly Token[], i: number): boolean {
  const before = ts[i - 1]?.kind === "article" ? i - 2 : i - 1;
  return ts[before]?.kind === "where";
}

/** How much of a run of names counts as the place; tried from much to little until a topic is left, after `besideNames`. */
interface Reading {
  /** "van" and "voor" go before a place too. */
  from: boolean;
  /** Every name of a run, not only the one beside the house number. */
  run: boolean;
  /** "Laan van Meerdervoort 100" is one street. */
  link: boolean;
}

const WIDEST: Reading = { from: true, run: true, link: true };
const READINGS: readonly Reading[] = [WIDEST, { from: false, run: true, link: true }, { from: false, run: false, link: true }, { from: false, run: false, link: false }];

/** The name before the "van", "van de" or "ter" that ends at `j`; -1 when there is none. */
function linked(ts: readonly Token[], j: number): number {
  let k = j;
  while (k >= 0 && (ts[k]?.word === "van" || ts[k]?.kind === "article")) k--;
  return k < j && ts[k]?.kind === "name" && !ts[k]?.comma && !ts[k]?.stop ? k : -1;
}

/** The names directly before the house number at `i`. */
function street(ts: readonly Token[], i: number, r: Reading): number[] {
  const out: number[] = [];
  let j = i - 1;
  while (j >= 0) {
    const t = ts[j] as Token;
    if (t.comma || t.stop) break;
    if (t.kind === "name" && (r.run || !out.length)) {
      out.push(j--);
      continue;
    }
    const first = r.link && out.length ? linked(ts, j) : -1;
    if (first < 0) break;
    out.push(first);
    j = first - 1;
  }
  // in lower case only a word between "op" and the number is sure
  const lower = ts[i - 1]?.kind === "word" && !YEAR_START.test(ts[i]?.text ?? "") && afterWhere(ts, i - 1);
  return lower ? [i - 1] : out;
}

/** The number at `i`, when it is of an address or a coordinate, with the names before it; undefined for "Natura 2000". */
function numberPlace(ts: readonly Token[], i: number, r: Reading, place: ReadonlySet<number>): { at: number[]; address: boolean } | undefined {
  if (isPostcode(ts[i], ts[i + 1]) || POSTCODE.test(ts[i]?.text ?? "")) return { at: [i], address: true };
  if (namedYear(ts, i - 1) && !place.has(i - 1)) return undefined;
  const names = street(ts, i, r);
  return { at: [i, ...names], address: names.length > 0 || DECIMAL.test(ts[i]?.text ?? "") };
}

/** Whether a place stops after this token: after "in Utrecht, Bomenkap" it does, within "Dam 1, Amsterdam" it does not. */
function ends(ts: readonly Token[], i: number): boolean {
  const t = ts[i];
  return Boolean(t?.stop || (t?.comma && t.kind !== "number" && !isPostcode(ts[i - 1], t)));
}

/** After "op" or a house number: any name but "Natura 2000", and an acronym only as a street or road ("op DAM 1", "op N201"). */
function isPlaceName(ts: readonly Token[], i: number): boolean {
  const t = ts[i];
  if (namedYear(ts, i)) return LAST_CENTURY.test(ts[i + 1]?.text ?? "");
  return t?.kind === "name" || (t?.kind === "acronym" && (ts[i + 1]?.kind === "number" || ROAD.test(t.text)));
}

/** How many names after a small word are part of a place, when `open` were before it. */
function openAfter(kind: Kind, open: number, r: Reading): number {
  if (kind === "where" || (kind === "from" && r.from)) return Infinity;
  return kind === "article" || (kind === "join" && r.run) ? open : 0;
}

/** The tokens that say where. */
function placeTokens(ts: readonly Token[], r: Reading): Set<number> {
  const place = new Set<number>();
  let open = 0;
  for (const [i, t] of ts.entries()) {
    if (t.kind === "number") {
      const found = numberPlace(ts, i, r, place);
      for (const n of found?.at ?? []) place.add(n);
      open = found && (found.address || open > 0) ? (r.run ? Infinity : 1) : 0;
    } else if (isPostcode(ts[i - 1], t) || (t.aside && place.has(i - 1))) place.add(i);
    else if (open && isPlaceName(ts, i)) {
      place.add(i);
      open--;
    } else open = openAfter(t.kind, open, r);
    if (ends(ts, i)) open = 0;
  }
  return place;
}

/** The words of what is no place; the catalog knows "PM2.5" as one word. */
function wordsWithout(ts: readonly Token[], place: ReadonlySet<number>): string[] {
  const kept = ts.filter((t, i) => !place.has(i) && !SMALL.has(t.word) && !FILLER.has(t.word));
  return kept.flatMap((t) => (t.kind === "acronym" && t.word.includes(".") ? [t.word] : terms(t.text)));
}

/**
 * With a topic in lower case the names and roads are places: "bomenkap Utrecht", "over Utrecht met bomenkap". The first
 * word has its capital from the sentence, so it is such a topic too: "Bomenkap Utrecht". Empty without one.
 */
function besideNames(ts: readonly Token[]): string[] {
  const place = placeTokens(ts, WIDEST);
  for (const [i, t] of ts.entries()) if (i > 0 && (t.kind === "name" || ROAD.test(t.text)) && !namedYear(ts, i)) place.add(i);
  const rest = new Set([...ts.keys()].filter((i) => place.has(i) || (i > 0 && ts[i]?.kind !== "word")));
  return wordsWithout(ts, rest).length ? wordsWithout(ts, place) : [];
}

/** The question's words that say what the map is of; none when it only names a place. */
export function topicOnly(q: string): string[] {
  const ts = tokensOf(q);
  let words = besideNames(ts);
  for (const r of READINGS) {
    if (words.length) break;
    words = wordsWithout(ts, placeTokens(ts, r));
  }
  return [...new Set(words)];
}
