/**
 * One ruling: GET /uitspraken/content?id=<ECLI>[&return=META] → RDF metadata + inhoudsindicatie + full text.
 *
 * Document shape (schema 2012 + live checks 2026-12-15):
 *   rdf:RDF › rdf:Description (no rdf:about)  = the ECLI register: identifier, modified, issued (ECLI creation, NOT
 *             publication), creator, date (uitspraakdatum), zaaknummer, type, procedure (0..n), subject, spatial,
 *             relation (@psi:type — the tech doc's psi:typeRelatie is wrong), references, hasVersion, replaces
 *   rdf:RDF › rdf:Description rdf:about=…     = only when text is published: issued = publicatiedatum, abstract
 *   inhoudsindicatie?, (uitspraak | conclusie)?  DocBook subset; section/@role = procesverloop|overwegingen|beslissing
 * Unknown ECLI → 404. Judges are not in the metadata (only in the text: "gewezen door …").
 */
import { Clock, Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { CacheStore } from "../../core/cache/store.ts";
import { fromPure, inputError, type ToolInputError, UpstreamError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { BASE, cachedFor, DOC_STALE_S, DOC_TTL, getXml, isNotFound, SOURCE, type RechtspraakError } from "./client.ts";
import { closedPart } from "../../lib/xml.ts";
import { attr, elements, firstElement, firstText, plainText, rootElement, text, type XmlElement } from "../../lib/xml-scan.ts";

export interface Relatie {
  ecli: string;
  /** psi:type tail: hogerBeroep, cassatie, conclusie, … (values in Waardelijst/FormeleRelaties). */
  soort: string;
  /** eerdereAanleg | latereAanleg. */
  aanleg: string | null;
  gevolg: string | null;
  label: string;
}

/** dcterms:references: Wetsverwijzing (bwb:resourceIdentifier = Juriconnect id) or Verwijzing (ecli:resourceIdentifier). */
export interface Verwijzing {
  soort: "wet" | "uitspraak" | "overig";
  tekst: string;
  id: string | null;
  url: string | null;
}

/** section/@role values of the rechtspraak-1.0 schema (the only roles it allows). */
export const DELEN = ["procesverloop", "overwegingen", "beslissing"] as const;
export type Deel = (typeof DELEN)[number];
const DEEL_SET: ReadonlySet<string> = new Set(DELEN);

export interface Doc {
  ecli: string;
  type?: string;
  instantie?: string;
  instantieUri?: string;
  /** Uitspraakdatum (or "Datum genomen" for conclusies). */
  datum?: string;
  /** Publication on rechtspraak.nl (issued of the text description); absent without published text. */
  publicatiedatum?: string;
  gewijzigd?: string;
  zaaknummers: string[];
  procedures: string[];
  rechtsgebieden: string[];
  zittingsplaats?: string;
  alias?: string;
  relaties: Relatie[];
  vindplaatsen: string[];
  vervangt?: string[];
  vervangenDoor?: string;
  verwijzingen?: Verwijzing[];
  /** deeplink.rechtspraak.nl (or tuchtrecht.overheid.nl for tuchtrecht). */
  url?: string;
  samenvatting?: string;
  afbeeldingen?: string[];
  tekst?: string;
  delen?: Partial<Record<Deel, string>>;
}

/**
 * What the cache keeps of a section role: where its text sits in `tekst` (`[start, end)`), or the text itself when it
 * is not a slice of it (adjacent sections of one role are joined with a blank line, which the whole text may not
 * have). Keeps one copy of a ruling's text instead of two.
 */
export type StoredDeel = [number, number] | string;
/** A `Doc` as cached: `delen` as offsets into `tekst`. */
export type StoredDoc = Omit<Doc, "delen"> & { delen?: Partial<Record<Deel, StoredDeel>> };

/** `d` for the cache: each section role as an offset into `tekst` where it is a slice of it. Key order is kept. */
export function packDoc(d: Doc): StoredDoc {
  const { delen, ...rest } = d;
  if (!delen) return rest;
  const tekst = d.tekst ?? "";
  const packed: Partial<Record<Deel, StoredDeel>> = {};
  for (const deel of Object.keys(delen) as Deel[]) {
    const part = delen[deel] as string;
    const at = tekst.indexOf(part);
    packed[deel] = at < 0 ? part : [at, at + part.length];
  }
  return { ...rest, delen: packed };
}

/** The inverse of packDoc: the document the tools work with, `delen` as text again. */
export function unpackDoc(s: StoredDoc): Doc {
  const { delen, ...rest } = s;
  if (!delen) return rest;
  const tekst = s.tekst ?? "";
  const out: Partial<Record<Deel, string>> = {};
  for (const deel of Object.keys(delen) as Deel[]) {
    const v = delen[deel] as StoredDeel;
    out[deel] = typeof v === "string" ? v : tekst.slice(v[0], v[1]);
  }
  return { ...rest, delen: out };
}

const SECTION_OPEN = /<section\b([^>]*)>/g;
const SECTION_TAG = /<(\/?)section\b[^>]*?(\/?)>/g;

/**
 * Plain text of every <section role="…">, joined per role. Balanced, so nested sections stay inside their parent;
 * a nested role section of an extracted one is not visited again (the outer scan resumes after the end), which
 * keeps this linear.
 */
export function sectionsByRole(body: string): Partial<Record<Deel, string>> {
  const out: Partial<Record<Deel, string>> = {};
  const tags = closedPart(body, ">");
  SECTION_OPEN.lastIndex = 0; // module-level sticky state; this function is synchronous
  for (let m = SECTION_OPEN.exec(tags); m; m = SECTION_OPEN.exec(tags)) {
    const open = m[1] ?? "";
    if (open.endsWith("/")) continue; // <section …/>
    const role = attr(open, "role");
    if (!role || !DEEL_SET.has(role)) continue;
    SECTION_TAG.lastIndex = SECTION_OPEN.lastIndex;
    let depth = 1;
    let end = body.length;
    for (let t = SECTION_TAG.exec(tags); t; t = SECTION_TAG.exec(tags)) {
      if (t[2]) continue; // <section/>
      depth += t[1] ? -1 : 1;
      if (depth === 0) {
        end = t.index;
        break;
      }
    }
    const txt = plainText(body.slice(SECTION_OPEN.lastIndex, end));
    const deel = role as Deel;
    if (txt) out[deel] = out[deel] ? `${out[deel]}\n\n${txt}` : txt;
    SECTION_OPEN.lastIndex = end; // skip nested sections of an extracted one
  }
  return out;
}

const TAIL = /^.*[#/]/;
const HASH_TAIL = /^.*#/;
const ECLI_IN_LABEL = /^.*?(ECLI:[^,\s]+).*$/;
const ZAAK_SEP = /\s*[,;]\s*/;
const PARAGRAPHS = /\n+/;

function tail(u: string | undefined): string | undefined {
  return u?.replace(TAIL, "");
}

function texts(xml: string, tag: string): string[] {
  const out: string[] = [];
  for (const e of elements(xml, tag)) {
    const t = text(e.inner);
    if (t) out.push(t);
  }
  return out;
}

// "met annotatie van …" is the only form seen live; "met noot" and "m.nt." are the usual legal notation
const ANNOTATOR = /(?<![\p{L}\p{N}])(?:met\s+(?:annotaties?|noot|noten)(?![\p{L}\p{N}])|m\.\s*nt(?![\p{L}\p{N}])\.?|mnt\.)/iu;
// the lookbehind keeps this linear: a run of these characters is tried from its start only
const DANGLING = /(?<![\s,;(\[\-–])[\s,;(\[\-–]+$/;

/**
 * A vindplaats without the annotator: rechtspraak.nl appends the names of the people who annotated the ruling in that
 * journal. "" when nothing but the annotation is there; a text without one comes back unchanged.
 */
export function withoutAnnotator(ref: string): string {
  const marker = ANNOTATOR.exec(ref);
  return marker ? ref.slice(0, marker.index).replace(DANGLING, "") : ref;
}

/** Journal, year and number only. Two annotations in one issue become the same entry, listed once. */
function vindplaatsen(xml: string): string[] {
  return [...new Set(texts(xml, "rdf:li").map(withoutAnnotator).filter(Boolean))];
}

function relation(e: XmlElement): Relatie {
  const label = text(e.inner);
  return {
    ecli: attr(e.open, "ecli:resourceIdentifier") ?? label.replace(ECLI_IN_LABEL, "$1"),
    soort: tail(attr(e.open, "psi:type")) ?? "",
    aanleg: tail(attr(e.open, "psi:aanleg")) ?? null,
    gevolg: attr(e.open, "psi:gevolg")?.replace(HASH_TAIL, "") ?? null,
    label,
  };
}

function references(reg: string): Verwijzing[] {
  const refs = new Map<string, Verwijzing>();
  for (const e of elements(reg, "dcterms:references")) {
    const bwb = attr(e.open, "bwb:resourceIdentifier");
    const ecliRef = attr(e.open, "ecli:resourceIdentifier");
    const id = bwb ?? ecliRef ?? attr(e.open, "eu:resourceIdentifier") ?? attr(e.open, "cvdr:resourceIdentifier") ?? null;
    const tekst = text(e.inner) || id || "";
    if (!tekst) continue;
    let url: string | null = null;
    if (bwb) url = `https://wetten.overheid.nl/${bwb}`; // Juriconnect id (jci1.31:c:BWBR…&artikel=…) resolves there
    else if (ecliRef?.startsWith("ECLI:")) url = `https://uitspraken.rechtspraak.nl/details?id=${ecliRef}`;
    refs.set(`${id}|${tekst}`, { soort: bwb ? "wet" : ecliRef ? "uitspraak" : "overig", tekst, id, url });
  }
  return [...refs.values()];
}

/** Register (no rdf:about) and text (rdf:about = deeplink, only with published text) descriptions; first of each. */
function descriptions(xml: string): { reg?: XmlElement; txt?: XmlElement } {
  let reg: XmlElement | undefined;
  let txt: XmlElement | undefined;
  for (const d of elements(xml, "rdf:Description")) {
    if (attr(d.open, "rdf:about") !== undefined) txt ??= d;
    else reg ??= d;
  }
  return { reg, txt };
}

function creatorName(creator: XmlElement | undefined): string | undefined {
  return creator ? text(creator.inner) || undefined : undefined;
}

function creatorUri(creator: XmlElement | undefined): string | undefined {
  return creator ? (attr(creator.open, "resourceIdentifier") ?? attr(creator.open, "psi:resourceIdentifier")) : undefined;
}

/** The inhoudsindicatie; return=META has no such element: the summary is then the text description's abstract. */
function summary(xml: string, txt: XmlElement | undefined): string | undefined {
  const inh = firstElement(xml, "inhoudsindicatie");
  return (inh ? plainText(inh.inner) : undefined) || (txt ? firstText(txt.inner, "dcterms:abstract") : undefined);
}

function nonEmpty<T>(xs: T[]): T[] | undefined {
  return xs.length ? xs : undefined;
}

const BODY_ROOTS = ["uitspraak", "conclusie"] as const;

/** Image links of the body's <imagedata fileref>, deduplicated, in document order. */
function imageUrls(body: string): string[] {
  const refs = new Set<string>();
  for (const e of elements(body, "imagedata")) {
    const ref = attr(e.open, "fileref");
    if (ref) refs.add(ref);
  }
  return [...refs].map((id) => `${BASE}/uitspraken/image?id=${encodeURIComponent(id)}`);
}

/** afbeeldingen, tekst and delen from the <uitspraak>/<conclusie> body, when there is one. */
function addBody(d: Doc, xml: string): void {
  const body = rootElement(xml, BODY_ROOTS);
  if (!body) return;
  const imgs = imageUrls(body.inner);
  if (imgs.length) d.afbeeldingen = imgs;
  d.tekst = plainText(body.inner);
  const delen = sectionsByRole(body.inner);
  if (Object.keys(delen).length) d.delen = delen;
}

/** Absent fields are omitted, not undefined (cached as JSON, and TOON would print them as null). Key order kept. */
function withoutUndefined<T extends object>(o: T): T {
  const rec = o as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k in rec) if (rec[k] !== undefined) out[k] = rec[k];
  return out as T;
}

export function parseDoc(xml: string): Doc {
  const { reg, txt } = descriptions(xml);
  const regXml = reg?.inner ?? txt?.inner ?? "";
  const ecli = firstText(regXml, "dcterms:identifier");
  if (!ecli) throw new UpstreamError({ source: SOURCE, status: 0, message: "not an open-rechtspraak document", reason: "refused" });
  const creator = firstElement(regXml, "dcterms:creator");
  // key order = output order: identity first, then metadata, then text
  const d: Doc = {
    ecli,
    type: firstText(regXml, "dcterms:type"),
    instantie: creatorName(creator),
    instantieUri: creatorUri(creator),
    datum: firstText(regXml, "dcterms:date"),
    // The register's dcterms:issued is when the ECLI was created (tech doc §12.5); the publication date on
    // rechtspraak.nl is dcterms:issued of the second (text) rdf:Description (§13.6). No text → no publicatiedatum.
    publicatiedatum: txt ? firstText(txt.inner, "dcterms:issued") : undefined,
    gewijzigd: firstText(regXml, "dcterms:modified"),
    zaaknummers: texts(regXml, "psi:zaaknummer").flatMap((z) => z.split(ZAAK_SEP)),
    procedures: texts(regXml, "psi:procedure"),
    rechtsgebieden: texts(regXml, "dcterms:subject"),
    zittingsplaats: firstText(regXml, "dcterms:spatial"),
    alias: firstText(regXml, "dcterms:alternative"),
    relaties: elements(regXml, "dcterms:relation").map(relation),
    vindplaatsen: vindplaatsen(regXml),
    vervangt: nonEmpty(texts(regXml, "dcterms:replaces")),
    vervangenDoor: firstText(regXml, "dcterms:isReplacedBy"),
    verwijzingen: nonEmpty(references(regXml)),
    url: txt ? attr(txt.open, "rdf:about") : undefined,
    samenvatting: summary(xml, txt),
  };
  addBody(d, xml);
  return withoutUndefined(d);
}

const ECLI_RE = /^ECLI:[A-Z]{2}:[A-Z0-9]{1,7}:\d{4}:[A-Z0-9.]{1,25}$/;
/** An ECLI anywhere in a link; the lookahead keeps a longer number from being cut to its first 25 characters. */
const ECLI_TOKEN = /ECLI:[A-Z]{2}:[A-Z0-9]{1,7}:\d{4}:[A-Z0-9.]{1,25}(?![A-Z0-9.])/i;
const HTTP_URL = /^https?:\/\//i;

function isEcli(s: string): boolean {
  return ECLI_RE.test(s.trim().toUpperCase());
}

/** The query of a hash route (`#!/details?id=…`, `#/details?id=…`), as parameters. */
function hashParams(hash: string): URLSearchParams {
  const q = hash.indexOf("?");
  return new URLSearchParams(q < 0 ? "" : hash.slice(q + 1));
}

function decoded(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s; // a stray %: search the raw link
  }
}

/**
 * The ECLI in a link: its `id` parameter (in the query, or in the query of a hash route), else the first ECLI-shaped
 * token in the decoded link (linkeddata.overheid.nl's `ext-id=`, any other parameter name). The link itself when
 * nothing fits, so the caller's check names it.
 */
function ecliInUrl(link: string): string {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return link;
  }
  const id = url.searchParams.get("id") ?? hashParams(url.hash).get("id");
  if (id && isEcli(id)) return id;
  return ECLI_TOKEN.exec(decoded(link))?.[0] ?? link;
}

/**
 * Normalise an ECLI. Also accepts a link to a ruling: uitspraken.rechtspraak.nl details or
 * inziendocument?id=…&showbutton=true, its hash routes (#!/details?id=…), deeplink.rechtspraak.nl and
 * linkeddata.overheid.nl (ext-id=…), percent-encoded or not.
 */
export function normEcli(s: string): string {
  let e = s.trim();
  if (HTTP_URL.test(e)) e = ecliInUrl(e);
  e = e.trim().toUpperCase();
  if (!ECLI_RE.test(e)) throw inputError(`not an ECLI: "${s}"`, "Format: ECLI:NL:<court code>:<year>:<number>, e.g. ECLI:NL:HR:2024:1000.");
  return e;
}

type DocError = RechtspraakError | ToolInputError;
type DocServices = Upstream | Cache | CacheStore;

/** A fresh stored full document (`doc3:<ECLI>`), never fetched: a metadata request can be served from it. */
const storedFull = Effect.fn("rechtspraak.storedFull")(function* (key: string): Effect.fn.Return<Doc | undefined, never, CacheStore> {
  const store = yield* CacheStore;
  const row = yield* store.get(SOURCE, key);
  if (!row || row.freshUntil <= (yield* Clock.currentTimeMillis)) return undefined;
  // an unreadable row (or one another version wrote as text) counts as missing
  const text = row.kind === "json" ? row.read() : undefined;
  if (text === undefined) return undefined;
  try {
    return unpackDoc(JSON.parse(text) as StoredDoc);
  } catch {
    return undefined;
  }
});

/**
 * Fetch + parse one document (cached 30 days). A metadata-only request (`return=META`, ~3 KB instead of 10–100 KB)
 * is cached separately, and served from the full document when that is cached already.
 */
export const getDoc = Effect.fn("rechtspraak.getDoc")(function* (ecli: string, meta = false): Effect.fn.Return<Doc, DocError, DocServices> {
  const e = yield* fromPure(() => normEcli(ecli));
  // doc3, meta2: older rows (`doc2:`, `meta:`) hold annotator names in `vindplaatsen` and are no longer read
  const fullKey = `doc3:${e}`;
  if (meta) {
    const full = yield* storedFull(fullKey);
    if (full) return full;
  }
  const url = `${BASE}/uitspraken/content?id=${encodeURIComponent(e)}${meta ? "&return=META" : ""}`;
  const fetch = Effect.flatMap(getXml(url), (xml) => fromPure(() => packDoc(parseDoc(xml))));
  return unpackDoc(yield* cachedFor(meta ? `meta2:${e}` : fullKey, DOC_TTL, fetch, DOC_STALE_S));
});

/**
 * getDoc, or undefined for an ECLI the service does not know (404). A 404 is final: the cache never answers it with a
 * stored copy (spec: a 404 means gone upstream).
 */
export function findDoc(ecli: string, meta = false): Effect.Effect<Doc | undefined, DocError, DocServices> {
  return getDoc(ecli, meta).pipe(Effect.catchIf(isNotFound, () => Effect.succeed(undefined)));
}

/** Paragraphs matching `re`, with `ctx` paragraphs of context; gaps marked "…". */
export function snippets(t: string, re: RegExp, ctx = 1): string[] {
  const ps = t.split(PARAGRAPHS);
  const keep: number[] = [];
  let last = -1;
  for (let i = 0; i < ps.length; i++) {
    if (!re.test(ps[i] as string)) continue;
    // indexes are visited in order, so `keep` stays sorted and duplicate-free without a Set + sort
    for (let k = Math.max(last + 1, i - ctx); k <= Math.min(ps.length - 1, i + ctx); k++) keep.push(k);
    last = keep.length ? (keep[keep.length - 1] as number) : last;
  }
  const out: string[] = [];
  let prev = -2;
  for (const i of keep) {
    if (i !== prev + 1 && out.length) out.push("…");
    out.push(ps[i] as string);
    prev = i;
  }
  return out;
}
