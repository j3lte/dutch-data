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

export type Found = { deel: Part } | { meerdere: Part[] };

export interface ContentsRow {
  wId: string;
  soort: string;
  nummer: string;
  titel: string;
  artikelen: number;
  gereserveerd?: boolean;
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

function children(c: Component): Component[] {
  return items<Component>(c._embedded?.documentComponenten);
}

function inhoudText(xml: string): string {
  return xmlToText(xml.replace(CELL_END, "</entry>").replace(LIST_NUMBER, " ").replace(TERM, ": ").replace(STOP_BLOCK, "</al>"));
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

const REFERENCE = /^(?:(hoofdstuk|afdeling|paragraaf|subparagraaf|subsubparagraaf|artikel|art\.|art|bijlage)\s+)?(\S+)$/;
const END_DOTS = /\.+$/;

function numberKey(s: string): string {
  return norm(s).replace(END_DOTS, "");
}

/**
 * "22.158", "artikel 22.158", "hoofdstuk 4", "bijlage I". A bare number matches any kind of part ("22.1" can be an
 * afdeling and an artikel), so several matches are all returned. Leden repeat their numbers per article: never matched.
 */
export function findPart(s: Structure, onderdeel: string): Found | undefined {
  const match = REFERENCE.exec(norm(onderdeel));
  if (!match) return undefined;
  const soort = match[1]?.startsWith("art") ? "artikel" : match[1];
  const nummer = numberKey(match[2] ?? "");
  const hits = s.delen.filter((d) => d.soort !== "lid" && (!soort || d.soort === soort) && numberKey(d.nummer) === nummer);
  const [first, second] = hits;
  if (!first) return undefined;
  return second ? { meerdere: hits } : { deel: first };
}

/**
 * The articles that contain all words in their number, heading or text. Divisieteksten count too: a visie or a
 * programma has no articles, and finding nothing there would read as "not mentioned".
 */
export function searchParts(s: Structure, zoek: string): Part[] {
  const words = queryWords(zoek);
  if (words.length === 0) return [];
  const index = indexParts(s);
  const out: Part[] = [];
  for (const [wId, text] of unitTexts(s)) {
    const folded = norm(text);
    const part = index.get(wId);
    if (part && words.every((w) => folded.includes(w))) out.push(part);
  }
  return out;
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

/** Chapters and appendices with the number of articles in each. */
export function contents(s: Structure): ContentsRow[] {
  const index = indexParts(s);
  const counts = new Map<string, number>();
  for (const part of s.delen) {
    const chapter = part.soort === "artikel" ? chapterOf(index, part) : undefined;
    if (chapter) counts.set(chapter.wId, (counts.get(chapter.wId) ?? 0) + 1);
  }
  return s.delen
    .filter((d) => d.soort === "hoofdstuk" || d.soort === "bijlage")
    .map((d) => ({ wId: d.wId, soort: d.soort, nummer: d.nummer, titel: d.titel, artikelen: counts.get(d.wId) ?? 0, ...(d.gereserveerd ? { gereserveerd: true } : {}) }));
}
