/**
 * Text from the XML formats behind Kamer documents, without an XML parser (regex passes, each O(n)):
 * - official-publication XML (OEP schema: <kamerstuk><stuk><titel>…<al>, <al-groep> = signatories)
 * - WordprocessingML (word/document.xml inside a DOCX)
 * - VLOS stenogram XML (<activiteit> with <parlisid> = Activiteit.Nummer → <woordvoerder>/<interrumpant>)
 */
import { decode } from "../../lib/xml.ts";
import { ACTIVITEIT_NR_XML } from "./numbers.ts";
import type { Verslag, Vergadering } from "./model.ts";

const METADATA = /<metadata>[\s\S]*?<\/metadata>/g;
const XML_DECL = /<\?xml[^>]*>/g;
const WS = /\s+/g;
const BLOCK =
  /<\/(al|titel|kop|tussenkop|li|tekstregel|alinea|alineaitem|regel|row|p|h\d|stuknr|datumtekst|dossiernummer|ondertekening|naam|functie|w:p)>/g;
const BR = /<(br|w:br)\s*\/?>/g;
const TAB = /<w:tab\/>/g;
const CELL = /<\/entry>/g;
const TAG = /<[^>]+>/g;
const HSPACE = /[ \t\u00a0]+/g;
const LINE_EDGES = / *\n */g;
const BLANK_LINES = /\n{3,}/g;
const BOM = /^\uFEFF/;

export function stripBom(s: string): string {
  return s.replace(BOM, "");
}

/** Generic XML → readable text: block elements become lines, table cells " | ". */
export function xmlToText(xml: string): string {
  return decode(
    xml
      .replace(METADATA, "")
      .replace(XML_DECL, "")
      .replace(WS, " ") // layout whitespace in XML is insignificant
      .replace(BLOCK, "\n")
      .replace(BR, "\n")
      .replace(TAB, "\t")
      .replace(CELL, " | ")
      .replace(TAG, ""),
  )
    .replace(HSPACE, " ")
    .replace(LINE_EDGES, "\n")
    .replace(BLANK_LINES, "\n\n")
    .trim();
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
  for (const m of xml.matchAll(AL_GROEP)) last = m[1];
  if (!last) return [];
  const out: string[] = [];
  for (const m of last.matchAll(AL)) out.push(decode((m[1] ?? "").replace(TAG, "")).trim());
  return out;
}

/**
 * A motie's clauses: `constaterende …`, `overwegende …`, dictum (`verzoekt de regering …`, `spreekt uit …`).
 * Works on publication-XML text; `indieners` come from signatories().
 */
export function motieParts(text: string, indieners: string[] = []): MotieParts {
  const res: MotieParts = { constaterende: [], overwegende: [], dictum: [], indieners };
  for (const raw of text.split("\n")) {
    const l = raw.trim();
    if (!l) continue;
    if (CONSTATERENDE.test(l)) res.constaterende.push(l);
    else if (OVERWEGENDE.test(l)) res.overwegende.push(l);
    else if (DICTUM.test(l)) res.dictum.push(l);
  }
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

const tagRes = new Map<string, RegExp>();

/** First <tag>…</tag> content; one compiled RegExp per tag name. */
function tagText(s: string, tag: string): string | undefined {
  let re = tagRes.get(tag);
  if (!re) {
    re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`);
    tagRes.set(tag, re);
  }
  return re.exec(s)?.[1];
}

const PARLISID = /<parlisid>([^<]+)<\/parlisid>/g;
const ACTIVITEIT_SPLIT = /(?=<activiteit )/;
const SPEECH_OPEN = /<(woordvoerder|interrumpant)\b[^>]*>/g;
const SPREKER_ID = /<spreker\b[^>]*\bobjectid="([^"]+)"/;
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
 * Indices of every <activiteit> part of one activiteit, in order: a debate resumed after the Regeling van
 * werkzaamheden or a schorsing is a second part with the same number (APB 2025A05180 on 2025-09-17). A number that is
 * no part's own falls back to the parts that mention it.
 */
function activiteitPartIndexes(parts: readonly ActiviteitPart[], parlisid: string): number[] {
  const own: number[] = [];
  parts.forEach((p, i) => {
    if (p.own === parlisid) own.push(i);
  });
  if (own.length) return own;
  const needle = `<parlisid>${parlisid}</parlisid>`;
  const mentioned: number[] = [];
  parts.forEach((p, i) => {
    if (p.body.includes(needle)) mentioned.push(i);
  });
  return mentioned;
}

function activiteitParts(parts: readonly ActiviteitPart[], parlisid: string): string[] {
  return activiteitPartIndexes(parts, parlisid).map((i) => (parts[i] as ActiviteitPart).body);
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
  for (const m of body.matchAll(SPEECH_OPEN)) starts.push(m.index);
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

/**
 * Words per speaker for every activiteit (2026A…) in a VLOS document, summed over all its own <activiteit> parts (a
 * resumed debate has several); a part counts only for its own number, never for one it merely mentions. An
 * interruption counts for the interrupter; motion texts are left out.
 */
export function wordsPerActiviteit(xml: string): Record<string, SpeakerWords[]> {
  const parts = splitActiviteiten(xml);
  const speeches = new Map<string, Speech[]>();
  for (const p of parts) {
    if (!p.own) continue;
    let list = speeches.get(p.own);
    if (!list) {
      list = [];
      speeches.set(p.own, list);
    }
    for (const x of speechesIn(p.body.replace(MOTIE_GROUP, ""))) list.push(x);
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
  for (const nr of head.activiteiten) index[nr] = activiteitPartIndexes(parts, nr);
  return { ...head, parts: parts.map((p) => speechesIn(p.body)), index, words: wordsPerActiviteit(xml) };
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
