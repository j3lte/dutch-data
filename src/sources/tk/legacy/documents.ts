// Promise copy for the tk tools still in the old registry (tools/documents.ts, tools/video.ts) until Task 23 ports them: delete then.
/**
 * Document lookup and text: official-publication XML first (clean, structured; appears a few days after
 * registration), else the document's own PDF/DOCX. Stenograms: Vergadering → Verslag (VLOS XML).
 */
import { cached } from "../../../cache.ts";
import { ToolInputError } from "../../../errors.ts";
import { readText, request } from "../../../http-client.ts";
import { kamerstuk } from "../analysis.ts";
import { fileToText } from "../files.ts";
import type { Document, Vergadering, Verslag } from "../model.ts";
import { BASE, isGuid, list, ND, SOURCE_ID, TTL } from "./odata.ts";
import { and, lit } from "../../../lib/odata.ts";
import { parseVlos, signatories, stripBom, xmlToText, type Vlos } from "../xml.ts";

export const REFERENCE_HINT =
  'Use a document number (2026D12345), a zaak number (2026Z12345), a kamerstuk ("36600-VII nr 12" or "37020-XIV-87") or a GUID.';

const ZAAK_NR = /^\d{4}Z\d+$/i;
const DOC_NR = /^\d{4}D\d+$/i;
/** 36600-VII nr 12, 36600-VII nr. 12, 36600-VII-12, 37097 nr 5 */
const KAMERSTUK = /^(\d+)(?:-([A-Z0-9]+))?(?:\s*(?:nr\.?|-)\s*|-)(\d+)$/i;

export interface KamerstukRef {
  dossier: number;
  toevoeging: string | null;
  volgnummer: number;
}

export function parseKamerstuk(q: string): KamerstukRef | null {
  const m = KAMERSTUK.exec(q.trim());
  if (!m) return null;
  return { dossier: Number(m[1]), toevoeging: m[2] ? m[2].toUpperCase() : null, volgnummer: Number(m[3]) };
}

export function isZaakNummer(q: string): boolean {
  return ZAAK_NR.test(q);
}

export function isDocumentNummer(q: string): boolean {
  return DOC_NR.test(q);
}

const DOC_SELECT = "Id,DocumentNummer,Soort,Onderwerp,Titel,Datum,Volgnummer,ContentType,ContentLength";
const DOC_EXPAND =
  `Kamerstukdossier($filter=${ND};$select=Nummer,Toevoeging),` +
  `HuidigeDocumentVersie($select=Id;$expand=DocumentPublicatie($filter=${ND};$select=Id,DocumentType,Identifier)),` +
  `BijlageDocument($filter=${ND};$select=Id,DocumentNummer,Soort,Onderwerp,ContentType,ContentLength)`;

/**
 * Lambda on Kamerstukdossier for a kamerstuk's dossier. Without a toevoeging it must be the dossier without one:
 * `k/Nummer eq 36600` alone would also match every 36600-* begroting.
 */
export function kamerstukClause(ks: KamerstukRef): string {
  return `Kamerstukdossier/any(k: k/Nummer eq ${ks.dossier} and k/Toevoeging ${ks.toevoeging ? `eq ${lit(ks.toevoeging)}` : "eq null"})`;
}

/** OData filter for a document reference (2026D…, guid, kamerstuk, or zaak 2026Z…). */
export function documentFilter(q: string): string {
  const s = q.trim();
  if (isGuid(s)) return `Id eq ${s}`;
  if (DOC_NR.test(s)) return `DocumentNummer eq ${lit(s.toUpperCase())}`;
  if (ZAAK_NR.test(s)) return `Zaak/any(z: z/Nummer eq ${lit(s.toUpperCase())})`;
  const ks = parseKamerstuk(s);
  if (ks) return `Volgnummer eq ${ks.volgnummer} and ${kamerstukClause(ks)}`;
  throw new ToolInputError(`can't parse document reference "${q}"`, REFERENCE_HINT);
}

/** Resolve a reference to one Document row with its publications and bijlagen (1 call). */
export async function resolveDocument(q: string): Promise<Document> {
  const { rows } = await list<Document>(
    "Document",
    { $filter: and(ND, documentFilter(q)), $select: DOC_SELECT, $expand: DOC_EXPAND, $orderby: "Datum" },
    10,
  );
  if (!rows.length) throw new ToolInputError(`no document found for "${q}"`, `${REFERENCE_HINT} Find numbers with tk_search or tk_fulltext_search.`);
  // for a zaak prefer the document whose Soort is a main kind (Motie, Amendement, Brief …), not a bijlage
  for (const r of rows) if (r.Soort !== "Bijlage") return r;
  return rows[0] as Document;
}

export function kamerstukRef(d: Document): string | null {
  return kamerstuk(d.Kamerstukdossier?.[0], d.Volgnummer);
}

export function resourceUrl(d: Document): string {
  return `${BASE}/Document/${d.Id}/resource`;
}

export async function fetchXmlText(url: string): Promise<string> {
  const opts = { source: SOURCE_ID, timeoutMs: 60_000 };
  return stripBom(await readText(await request(url, opts), opts));
}

export interface DocText {
  text: string;
  bron: string;
  /** Signatories from publication XML (<al-groep>); used for a motie's indieners. */
  ondertekenaars?: string[];
}

/** Best available text: publication XML (cached long) else the document's PDF/DOCX (cached a week). */
export async function documentText(d: Document): Promise<DocText> {
  const pubs = d.HuidigeDocumentVersie?.DocumentPublicatie ?? [];
  let xmlPub: (typeof pubs)[number] | undefined;
  for (const p of pubs) {
    if (p.DocumentType === "Xml") {
      xmlPub = p;
      break;
    }
  }
  if (xmlPub) {
    const pub = xmlPub;
    return cached(SOURCE_ID, `pubxml:${pub.Id}`, TTL.publication, async () => {
      const xml = await fetchXmlText(`${BASE}/DocumentPublicatie/${pub.Id}/resource`);
      return { text: xmlToText(xml), bron: `publicatie-xml (${pub.Identifier})`, ondertekenaars: signatories(xml) };
    });
  }
  if (!d.ContentType) throw new ToolInputError(`document ${d.DocumentNummer ?? d.Id} has no file`, "Check its metadata with tk_document.");
  const url = resourceUrl(d);
  const type = d.ContentType;
  return cached(SOURCE_ID, `filetext:${d.Id}:${d.ContentLength ?? ""}`, TTL.fileText, () => fileToText(url, type));
}

// ---------- verslagen ----------

const VERSLAG_EXPAND = `Verslag($filter=${ND};$select=Id,Soort,Status,GewijzigdOp)`;

export function vergaderingen(filter: string): Promise<Vergadering[]> {
  return list<Vergadering>("Vergadering", { $filter: filter, $select: "Id,Titel,Soort", $expand: VERSLAG_EXPAND }, 50, TTL.vergadering).then(
    (r) => r.rows,
  );
}

export function vergaderingById(id: string): Promise<Vergadering[]> {
  return list<Vergadering>("Vergadering", { $filter: and(ND, `Id eq ${id}`), $select: "Id,Titel,Soort", $expand: VERSLAG_EXPAND }, 1, TTL.vergadering).then(
    (r) => r.rows,
  );
}

export interface ParsedVerslag extends Vlos {
  /** false when the verslag does not contain the requested activiteit. */
  found: boolean;
}

/**
 * Parsed stenogram (optionally cut to one activiteit), cached per Verslag id + GewijzigdOp: a corrected version
 * gets a new stamp, so a stale parse is never served.
 */
export function parsedVerslag(v: Verslag, parlisid?: string): Promise<ParsedVerslag> {
  // verslag2: parses before 2026-12-17 lacked begin/eind, zaal and datum
  const key = `verslag2:${v.Id}:${v.GewijzigdOp ?? ""}:${parlisid ?? "*"}`;
  return cached(SOURCE_ID, key, TTL.verslag, async () => {
    const xml = await fetchXmlText(`${BASE}/Verslag/${v.Id}/resource`);
    if (parlisid && !xml.includes(`<parlisid>${parlisid}</parlisid>`)) return { found: false, titel: null, zaal: null, datum: null, activiteiten: [], speeches: [] };
    return { found: true, ...parseVlos(xml, parlisid) };
  });
}
