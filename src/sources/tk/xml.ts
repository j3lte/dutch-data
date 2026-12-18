/**
 * Text from the XML formats behind Kamer documents, without an XML parser (regex passes, each O(n)):
 * - official-publication XML (OEP schema: <kamerstuk><stuk><titel>…<al>, <al-groep> = signatories)
 * - WordprocessingML (word/document.xml inside a DOCX)
 * - VLOS stenogram XML (<activiteit> with <parlisid> = Activiteit.Nummer → <woordvoerder>/<interrumpant>)
 */
import { decode } from "../../lib/xml.ts";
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
const ACTIVITEIT_NR = /^\d{4}A\d+$/;
const ACTIVITEIT_SPLIT = /(?=<activiteit )/;
const SPEECH_OPEN = /<(woordvoerder|interrumpant)\b[^>]*>/g;
const SPEAKER_HEADER = /^[^\n]{0,120}:\n/;

/** Activiteit numbers in a VLOS document. */
function activiteitNummers(xml: string): string[] {
  const seen = new Set<string>();
  for (const m of xml.matchAll(PARLISID)) {
    const id = m[1] ?? "";
    // zaken inside an activiteit carry their own (mostly empty) parlisid; keep activiteit numbers only
    if (ACTIVITEIT_NR.test(id)) seen.add(id);
  }
  return [...seen];
}

/** The part of the verslag about one activiteit ("" when absent), or all of it. */
function activiteitBody(xml: string, parlisid?: string): string {
  if (!parlisid) return xml;
  const needle = `<parlisid>${parlisid}</parlisid>`;
  for (const part of xml.split(ACTIVITEIT_SPLIT)) if (part.includes(needle)) return part;
  return "";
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

/** Parse VLOS XML into speeches in document order. `parlisid` limits to one activiteit (2026A…). */
export function parseVlos(xml: string, parlisid?: string): Vlos {
  const speeches = speechesIn(activiteitBody(xml, parlisid));
  const titel = tagText(xml, "titel");
  const zaal = tagText(xml, "zaal");
  return {
    titel: titel ? decode(titel) : null,
    zaal: zaal ? decode(zaal) : null,
    datum: tagText(xml, "datum")?.slice(0, 10) ?? null,
    activiteiten: activiteitNummers(xml),
    speeches,
  };
}

/** Words one speaker spoke in one activiteit. Ministers and staatssecretarissen have a functie and no fractie. */
export interface SpeakerWords {
  naam: string;
  fractie: string | null;
  functie: string | null;
  woorden: number;
}

const AANHEF = /^(?:De heer|Mevrouw|Kamerlid|Minister|Staatssecretaris|Minister-president)\s+/i;
const WORD = /\S+/g;

function wordCount(s: string): number {
  return s.match(WORD)?.length ?? 0;
}

/** Words per speaker in document order of first speech; the chair's speeches (isvoorzitter) are left out. */
function speakerWords(speeches: readonly Speech[]): SpeakerWords[] {
  const by = new Map<string, SpeakerWords>();
  for (const x of speeches) {
    if (x.voorzitter) continue;
    const naam = x.spreker.replace(AANHEF, "");
    const key = `${naam}\u0000${x.fractie ?? ""}\u0000${x.functie ?? ""}`;
    let w = by.get(key);
    if (!w) {
      w = { naam, fractie: x.fractie, functie: x.functie, woorden: 0 };
      by.set(key, w);
    }
    w.woorden += wordCount(x.tekst);
  }
  return [...by.values()];
}

/**
 * Words per speaker for every activiteit (2026A…) in a VLOS document, in one pass over its <activiteit> parts. An
 * interruption counts for the interrupter. A number found in several parts keeps the first, as parseVlos does.
 */
export function wordsPerActiviteit(xml: string): Record<string, SpeakerWords[]> {
  const out: Record<string, SpeakerWords[]> = {};
  for (const part of xml.split(ACTIVITEIT_SPLIT)) {
    const nrs = activiteitNummers(part).filter((nr) => !Object.hasOwn(out, nr));
    if (!nrs.length) continue;
    const words = speakerWords(speechesIn(part));
    for (const nr of nrs) out[nr] = words;
  }
  return out;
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
