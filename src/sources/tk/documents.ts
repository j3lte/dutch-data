/**
 * Document lookup and text: official-publication XML first (clean, structured; appears a few days after
 * registration), else the document's own PDF/DOCX. Stenograms: Vergadering → Verslag (VLOS XML).
 */
import { Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { fromPure, inputError, type SourceUnavailable, type UpstreamError } from "../../core/errors.ts";
import { Upstream } from "../../core/http/upstream.ts";
import { kamerstuk } from "./analysis.ts";
import type { Document, DocumentPublicatie, Vergadering, Verslag } from "./model.ts";
import { BASE, dateRange, isGuid, list, ND, SOURCE_ID, TTL, type Tk, type TkFn, type TkError } from "./odata.ts";
import { DOC_NR, ZAAK_NR } from "./numbers.ts";
import { and, lit } from "../../lib/odata.ts";
import type { PdfText } from "../../core/pdf-text.ts";
import { fileToText } from "./files.ts";
import { PLENARY } from "./video-match.ts";
import { parseVerslag, rankVerslagen, signatories, stripBom, verslagSpeeches, type SpeakerWords, type VerslagCandidate, type VerslagParse, type Vlos } from "./xml.ts";
import { xmlToText } from "../../lib/xml-text.ts";

export const REFERENCE_HINT = 'Use a document number (2026D12345), a zaak number (2026Z12345), a kamerstuk ("36600-VII nr 12" or "37020-XIV-87") or a GUID.';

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

const DOC_SELECT = "Id,Nummer,Soort,Onderwerp,Titel,Datum,Ondernummer,ContentType,ContentLength";
const DOC_EXPAND =
  `Kamerstukdossier($filter=${ND};$select=Nummer,Toevoeging),` +
  `HuidigeDocumentVersie($select=Id;$expand=DocumentPublicatie($filter=${ND};$select=Id,DocumentType,Identifier)),` +
  `BijlageDocument($filter=${ND};$select=Id,Nummer,Soort,Onderwerp,ContentType,ContentLength)`;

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
  if (DOC_NR.test(s)) return `Nummer eq ${lit(s.toUpperCase())}`;
  if (ZAAK_NR.test(s)) return `Zaak/any(z: z/Nummer eq ${lit(s.toUpperCase())})`;
  const ks = parseKamerstuk(s);
  if (ks) return `Ondernummer eq ${ks.volgnummer} and ${kamerstukClause(ks)}`;
  throw inputError(`can't parse document reference "${q}"`, REFERENCE_HINT);
}

/**
 * Resolve a reference to one Document row with its publications and bijlagen (1 call). The chosen row is cached, so
 * "not found" is a failure and never stored: a number that appears upstream later is found on the next call.
 */
export const resolveDocument = Effect.fn("tk.resolveDocument")(function* (q: string): TkFn<Document> {
  const filter = yield* fromPure(() => and(ND, documentFilter(q)));
  const cache = yield* Cache;
  const lookup = Effect.gen(function* () {
    const { rows } = yield* list<Document>("Document", { $filter: filter, $select: DOC_SELECT, $expand: DOC_EXPAND, $orderby: "Datum,Id" }, 10);
    if (!rows.length) return yield* inputError(`no document found for "${q}"`, `${REFERENCE_HINT} Find numbers with tk_search or tk_fulltext_search.`);
    // for a zaak prefer the document whose Soort is a main kind (Motie, Amendement, Brief …), not a bijlage
    return rows.find((r) => r.Soort !== "Bijlage") ?? (rows[0] as Document);
  });
  // v5: prefix, because this key is not a URL: a Document row stored by the v4 code (other field names) must never be served here
  return yield* cache.cached({ source: SOURCE_ID, key: `v5:doclookup:${filter}`, ttlSeconds: TTL.documentLookup }, lookup);
});

export function kamerstukRef(d: Document): string | null {
  return kamerstuk(d.Kamerstukdossier?.[0], d.Ondernummer);
}

export function resourceUrl(d: Document): string {
  return `${BASE}/Document/${d.Id}/resource`;
}

export const fetchXmlText = Effect.fn("tk.fetchXmlText")(function* (url: string): Effect.fn.Return<string, UpstreamError | SourceUnavailable, Upstream> {
  const up = yield* Upstream;
  return stripBom(yield* up.text({ source: SOURCE_ID, url, timeoutMs: 60_000 }));
});

export interface DocText {
  text: string;
  bron: string;
  /** Signatories from publication XML (<al-groep>); used for a motie's indieners. */
  ondertekenaars?: string[];
}

/** Best available text: publication XML (cached long) else the document's PDF/DOCX (cached a week). */
export const documentText = Effect.fn("tk.documentText")(function* (d: Document): Effect.fn.Return<DocText, TkError, Upstream | Cache | PdfText> {
  const cache = yield* Cache;
  let pub: DocumentPublicatie | undefined;
  for (const p of d.HuidigeDocumentVersie?.DocumentPublicatie ?? []) {
    if (p.DocumentType === "Xml") {
      pub = p;
      break;
    }
  }
  if (pub) {
    const { Id, Identifier } = pub;
    const read = Effect.map(fetchXmlText(`${BASE}/DocumentPublicatie/${Id}/resource`), (xml): DocText => ({
      text: xmlToText(xml),
      bron: `publicatie-xml (${Identifier})`,
      ondertekenaars: signatories(xml),
    }));
    return yield* cache.cached({ source: SOURCE_ID, key: `pubxml:${Id}`, ttlSeconds: TTL.publication, staleSeconds: TTL.publicationStale }, read);
  }
  if (!d.ContentType) return yield* inputError(`document ${d.Nummer ?? d.Id} has no file`, "Check its metadata with tk_document.");
  const file = fileToText(resourceUrl(d), d.ContentType);
  return yield* cache.cached({ source: SOURCE_ID, key: `filetext:${d.Id}:${d.ContentLength ?? ""}`, ttlSeconds: TTL.fileText }, file);
});

// ---------- verslagen ----------

const VERSLAG_EXPAND = `Verslag($filter=${ND};$select=Id,Soort,Status,GewijzigdOp)`;

export function vergaderingen(filter: string): Tk<Vergadering[]> {
  return Effect.map(
    list<Vergadering>("Vergadering", { $filter: filter, $select: "Id,Titel,Soort", $expand: VERSLAG_EXPAND }, 50, TTL.vergadering),
    (r) => r.rows,
  );
}

export function vergaderingById(id: string): Tk<Vergadering[]> {
  return Effect.map(
    list<Vergadering>("Vergadering", { $filter: and(ND, `Id eq ${id}`), $select: "Id,Titel,Soort", $expand: VERSLAG_EXPAND }, 1, TTL.vergadering),
    (r) => r.rows,
  );
}

/** Which kind of vergadering holds an activiteit: Stemmingen, Vragenuur and the like are plenary too, not commissie. */
export function vergaderingSoort(activiteitSoort: string | null | undefined): "Plenair" | "Commissie" {
  return PLENARY.test(activiteitSoort ?? "") ? "Plenair" : "Commissie";
}

/**
 * A day's verslagen to search for an activiteit with title `titel`, best first: vergaderingen of the preferred `soort`
 * ("Plenair" or "Commissie"; the other kind stays as fallback), then one with the same title, then the plenary one.
 */
export const dayVerslagen = Effect.fn("tk.dayVerslagen")(function* (titel: string | null, d0: string, soort?: "Plenair" | "Commissie"): TkFn<VerslagCandidate[]> {
  const all = yield* vergaderingen(and(ND, ...dateRange("Datum", d0, d0)));
  const t = (titel ?? "").toLowerCase();
  const keyed = [];
  for (const v of all) {
    const plenair = v.Soort === "Plenair" ? 1 : 0;
    keyed.push({ v, kind: soort && plenair === (soort === "Plenair" ? 1 : 0) ? 1 : 0, same: (v.Titel ?? "").trim().toLowerCase() === t ? 1 : 0, plenair });
  }
  keyed.sort((x, y) => y.kind - x.kind || y.same - x.same || y.plenair - x.plenair);
  const cands: VerslagCandidate[] = [];
  for (const k of keyed) for (const c of rankVerslagen([k.v])) cands.push(c);
  return cands;
});

export interface ParsedVerslag extends Vlos {
  /** false when the verslag does not contain the requested activiteit. */
  found: boolean;
}

/**
 * One stenogram download per Verslag id + GewijzigdOp, parsed once into every activiteit's speeches and word counts:
 * a corrected version gets a new stamp, so a stale parse is never served. Readers select from it.
 */
const verslagParse = Effect.fn("tk.verslagParse")(function* (v: Verslag): TkFn<VerslagParse> {
  // verslag4: every speech once, per part (verslag3 stored them twice; verslag2 was per activiteit)
  const key = `verslag4:${v.Id}:${v.GewijzigdOp ?? ""}`;
  const cache = yield* Cache;
  return yield* cache.cached({ source: SOURCE_ID, key, ttlSeconds: TTL.verslag }, Effect.map(fetchXmlText(`${BASE}/Verslag/${v.Id}/resource`), parseVerslag));
});

/** Parsed stenogram, cut to one activiteit when `parlisid` is given. */
export const parsedVerslag = Effect.fn("tk.parsedVerslag")(function* (v: Verslag, parlisid?: string): TkFn<ParsedVerslag> {
  const p = yield* verslagParse(v);
  const head = { titel: p.titel, zaal: p.zaal, datum: p.datum, activiteiten: p.activiteiten };
  const speeches = verslagSpeeches(p, parlisid);
  if (!parlisid) return { found: true, ...head, speeches: speeches ?? [] };
  return speeches ? { found: true, ...head, speeches } : { found: false, titel: null, zaal: null, datum: null, activiteiten: [], speeches: [] };
});

/**
 * Words per speaker per activiteit of one verslag. Cached on its own small key (the same fetch fills both) so
 * tk_speaking_stats over many debates never decodes the multi-MB parse.
 */
export const verslagWords = Effect.fn("tk.verslagWords")(function* (v: Verslag): TkFn<Record<string, SpeakerWords[]>> {
  const cache = yield* Cache;
  const read = Effect.map(verslagParse(v), (p) => p.words);
  return yield* cache.cached({ source: SOURCE_ID, key: `verslagwoorden3:${v.Id}:${v.GewijzigdOp ?? ""}`, ttlSeconds: TTL.verslag }, read);
});
