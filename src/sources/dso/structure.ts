/**
 * A `documentstructuur` reply of Presenteren v8 as a small flat index: the reply is up to 11 MB, the index is what gets
 * cached. A wId can not be derived from an article number (article 6.77 of Utrecht is `…__art_6.14`): look it up here.
 * Real documents have thousands of parts, so everything is linear.
 */
import { queryWords } from "../../lib/passages.ts";
import { norm } from "../../lib/text.ts";
import { firstElement, text as inlineText } from "../../lib/xml-scan.ts";
import { xmlToText } from "../../lib/xml-text.ts";
import { items } from "../../lib/items.ts";
import { addressesOf, addressKey } from "./addresses.ts";
import { str } from "./json.ts";

export interface Part {
  wId: string;
  /** "hoofdstuk", "afdeling", "artikel", "lid", "bijlage", "divisietekst", … */
  soort: string;
  nummer: string;
  titel: string;
  /** wId of the enclosing part; absent at the top. */
  ouder?: string;
  /** Own plain text, without that of the parts below it. */
  tekst: string;
  gereserveerd?: boolean;
  vervallen?: boolean;
}

/** The parts in document order, a part before the parts below it. */
export interface Structure {
  delen: Part[];
}

/** "niet begrepen": not a reference to a part; "niet gevonden": the document does not have the part referred to. */
export type Found = { deel: Part } | { meerdere: Part[] } | { reden: "niet begrepen" | "niet gevonden" };

export interface ContentsRow {
  wId: string;
  soort: string;
  nummer: string;
  titel: string;
  artikelen: number;
  gereserveerd?: boolean;
  vervallen?: boolean;
}

export interface Contents {
  delen: ContentsRow[];
  /** Articles in no chapter and no appendix. */
  buitenHoofdstukken: number;
}

export interface SearchResult {
  delen: Part[];
  /** "nummer": the words referred to a part that the document has, so no text was searched. */
  op: "nummer" | "tekst";
}

interface Component {
  type?: string;
  identificatie?: string;
  kop?: string;
  inhoud?: string;
  gereserveerd?: boolean;
  vervallen?: boolean;
  _embedded?: { documentComponenten?: unknown };
}

/** BEGRIP repeats a definition that the text above it already holds; the toelichting is not a rule. */
const SKIPPED = new Set(["begrip", "toelichting"]);
/** STOP writes these with a capital, which the generic converter does not take as a block. */
const STOP_BLOCK = /<\/(?:Al|Tussenkop|Titel|title)>/g;
const LIST_NUMBER = /<\/LiNummer>/g;
const TERM = /<\/Term>/g;
/** A paragraph that ends a table cell must not break the row. */
const CELL_END = /<\/Al>\s*<\/entry>/g;
const SPACES = /\s+/g;
/** A figure holds no text: without a mark the sentence that points at it reads as complete. */
const FIGURE_END = /<\/Figuur>/g;

function children(c: Component): Component[] {
  return items<Component>(c._embedded?.documentComponenten);
}

function inhoudText(xml: string): string {
  return xmlToText(xml.replace(FIGURE_END, "<Al>[afbeelding]</Al></Figuur>").replace(CELL_END, "</entry>").replace(LIST_NUMBER, " ").replace(TERM, ": ").replace(STOP_BLOCK, "</al>"));
}

function headingField(kop: string, tag: string): string {
  return inlineText(firstElement(kop, tag)?.inner ?? "").replace(SPACES, " ");
}

function partOf(c: Component, soort: string, ouder: string | undefined): Part {
  const kop = str(c.kop);
  return {
    wId: str(c.identificatie),
    soort,
    nummer: headingField(kop, "Nummer"),
    titel: headingField(kop, "Opschrift"),
    ...(ouder ? { ouder } : {}),
    tekst: inhoudText(str(c.inhoud)),
    ...(c.gereserveerd ? { gereserveerd: true } : {}),
    ...(c.vervallen ? { vervallen: true } : {}),
  };
}

function collect(c: Component, ouder: string | undefined, out: Part[]): void {
  const soort = str(c.type).toLowerCase();
  if (SKIPPED.has(soort)) return;
  // the body only wraps the chapters; a component without an id can not be referred to
  const own = soort !== "lichaam" && str(c.identificatie) !== "" ? partOf(c, soort, ouder) : undefined;
  if (own) out.push(own);
  for (const child of children(c)) collect(child, own?.wId ?? ouder, out);
}

export function reduceStructure(json: unknown): Structure {
  const reply = json as { _embedded?: { documentComponenten?: unknown } } | undefined;
  const delen: Part[] = [];
  for (const c of items<Component>(reply?._embedded?.documentComponenten)) collect(c, undefined, delen);
  return { delen };
}

export function indexParts(s: Structure): Map<string, Part> {
  return new Map(s.delen.map((d) => [d.wId, d]));
}

/** The article, or in a document without articles the divisietekst, that a part belongs to. */
export function unitOf(index: ReadonlyMap<string, Part>, wId: string): Part | undefined {
  let part = index.get(wId);
  while (part && part.soort !== "artikel" && part.soort !== "divisietekst") part = part.ouder ? index.get(part.ouder) : undefined;
  return part;
}

function heading(p: Part): string {
  const label = p.soort.charAt(0).toUpperCase() + p.soort.slice(1);
  const named = p.soort === "divisietekst" ? [p.nummer, p.titel] : [label, p.nummer, p.titel];
  return named.filter((x) => x !== "").join(" ");
}

/** A part as lines: a lid starts with its number, everything else with its heading. */
function lines(p: Part): string[] {
  if (p.soort === "lid") return [`${p.nummer} ${p.tekst}`.trim()];
  return [heading(p), p.tekst].filter((x) => x !== "");
}

/** The text of every article (or divisietekst) with the leden below it, by wId, in document order. */
export function unitTexts(s: Structure): Map<string, string> {
  const index = indexParts(s);
  const collected = new Map<string, string[]>();
  for (const part of s.delen) {
    const unit = unitOf(index, part.wId);
    if (!unit) continue;
    const got = collected.get(unit.wId);
    if (got) got.push(...lines(part));
    else collected.set(unit.wId, lines(part));
  }
  return new Map([...collected].map(([wId, l]) => [wId, l.join("\n")]));
}

/** A part with everything below it; "" when the document does not have it. */
export function partText(s: Structure, wId: string): string {
  const below = new Set([wId]);
  const out: string[] = [];
  for (const part of s.delen) {
    if (part.wId !== wId && !(part.ouder && below.has(part.ouder))) continue;
    below.add(part.wId);
    out.push(...lines(part));
  }
  return out.join("\n");
}

const REFERENCE = /^(?:(hoofdstuk|afdeling|paragraaf|subparagraaf|subsubparagraaf|divisietekst|divisie|artikel|art\.|art|bijlage|§)\s*)?(\S+?)(?:\s+(.+?))??(?:,?\s+lid\s+(\S+))?$/;
/** "4", "22.158", "3:4", a roman number or one letter; a trailing dot is allowed. */
const PART_NUMBER = /^(?:\d[\w.:-]*|[ivxlcdm]+|[a-z])\.*$/;
const END_DOTS = /\.+$/;
const PARAGRAPHS = ["paragraaf", "subparagraaf", "subsubparagraaf"];
/** Which kinds of part a word before the number can mean. */
const KINDS: Record<string, readonly string[]> = { art: ["artikel"], "art.": ["artikel"], "§": PARAGRAPHS };

function numberKey(s: string): string {
  return norm(s).replace(END_DOTS, "");
}

interface Reference {
  kinds?: readonly string[];
  nummer: string;
  /** The heading written after the number, as `addressKey` gives it. */
  titel?: string;
  lid?: string;
}

/** "22.158", "artikel 22.158 Slot lid 2", "hoofdstuk 4", "§ 5.1", "bijlage I"; undefined when the words are no such thing. */
function referenceOf(text: string): Reference | undefined {
  const [, word, number = "", titel, lid] = REFERENCE.exec(norm(text)) ?? [];
  if (!PART_NUMBER.test(number)) return undefined;
  if (lid !== undefined && word !== undefined && !word.startsWith("art")) return undefined;
  const kinds = word === undefined ? undefined : (KINDS[word] ?? [word]);
  return { ...(kinds ? { kinds } : {}), nummer: numberKey(number), ...(titel === undefined ? {} : { titel: addressKey(titel) }), ...(lid === undefined ? {} : { lid: numberKey(lid) }) };
}

function lidOf(s: Structure, articles: readonly Part[], lid: string): Part[] {
  const ids = new Set(articles.filter((a) => a.soort === "artikel").map((a) => a.wId));
  return s.delen.filter((d) => d.soort === "lid" && ids.has(d.ouder ?? "") && numberKey(d.nummer) === lid);
}

/** What a part is called when no other has the same: by kind and number, else by its title. */
function baseName(p: Part): string {
  return p.nummer ? `${p.soort} ${p.nummer}` : p.titel || p.soort;
}

/** What each part that is not a lid is called in an answer. */
export function addresses(s: Structure): Map<Part, string> {
  return addressesOf(
    s.delen.filter((d) => d.soort !== "lid"),
    baseName,
  );
}

/** Every name an answer can give: `addresses`, and each lid by its article. */
export function partNames(s: Structure): Map<Part, string> {
  const names = addresses(s);
  const byId = new Map([...names].map(([part, name]) => [part.wId, name]));
  const leden = s.delen.filter((d) => d.soort === "lid");
  const base = (d: Part): string => `${byId.get(d.ouder ?? "") ?? ""} lid ${d.nummer.replace(END_DOTS, "")}`.trim();
  for (const [lid, name] of addressesOf(leden, base)) names.set(lid, name);
  return names;
}

const ARTICLE_WORD = /^artikel /;

/** The part an answer named: by its name, by that with its heading, or an article by its number alone. */
function addressed(s: Structure, onderdeel: string): Part | undefined {
  const wanted = addressKey(onderdeel);
  for (const [part, address] of partNames(s)) {
    const names = [address, `${address} ${part.titel}`, ...(part.soort === "artikel" ? [address.replace(ARTICLE_WORD, "")] : [])];
    if (names.some((n) => addressKey(n) === wanted)) return part;
  }
  return undefined;
}

/** All parts that would have this name if they were the only one. */
function namesakes(s: Structure, onderdeel: string): Part[] {
  const wanted = addressKey(onderdeel);
  return s.delen.filter((d) => d.soort !== "lid" && addressKey(baseName(d)) === wanted);
}

/**
 * A bare number matches any kind of part ("22.1" can be an afdeling and an artikel), so several matches are all
 * returned, unless one of them is the only article with it. Leden repeat their numbers per article: only found through
 * "lid".
 */
function numbered(s: Structure, { kinds, nummer, titel, lid }: Reference): Part[] {
  const named = s.delen.filter(
    (d) => d.soort !== "lid" && (!kinds || kinds.includes(d.soort)) && numberKey(d.nummer) === nummer && (titel === undefined || addressKey(d.titel) === titel),
  );
  return lid === undefined ? named : lidOf(s, named, lid);
}

export function findPart(s: Structure, onderdeel: string): Found {
  const exact = addressed(s, onderdeel);
  if (exact) return { deel: exact };
  const ref = referenceOf(onderdeel);
  const byNumber = ref ? numbered(s, ref) : [];
  const hits = byNumber.length ? byNumber : namesakes(s, onderdeel);
  const [first, second] = hits;
  if (!first) return { reden: ref ? "niet gevonden" : "niet begrepen" };
  return second ? { meerdere: hits } : { deel: first };
}

interface Query {
  ref?: Reference;
  words: string[];
}

/**
 * A bare "4" can be anything and is searched as text: a reference needs a kind, a lid or a dotted number. Words after
 * the number make it a search for those words too.
 */
function queryOf(zoek: string): Query {
  const ref = referenceOf(zoek);
  const meant = ref && ref.titel === undefined && (ref.kinds || ref.lid !== undefined || /[.:]/.test(ref.nummer));
  return { ...(meant ? { ref } : {}), words: queryWords(zoek) };
}

function hasNumber(part: Part, number: string): boolean {
  const own = numberKey(part.nummer);
  return own === number || own.startsWith(`${number}.`);
}

/**
 * For an article or a bare number: the articles with that number and those below it, or with a lid the article alone.
 * For a chapter, paragraph or appendix: that part and everything under it.
 */
function referred(s: Structure, { kinds, nummer, lid }: Reference): Part[] {
  if (!kinds || kinds.includes("artikel")) {
    return s.delen.filter((d) => d.soort === "artikel" && (lid === undefined ? hasNumber(d, nummer) : numberKey(d.nummer) === nummer));
  }
  const inside = new Set<string>();
  // document order: a part comes before what is under it
  return s.delen.filter((d) => {
    const named = kinds.includes(d.soort) && numberKey(d.nummer) === nummer;
    if (!named && !inside.has(d.ouder ?? "")) return false;
    inside.add(d.wId);
    return d.soort !== "lid";
  });
}

function hasWords(text: string, words: readonly string[]): boolean {
  if (words.length === 0) return false;
  const folded = norm(text);
  return words.every((w) => folded.includes(w));
}

/** Whether a part's own number, or its own heading and text, match the search. */
export function partMatches(part: Part, zoek: string): boolean {
  const { ref, words } = queryOf(zoek);
  const numbered = ref !== undefined && (!ref.kinds || ref.kinds.includes(part.soort)) && hasNumber(part, ref.nummer);
  return numbered || hasWords(lines(part).join(" "), words);
}

/**
 * A reference to a part ("artikel 4", "6.76 lid 2", "§ 5.1") finds it when the document has it. Otherwise the parts that
 * contain all words in their number, heading or text: articles with their leden, and divisieteksten (a visie or a
 * programma has no articles, and finding nothing there would read as "not mentioned"), and text that stands outside
 * those, in a chapter or bijlage.
 */
export function searchParts(s: Structure, zoek: string): SearchResult {
  const { ref, words } = queryOf(zoek);
  const numbered = ref ? referred(s, ref) : [];
  if (numbered.length > 0) return { delen: numbered, op: "nummer" };
  const index = indexParts(s);
  const texts = unitTexts(s);
  const delen = s.delen.filter((part) => {
    const unit = texts.get(part.wId);
    if (unit !== undefined) return hasWords(unit, words);
    return part.tekst !== "" && !unitOf(index, part.wId) && hasWords(lines(part).join(" "), words);
  });
  return { delen, op: "tekst" };
}

function topOf(index: ReadonlyMap<string, Part>, part: Part, soort: string): Part | undefined {
  let at: Part | undefined = part;
  while (at && at.soort !== soort) at = at.ouder ? index.get(at.ouder) : undefined;
  return at;
}

/** The hoofdstuk a part lies in. */
export function chapterOf(index: ReadonlyMap<string, Part>, part: Part): Part | undefined {
  return topOf(index, part, "hoofdstuk");
}

function rowOf(d: Part, artikelen: number): ContentsRow {
  const { wId, soort, nummer, titel, gereserveerd, vervallen } = d;
  return { wId, soort, nummer, titel, artikelen, ...(gereserveerd ? { gereserveerd } : {}), ...(vervallen ? { vervallen } : {}) };
}

const CONTAINERS = new Set(["hoofdstuk", "bijlage"]);

/**
 * Chapters and appendices, and what stands at the top beside them, with the number of articles in each. Without chapters
 * that is every top part; with chapters, loose articles are only counted.
 */
export function contents(s: Structure): Contents {
  const index = indexParts(s);
  const chaptered = s.delen.some((d) => d.soort === "hoofdstuk");
  const delen = s.delen.filter((d) => CONTAINERS.has(d.soort) || (!d.ouder && (!chaptered || d.soort !== "artikel")));
  const counts = new Map<string, number>(delen.map((d) => [d.wId, 0]));
  let buitenHoofdstukken = 0;
  for (const part of s.delen) {
    if (part.soort !== "artikel") continue;
    let inContainer = false;
    for (let at: Part | undefined = part; at; at = at.ouder ? index.get(at.ouder) : undefined) {
      const count = counts.get(at.wId);
      if (count !== undefined) counts.set(at.wId, count + 1);
      inContainer ||= CONTAINERS.has(at.soort);
    }
    if (!inContainer) buitenHoofdstukken++;
  }
  return { delen: delen.map((d) => rowOf(d, counts.get(d.wId) ?? 0)), buitenHoofdstukken };
}
