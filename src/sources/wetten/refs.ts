import { isDay } from "../../lib/dates.ts";

export interface ArtikelRef {
  artikel: string;
  /** "Bijlage 2": the artikel of that bijlage, not of the law itself. */
  bijlage?: string;
  lid?: string;
  onderdeel?: string;
}

/** `peildatum`: the id's `&g=` date (the version it cites), when that is a real day. */
export type JciRef = { bwbId: string; ref?: ArtikelRef; peildatum?: string };

export type WetInput = { bwbId: string } | { jci: JciRef } | { name: string; boek?: string };

// Artikel numbers: "3:4", "6:162", "1a", three parts ("2.3.5", Wmo 2015, Wlz, Jeugdwet) and Roman ones
// (wijzigingswetten). Two dotted parts are not matched here: they are suggested as colons, never converted.
const ARTIKEL_PREFIX = /^(?:artikel|art\.?)\s+/i;
const ARTIKEL_REF =
  /^(\d+[a-z]*(?::\d+[a-z]*|(?:\.\d+[a-z]*){2,})?|[ivxl]+)(?:\s+lid\s+(\d+[a-z]*))?(?:\s+(?:sub|onder|onderdeel)\s+([a-z0-9]+))?$/i;
/** A bijlage is asked for by its label: "Lijst I", "Bijlage 2", "Tabel A". */
export const BIJLAGE_REF = /^(?:bijlage|lijst|tabel)(?:\s+\S.*)?$/i;
const BIJLAGE_LINK = /^(?:bijlage|lijst|tabel)(?:\s+([A-Z0-9.]+))?$/i;
/** "Bijlage 2 artikel 5": an artikel of a bijlage, numbered apart from the law's own. */
const IN_BIJLAGE_REF = /^((?:bijlage|lijst|tabel)(?:\s+\S+?)?)\s+(?:artikel|art\.?)\s+(.+)$/i;
const ONE_TOKEN = /^\S+$/;
const DOTTED_ARTIKEL = /^(\d+[a-z]*)\.(\d+[a-z]*)(\s.*)?$/i;
const JCI_URL = /(?:^|\/)jci\d+\.\d+:c:(BWBR\d{7})((?:&[^&\s]*)*)/i;
const BWB_ID = /^BWBR\d{7}$/i;
const BW_BOEK = /^bw\s*(?:boek\s*)?([1-8])$/i;

export function parseArtikelRef(s: string): { ref: ArtikelRef } | { suggestion: string } | { error: string } {
  const text = s.trim().replace(ARTIKEL_PREFIX, "").trim();
  if (text === "") return { error: "Geen artikelnummer opgegeven. Voorbeeld: '6:162', 'artikel 3:4 lid 2'." };
  const within = inBijlageRef(text);
  if (within) return { ref: within };
  if (BIJLAGE_REF.test(text)) return { ref: { artikel: text } };
  const m = ARTIKEL_REF.exec(text);
  if (m?.[1]) return { ref: buildRef(m[1], m[2], m[3]) };
  const dotted = DOTTED_ARTIKEL.exec(text);
  if (dotted?.[1] && dotted[2]) return { suggestion: `${dotted[1]}:${dotted[2]}${dotted[3] ?? ""}` };
  return { error: `Onbekend artikelformaat '${s.trim()}'. Voorbeeld: '6:162', 'artikel 3:4 lid 2 sub b'.` };
}

/** A bijlage numbers as it likes: "2.1" is taken as written there. */
function inBijlageRef(text: string): ArtikelRef | undefined {
  const m = IN_BIJLAGE_REF.exec(text);
  if (!m?.[1] || !m[2]) return undefined;
  const a = ARTIKEL_REF.exec(m[2]);
  if (a?.[1]) return { ...buildRef(a[1], a[2], a[3]), bijlage: m[1] };
  return ONE_TOKEN.test(m[2]) ? { artikel: m[2], bijlage: m[1] } : undefined;
}

function buildRef(artikel: string, lid?: string, onderdeel?: string): ArtikelRef {
  const ref: ArtikelRef = { artikel };
  if (lid) ref.lid = lid;
  if (onderdeel) ref.onderdeel = onderdeel;
  return ref;
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export function parseJci(s: string): JciRef | undefined {
  const m = JCI_URL.exec(s.trim());
  if (!m?.[1]) return undefined;
  const bwbId = m[1].toUpperCase();
  const params = new Map<string, string>();
  for (const part of (m[2] ?? "").split("&")) {
    const eq = part.indexOf("=");
    if (eq > 0) params.set(part.slice(0, eq).toLowerCase(), safeDecode(part.slice(eq + 1)));
  }
  const out: JciRef = { bwbId };
  const bijlage = params.get("bijlage");
  const artikel = params.get("artikel") ?? (bijlage ? `bijlage ${bijlage}` : undefined);
  if (artikel) out.ref = buildRef(artikel, params.get("lid"), params.get("onderdeel"));
  if (out.ref && bijlage && params.has("artikel")) out.ref.bijlage = `Bijlage ${bijlage}`;
  const g = params.get("g");
  if (g && isDay(g)) out.peildatum = g;
  return out;
}

export function parseWetInput(s: string): WetInput {
  const text = s.trim();
  if (BWB_ID.test(text)) return { bwbId: text.toUpperCase() };
  const jci = parseJci(text);
  if (jci) return { jci };
  const bw = BW_BOEK.exec(text);
  if (bw?.[1]) return { name: "bw", boek: bw[1] };
  return { name: text };
}

function artikelPart(artikel: string): string {
  return `&artikel=${encodeURIComponent(artikel).replaceAll("%3A", ":")}`;
}

function bijlagePart(label: string): string {
  const nr = BIJLAGE_LINK.exec(label)?.[1];
  return nr ? `&bijlage=${nr}` : "";
}

/** What a link names besides the regeling: an artikel, a bijlage, or an artikel of one. */
export type LinkTarget = string | { bijlage: string; artikel?: string };

/** A bijlage without a number in its label can't be named: the regeling, never the law's own artikel of that number. */
function inBijlagePart(bijlage: string, artikel: string | undefined): string {
  const part = bijlagePart(bijlage);
  return part && artikel ? `${part}${artikelPart(artikel)}` : part;
}

/** `&artikel=`, `&bijlage=` with its number, or both. */
function linkPart(target: LinkTarget): string {
  if (typeof target !== "string") return inBijlagePart(target.bijlage, target.artikel);
  const within = IN_BIJLAGE_REF.exec(target);
  if (within?.[1] && within[2]) return inBijlagePart(within[1], within[2]);
  return BIJLAGE_REF.test(target) ? bijlagePart(target) : artikelPart(target);
}

/**
 * wetten.overheid.nl deep link (Juriconnect): the regeling, or one artikel or bijlage of it, as in force on `peildatum`. `&g=` only
 * for a past date: without it the site shows the version in force now, which is what a link for today means, and
 * what a later date gets too (its version is not known yet).
 */
export function jciUrl(bwbId: string, artikel: LinkTarget | undefined, peildatum: string, today: string): string {
  const art = artikel ? linkPart(artikel) : "";
  const g = peildatum >= today ? "" : `&g=${peildatum}`;
  return `https://wetten.overheid.nl/jci1.3:c:${bwbId}${art}${g}`;
}
