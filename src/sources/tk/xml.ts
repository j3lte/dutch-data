/**
 * Text from the XML formats behind Kamer documents, without an XML parser (regex passes, each O(n)):
 * - official-publication XML (OEP schema: <kamerstuk><stuk><titel>…<al>, <al-groep> = signatories)
 * - WordprocessingML (word/document.xml inside a DOCX)
 * - VLOS stenogram XML (<activiteit> with <parlisid> = Activiteit.Nummer → <woordvoerder>/<interrumpant>)
 */
import { pushTo } from "../../lib/multimap.ts";
import { closedElements, closedPart, decode, replaceClosed, type ElementPattern } from "../../lib/xml.ts";
import { xmlToText } from "../../lib/xml-text.ts";
import { ACTIVITEIT_NR_XML } from "./numbers.ts";
import type { Verslag, Vergadering } from "./model.ts";

const TAG = /<[^>]+>/g;
const BOM = /^\uFEFF/;

export function stripBom(s: string): string {
  return s.replace(BOM, "");
}

export interface MotieParts {
  constaterende: string[];
  overwegende: string[];
  dictum: string[];
  indieners: string[];
}

const CONSTATERENDE = /^constaterende\b/i;
const OVERWEGENDE = /^(overwegende|van mening|is van mening|van oordeel|gelet op|concluderende|voorts overwegende)\b/i;
const DICTUM = /^(verzoekt|roept|spreekt|draagt|besluit|stelt|wijst|betreurt|keurt|onderschrijft|vraagt|zegt)\b/i;
const AL_GROEP = /<al-groep>([\s\S]*?)<\/al-groep>/g;
const AL = /<al>([\s\S]*?)<\/al>/g;

/** Names in the last <al-groep> of publication XML: a motie's signatories. */
export function signatories(xml: string): string[] {
  let last: string | undefined;
  for (const m of closedPart(xml, "</al-groep>").matchAll(AL_GROEP)) last = m[1];
  if (!last) return [];
  const out: string[] = [];
  for (const m of closedPart(last, "</al>").matchAll(AL)) out.push(decode(replaceClosed(m[1] ?? "", ">", TAG, "")).trim());
  return out;
}

type Clause = "constaterende" | "overwegende" | "dictum";

/** "en gaat over tot de orde van de dag", which ends the last clause (in PDF text it can itself wrap). */
const SLOT = /^en gaat over tot\b/i;
/** The same formula inside a line; in full, so "en gaat over tot actie" in a clause does not end it. */
const INLINE_SLOT = /\ben\s+gaat\s+over\s+tot\s+de\s+orde\b/i;
/** A line after which a new sentence may start; a comma is where visual lines wrap, so it does not count. */
const CLAUSE_END = /[;.:]$/;
/** Openers that no wrapped line starts with by chance: they open a clause whatever precedes them. */
const ALWAYS = /^(constaterende|overwegende)\b/i;
/** A dictum opener naming who is addressed, or the Kamer speaking: after a comma it opens a clause inside a sentence. */
const ADDRESSED =
  /^((verzoekt|vraagt|roept|draagt)\s+(\S+\s+){0,3}?(regering|kabinet|presidium|staatssecretaris(sen)?|ministers?|bewinds(persoon|personen|lieden)|kamer|rekenkamer|voorzitter|(in)?formateurs?|commissie)\b|spreekt\s+(als\s+haar\s+(mening|oordeel)|haar\b|zich\s+uit\b|uit\b|(de|het|zijn)\s+(\S+\s+){1,3}?uit\b)|zegt\s+(het|haar|zijn)\s+vertrouwen\b)/i;
/** A line of running text: after the closing formula only signatories follow, so there the PDF's text is out of order. */
const RUNNING_TEXT = /^[a-z]\S*(\s+\S+){4,}$/;
/** The rest of a closing formula that wraps. */
const SLOT_REST = /\borde\b/i;
/** Page footer of a Kamerstuk PDF: it can fall in the middle of a clause. */
const FOOTER = /^(kst-\d[\w-]*$|ISSN\s+\d|[‘’']s-Gravenhage\s+\d{4}|Tweede Kamer, vergaderjaar\s+\d{4})/;
const PAGE_NUMBER = /^\d{1,3}$/;

function opens(line: string): Clause | undefined {
  if (CONSTATERENDE.test(line)) return "constaterende";
  if (OVERWEGENDE.test(line)) return "overwegende";
  return DICTUM.test(line) ? "dictum" : undefined;
}

/** Drop the trailing blank lines, and before them a page number: a number with a blank line above it. */
function trimPageEnd(out: string[]): void {
  while (out.length && !out.at(-1)) out.pop();
  if (!PAGE_NUMBER.test(out.at(-1) ?? "") || out.at(-2)) return;
  out.pop();
  while (out.length && !out.at(-1)) out.pop();
}

/**
 * PDF lines without page footers, and without the blank lines and page numbers around them. After a footer at most one
 * number line is a page number, and only with a blank line after it: else it is part of the sentence.
 */
function withoutFooters(lines: readonly string[]): string[] {
  const out: string[] = [];
  let footer = false;
  let numbered = false;
  for (const [i, l] of lines.entries()) {
    if (FOOTER.test(l)) {
      if (!footer) trimPageEnd(out);
      footer = true;
      numbered = false;
    } else if (footer && !l) {
      continue;
    } else if (footer && !numbered && PAGE_NUMBER.test(l) && !lines[i + 1]) {
      numbered = true;
    } else {
      out.push(l);
      footer = false;
    }
  }
  return out;
}

/** What precedes the closing formula on line i ("" when it starts there); undefined when it does not start there. */
function beforeSlot(lines: readonly string[], i: number): string | undefined {
  const line = lines[i] ?? "";
  if (SLOT.test(line)) return "";
  const at = INLINE_SLOT.exec(`${line} ${lines[i + 1] ?? ""} ${lines[i + 2] ?? ""}`)?.index;
  return at !== undefined && at < line.length ? line.slice(0, at).trim() : undefined;
}

/**
 * The clause line `l` opens. In PDF text "vraagt", "stelt" and "van mening" also start wrapped lines, so inside a
 * sentence they open none; only an addressed dictum after a comma does. An XML paragraph is a whole line.
 */
function opener(l: string, previous: string | undefined): Clause | undefined {
  const kind = l ? opens(l) : undefined;
  if (!kind || previous === undefined || ALWAYS.test(l)) return kind;
  return previous.endsWith(",") && ADDRESSED.test(l) ? kind : undefined;
}

/** Whether running text follows the closing formula on line `end`: a scan's text layer can hold its pieces shuffled. */
function outOfOrder(lines: readonly string[], end: number): boolean {
  return lines.slice(end + 1).some((l) => RUNNING_TEXT.test(l) && !SLOT_REST.test(l));
}

/** Whole clauses up to the closing formula; undefined without it, or when PDF text is out of order. */
function wholeClauses(lines: readonly string[], visualLines: boolean): [Clause, string][] | undefined {
  const out: [Clause, string[]][] = [];
  /** The line before, when the sentence runs on from it. */
  let open: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const head = beforeSlot(lines, i);
    const l = head ?? (lines[i] as string);
    const kind = opener(l, visualLines && out.length > 0 ? open : undefined);
    if (kind) out.push([kind, [l]]);
    else if (l) out.at(-1)?.[1].push(l);
    if (head !== undefined) return visualLines && outOfOrder(lines, i) ? undefined : out.map(([k, parts]) => [k, parts.join(" ")]);
    open = !l || CLAUSE_END.test(l) ? undefined : l;
  }
  return undefined;
}

/** One line per clause: each XML paragraph is one. */
function lineClauses(lines: readonly string[]): [Clause, string][] {
  const out: [Clause, string][] = [];
  for (const l of lines) {
    const kind = opens(l);
    if (kind) out.push([kind, l]);
  }
  return out;
}

/**
 * A motie's clauses: `constaterende …`, `overwegende …`, dictum (`verzoekt de regering …`, `spreekt uit …`), each up to
 * the next opener or the closing formula. `indieners` come from signatories(). `visualLines` (PDF text): a line is not
 * a paragraph, so without the closing formula nothing is returned rather than a cut dictum.
 */
export function motieParts(text: string, indieners?: string[]): MotieParts;
export function motieParts(text: string, indieners: string[], visualLines: boolean): MotieParts | undefined;
export function motieParts(text: string, indieners: string[] = [], visualLines = false): MotieParts | undefined {
  const lines = text.split("\n").map((l) => l.trim());
  const clauses = wholeClauses(visualLines ? withoutFooters(lines) : lines, visualLines) ?? (visualLines ? undefined : lineClauses(lines));
  if (!clauses) return undefined;
  const res: MotieParts = { constaterende: [], overwegende: [], dictum: [], indieners };
  for (const [kind, line] of clauses) res[kind].push(line);
  return res;
}

// ---------- VLOS stenogram ----------

export interface Speech {
  spreker: string;
  /** objectid of the <spreker>: stable per person across verslagen. Absent in parses cached before it existed. */
  persoon?: string | null;
  fractie: string | null;
  functie: string | null;
  voorzitter: boolean;
  tijd: string | null;
  /** markeertijdbegin/-eind as written: Amsterdam wall clock without offset ("2026-12-09T10:16:12"). */
  begin: string | null;
  eind: string | null;
  tekst: string;
}

export interface Vlos {
  titel: string | null;
  /** The vergadering's room ("Plenaire zaal", "Troelstrazaal"): Debat Direct streams per room. */
  zaal: string | null;
  /** The vergadering's day, YYYY-MM-DD. */
  datum: string | null;
  /** Activiteit numbers (2026A…) found in the verslag. */
  activiteiten: string[];
  speeches: Speech[];
}

const tagPatterns = new Map<string, ElementPattern>();

/** First <tag>…</tag> content; one compiled pattern per tag name. */
function tagText(s: string, tag: string): string | undefined {
  let p = tagPatterns.get(tag);
  if (!p) {
    p = { start: new RegExp(`<${tag}(?=[\\s>])`, "g"), close: new RegExp(`</${tag}>`, "g") };
    tagPatterns.set(tag, p);
  }
  for (const e of closedElements(s, p)) return e.inner;
  return undefined;
}

const PARLISID = /<parlisid>([^<]+)<\/parlisid>/g;
const ACTIVITEIT_SPLIT = /(?=<activiteit )/;
const SPEECH_OPEN = /<(woordvoerder|interrumpant)\b[^>]*>/g;
const SPREKER_ID = /<spreker\b[^<>]*\bobjectid="([^"]+)"/;
const SPEAKER_HEADER = /^[^\n]{0,120}:(?:\n|$)/;

/** Activiteit numbers in a VLOS document. */
function activiteitNummers(xml: string): string[] {
  const seen = new Set<string>();
  for (const m of xml.matchAll(PARLISID)) {
    const id = m[1] ?? "";
    // zaken inside an activiteit carry their own (mostly empty) parlisid; keep activiteit numbers only
    if (ACTIVITEIT_NR_XML.test(id)) seen.add(id);
  }
  return [...seen];
}

/** The part of the verslag about one activiteit ("" when absent), or all of it. */
function activiteitBody(xml: string, parlisid?: string): string {
  if (!parlisid) return xml;
  return activiteitParts(splitActiviteiten(xml), parlisid).join("");
}

const OWN_PARLISID = /<parlisid>(\d{4}A\d+)<\/parlisid>/;

interface ActiviteitPart {
  /** The activiteit's own number: the first <parlisid> after <activiteit>; later ones are zaken or mentions. */
  own: string | undefined;
  body: string;
}

function splitActiviteiten(xml: string): ActiviteitPart[] {
  const out: ActiviteitPart[] = [];
  for (const body of xml.split(ACTIVITEIT_SPLIT)) out.push({ own: OWN_PARLISID.exec(body)?.[1], body });
  return out;
}

/**
 * A lookup from an activiteit number to the indices of its <activiteit> parts, in order: a debate resumed after the
 * Regeling van werkzaamheden or a schorsing is a second part with the same number (APB 2025A05180 on 2025-09-17). A
 * number that is no part's own falls back to the parts that mention it.
 */
function activiteitPartIndexes(parts: readonly ActiviteitPart[]): (parlisid: string) => number[] {
  const own = new Map<string, number[]>();
  const mentioned = new Map<string, number[]>();
  parts.forEach((p, i) => {
    if (p.own) pushTo(own, p.own, i);
    for (const nr of new Set(Array.from(p.body.matchAll(PARLISID), (m) => m[1] ?? ""))) pushTo(mentioned, nr, i);
  });
  return (parlisid) => own.get(parlisid) ?? mentioned.get(parlisid) ?? [];
}

function activiteitParts(parts: readonly ActiviteitPart[], parlisid: string): string[] {
  return activiteitPartIndexes(parts)(parlisid).map((i) => (parts[i] as ActiviteitPart).body);
}

/** One speech segment (from its tag to the next speech tag); null when it has no text. */
function parseSpeech(seg: string): Speech | null {
  const tekst = tagText(seg, "tekst");
  if (!tekst) return null;
  const sp = tagText(seg, "spreker") ?? "";
  const aanhef = tagText(sp, "aanhef");
  const verslagnaam = tagText(sp, "verslagnaam");
  const fractie = tagText(sp, "fractie");
  const naam = [aanhef, verslagnaam].filter(Boolean).join(" ");
  const begin = tagText(seg, "markeertijdbegin") ?? null;
  return {
    spreker: decode(naam),
    persoon: SPREKER_ID.exec(seg)?.[1] ?? null,
    fractie: fractie ? decode(fractie) : null,
    functie: fractie ? null : (tagText(sp, "functie") ?? null),
    voorzitter: tagText(seg, "isvoorzitter") === "true",
    tijd: begin?.slice(11, 16) ?? null,
    begin,
    eind: tagText(seg, "markeertijdeind") ?? null,
    // drop the "De heer X (PVV):" / "De voorzitter:" header line
    tekst: xmlToText(tekst).replace(SPEAKER_HEADER, ""),
  };
}

/** Speeches in a piece of VLOS XML, in document order. */
function speechesIn(body: string): Speech[] {
  const starts: number[] = [];
  for (const m of closedPart(body, ">").matchAll(SPEECH_OPEN)) starts.push(m.index);
  const speeches: Speech[] = [];
  for (let i = 0; i < starts.length; i++) {
    // a segment runs to the next speech tag: an <interrumpant> nested in a <woordvoerder> ends the latter's text
    const sp = parseSpeech(body.slice(starts[i], starts[i + 1] ?? body.length));
    if (sp) speeches.push(sp);
  }
  return speeches;
}

/** Title, room, day and activiteit numbers of a VLOS document. */
function vlosHeader(xml: string): Omit<Vlos, "speeches"> {
  const titel = tagText(xml, "titel");
  const zaal = tagText(xml, "zaal");
  return {
    titel: titel ? decode(titel) : null,
    zaal: zaal ? decode(zaal) : null,
    datum: tagText(xml, "datum")?.slice(0, 10) ?? null,
    activiteiten: activiteitNummers(xml),
  };
}

/** Parse VLOS XML into speeches in document order. `parlisid` limits to one activiteit (2026A…). */
export function parseVlos(xml: string, parlisid?: string): Vlos {
  return { ...vlosHeader(xml), speeches: speechesIn(activiteitBody(xml, parlisid)) };
}

/** Words one speaker spoke in one activiteit. Ministers and staatssecretarissen have a functie and no fractie. */
export interface SpeakerWords {
  naam: string;
  /** The speaker's objectid in VLOS: the same person across verslagen (not a Persoon id). */
  persoon: string | null;
  fractie: string | null;
  functie: string | null;
  woorden: number;
}

const AANHEF = /^(?:De heer|Mevrouw|Kamerlid|Minister|Staatssecretaris|Minister-president)\s+/i;
const WORD = /\S+/g;

/** Words in a text: runs of non-whitespace. The one counter for tk_transcript and tk_speaking_stats. */
export function wordCount(s: string): number {
  return s.match(WORD)?.length ?? 0;
}

/** Words per speaker in document order of first speech; the chair's speeches (isvoorzitter) are left out. */
function speakerWords(speeches: readonly Speech[]): SpeakerWords[] {
  const by = new Map<string, SpeakerWords>();
  for (const x of speeches) {
    if (x.voorzitter) continue;
    const naam = x.spreker.replace(AANHEF, "");
    const persoon = x.persoon ?? null;
    const key = `${persoon ?? naam}\u0000${x.fractie ?? ""}\u0000${x.functie ?? ""}`;
    let w = by.get(key);
    if (!w) {
      w = { naam, persoon, fractie: x.fractie, functie: x.functie, woorden: 0 };
      by.set(key, w);
    }
    w.woorden += wordCount(x.tekst);
  }
  return [...by.values()];
}

/** A motion read out (Motietekst) and the chair's note on it ("Zij krijgt nr. …", Motieinfo): not counted as speech. */
const MOTIE_GROUP = /<alineagroep type="Motie(?:tekst|info)">[\s\S]*?<\/alineagroep>/g;

function withoutMoties(xml: string): string {
  return replaceClosed(xml, "</alineagroep>", MOTIE_GROUP, "");
}

/**
 * Words per speaker for every activiteit (2026A…) in a VLOS document, summed over all its own <activiteit> parts (a
 * resumed debate has several); a part counts only for its own number, never for one it merely mentions. An
 * interruption counts for the interrupter; motion texts are left out.
 */
export function wordsPerActiviteit(xml: string): Record<string, SpeakerWords[]> {
  const parts = splitActiviteiten(xml);
  return partWords(parts, (p) => speechesIn(withoutMoties(p.body)));
}

/** `wordsPerActiviteit` over split parts; `spoken` gives a part's speeches without the motion texts. */
function partWords(parts: readonly ActiviteitPart[], spoken: (p: ActiviteitPart, i: number) => readonly Speech[]): Record<string, SpeakerWords[]> {
  const speeches = new Map<string, Speech[]>();
  for (const [i, p] of parts.entries()) {
    if (!p.own) continue;
    let list = speeches.get(p.own);
    if (!list) {
      list = [];
      speeches.set(p.own, list);
    }
    for (const x of spoken(p, i)) list.push(x);
  }
  const out: Record<string, SpeakerWords[]> = {};
  for (const [nr, list] of speeches) out[nr] = speakerWords(list);
  return out;
}

/**
 * One verslag parsed once: what tk_transcript (speeches) and tk_speaking_stats (words) both read. Every speech is
 * stored once, in its <activiteit> part; `index` says which parts make up an activiteit (see `verslagSpeeches`).
 */
export interface VerslagParse extends Omit<Vlos, "speeches"> {
  /** Speeches per <activiteit> part of the verslag, in document order. */
  parts: Speech[][];
  /** Per activiteit number the indices into `parts` (as parseVlos(xml, nr) reads them). */
  index: Record<string, number[]>;
  /** Words per speaker per activiteit, as wordsPerActiviteit gives them. */
  words: Record<string, SpeakerWords[]>;
}

export function parseVerslag(xml: string): VerslagParse {
  const parts = splitActiviteiten(xml);
  const head = vlosHeader(xml);
  const index: Record<string, number[]> = {};
  const indexes = activiteitPartIndexes(parts);
  for (const nr of head.activiteiten) index[nr] = indexes(nr);
  const speeches = parts.map((p) => speechesIn(p.body));
  // a part without motion text reads the same for the word count: only the others are parsed a second time
  const words = partWords(parts, (p, i) => {
    const spoken = withoutMoties(p.body);
    return spoken === p.body ? (speeches[i] as Speech[]) : speechesIn(spoken);
  });
  return { ...head, parts: speeches, index, words };
}

/** Every speech of a parsed verslag in document order, or the speeches of one activiteit (undefined when it is not in it). */
export function verslagSpeeches(p: VerslagParse, parlisid?: string): Speech[] | undefined {
  if (!parlisid) return p.parts.flat();
  return p.index[parlisid]?.flatMap((i) => p.parts[i] ?? []);
}

const SOORT_RANK: Record<string, number> = { Eindpublicatie: 0, Voorpublicatie: 1, Tussenpublicatie: 2 };

export interface VerslagCandidate extends Verslag {
  vergadering: Vergadering;
}

/** Candidate verslagen, best first: Eind > Voor > Tussen publicatie, newest GewijzigdOp first. */
export function rankVerslagen(vergaderingen: readonly Vergadering[]): VerslagCandidate[] {
  const out: VerslagCandidate[] = [];
  for (const v of vergaderingen) for (const r of v.Verslag ?? []) out.push({ ...r, vergadering: v });
  return out.sort(
    (a, b) => (SOORT_RANK[a.Soort ?? ""] ?? 9) - (SOORT_RANK[b.Soort ?? ""] ?? 9) || String(b.GewijzigdOp).localeCompare(String(a.GewijzigdOp)),
  );
}
