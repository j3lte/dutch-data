/**
 * Full-text search in officiële publicaties (KOOP SRU 2.0 at repository.overheid.nl). The Tweede Kamer OData API
 * only searches titles; this index has the body text of kamerstukken (incl. bijlagen), Handelingen, Kamervragen and
 * agenda's of Tweede and Eerste Kamer from 1995. Records link back to OData via kamerstuk numbers.
 *
 * Quirks (manual v24-06-2025 + live 2026-12-15): `sortBy` must be inside the CQL (the URL parameter is ignored);
 * maximumRecords ≤ 1000; only the first 10 000 hits are reachable (startRecord ≥ 10 000 → immediate HTTP 504);
 * occasional outages of minutes (500/504 on every query). Diagnostics come back as HTTP 200 with a
 * <…:diagnostic><…:message> whose namespace prefix varies.
 */
import { Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { inputError } from "../../core/errors.ts";
import { Upstream, type RequestSpec } from "../../core/http/upstream.ts";
import { SOURCE_ID, TTL, type Tk } from "./odata.ts";
import { decode } from "../../lib/xml.ts";

export const SRU = "https://repository.overheid.nl/sru";
/** startRecord ≥ 10 000 → immediate HTTP 504 (live 2026-12-15). */
export const SRU_MAX_START = 9999;
export const SRU_MAX_RECORDS = 1000;

/** `kind` shortcuts → w.publicatienaam. */
export const SOORTEN: ReadonlyMap<string, string> = new Map(Object.entries({
  kamerstuk: "Kamerstuk",
  handelingen: "Handelingen",
  antwoorden: "Kamervragen (Aanhangsel)",
  vragen: "Kamervragen zonder antwoord",
  agenda: "Agenda",
  // enacted law, published by a ministerie (not "staten generaal"): the default organisatietype filter is skipped
  staatsblad: "Staatsblad",
}));

/** Publication types not issued by the Staten-Generaal. */
const NOT_PARLIAMENT = new Set(["Staatsblad"]);

// "fair use", no published numbers; 20 sequential + 10 parallel requests were all served. Another host than the
// gegevensmagazijn: its own throttle, and its own breaker (its outages of minutes must not cut off the OData tools)
const THROTTLE = { key: "tk-sru", perSecond: 5 } as const;
export const SRU_BREAKER = "tk-sru";

export interface SruOptions {
  term?: string;
  soort?: string;
  subrubriek?: string;
  kamer?: "TK" | "EK";
  dossier?: string;
  since?: string;
  until?: string;
  identifier?: string;
  top?: number;
  start?: number;
  relevantie?: boolean;
  alleOverheden?: boolean;
}

export interface SruItem {
  id: string;
  soort: string | null;
  subrubriek: string | null;
  datum: string | null;
  titel: string | null;
  dossier: string | null;
  dossiertitel: string | null;
  indieners: string[] | null;
  kamer: string | null;
  url: string | null;
  /** XML (PDF for blg-) manifestation. */
  xml: string | null;
  /** Reference to pass to tk_text. */
  lezen: string;
}

export interface SruResult {
  totaal: number;
  items: SruItem[];
}

const BACKSLASH = /\\/g;
const DQUOTE = /"/g;
const TOKENS = /"([^"]+)"|(\S+)/g;

/** CQL string literal: backslashes first, or a trailing `\` would escape the closing quote. */
function q(v: string): string {
  return `"${v.replace(BACKSLASH, "\\\\").replace(DQUOTE, '\\"')}"`;
}

/** Words and "quoted phrases" of a search term. */
export function termTokens(term: string): string[] {
  const out: string[] = [];
  for (const m of term.matchAll(TOKENS)) {
    const t = (m[1] ?? m[2] ?? "").trim();
    if (t) out.push(t);
  }
  return out;
}

const KAMER_CREATOR = { EK: "Eerste Kamer der Staten-Generaal", TK: "Tweede Kamer der Staten-Generaal" } as const;

/** The identifier clause, or by default parliamentary publications only (not gemeenteblad, staatscourant, …). */
function scopeClause(o: SruOptions, soort: string | undefined): string | null {
  if (o.identifier) return `dt.identifier==${q(o.identifier)}`;
  if (o.alleOverheden || (soort && NOT_PARLIAMENT.has(soort))) return null;
  return `w.organisatietype=="staten generaal"`;
}

/** One `index==value` clause per given option; values are quoted, dates are already validated YYYY-MM-DD. */
function optionClauses(o: SruOptions, soort: string | undefined): string[] {
  const clauses: [string, string | undefined][] = [
    ["w.publicatienaam==", soort && q(soort)],
    ["w.subrubriek==", o.subrubriek && q(o.subrubriek)],
    ["dt.creator==", o.kamer && q(KAMER_CREATOR[o.kamer])],
    ["w.dossiernummer==", o.dossier && q(o.dossier.toUpperCase())],
    ["dt.date>=", o.since],
    ["dt.date<=", o.until],
  ];
  const out: string[] = [];
  for (const [index, value] of clauses) if (value) out.push(index + value);
  return out;
}

export function buildCql(o: SruOptions): string {
  const parts = ["c.product-area==officielepublicaties"];
  const soort = o.soort ? (SOORTEN.get(o.soort.toLowerCase()) ?? o.soort) : undefined;
  const scope = scopeClause(o, soort);
  if (scope) parts.push(scope);
  // each word / "quoted phrase" is its own clause (AND); a quoted multi-word string is a phrase search
  for (const t of termTokens(o.term ?? "")) parts.push(`cql.textAndIndexes=${q(t)}`);
  parts.push(...optionClauses(o, soort));
  // sortBy must be inside the CQL; the separate sortBy parameter is ignored by this server
  return parts.join(" AND ") + (o.relevantie ? "" : " sortBy dt.date/sort.descending");
}

const TAGS = [
  "dcterms:identifier",
  "dcterms:date",
  "dcterms:title",
  "dcterms:creator",
  "overheidwetgeving:dossiernummer",
  "overheidwetgeving:ondernummer",
  "overheidwetgeving:indiener",
  "overheidwetgeving:publicatienaam",
  "overheidwetgeving:subrubriek",
  "overheidwetgeving:documenttitel",
  "overheidwetgeving:dossiertitel",
  "gzd:preferredUrl",
  "gzd:url",
] as const;
type Tag = (typeof TAGS)[number];

/** One regexp per tag, built once. */
const TAG_RES: ReadonlyMap<Tag, RegExp> = new Map(TAGS.map((t) => [t, new RegExp(`<${t}(?:\\s[^>]*)?>([^<]*)</${t}>`, "g")]));

function all(x: string, tag: Tag): string[] {
  const re = TAG_RES.get(tag) as RegExp;
  const out: string[] = [];
  for (const m of x.matchAll(re)) out.push(decode(m[1] ?? "").trim());
  return out;
}

function first(x: string, tag: Tag): string | null {
  return all(x, tag)[0] ?? null;
}

const RECORD_SPLIT = /<(?:\w+:)?record>/;
const NUMBER_OF_RECORDS = /<(?:\w+:)?numberOfRecords>(\d+)</;
const DIAGNOSTIC = /<(?:\w+:)?diagnostic>[\s\S]*?<(?:\w+:)?message>([^<]*)</;
const KST_ONDERNUMMER = /^\d+$/;
const KAMER_SUFFIX = " der Staten-Generaal";

/** Diagnostic message of an SRU response, if any. */
export function sruDiagnostic(xml: string): string | null {
  const m = DIAGNOSTIC.exec(xml);
  return m ? decode(m[1] ?? "") : null;
}

/** Parse an SRU searchRetrieveResponse (gzd records). */
export function parseSru(xml: string): SruResult {
  const records = xml.split(RECORD_SPLIT);
  const items: SruItem[] = [];
  for (let i = 1; i < records.length; i++) {
    const r = records[i] as string;
    const id = first(r, "dcterms:identifier") ?? "";
    const dossiers = all(r, "overheidwetgeving:dossiernummer");
    const nr = first(r, "overheidwetgeving:ondernummer");
    const kst = id.startsWith("kst-") && dossiers[0] && nr && KST_ONDERNUMMER.test(nr) ? `${dossiers[0]} nr ${nr}` : undefined;
    const indieners = all(r, "overheidwetgeving:indiener");
    items.push({
      id,
      soort: first(r, "overheidwetgeving:publicatienaam"),
      subrubriek: first(r, "overheidwetgeving:subrubriek"),
      datum: first(r, "dcterms:date"),
      titel: first(r, "overheidwetgeving:documenttitel") ?? first(r, "dcterms:title"),
      dossier: dossiers.length ? dossiers.join(", ") : null,
      dossiertitel: first(r, "overheidwetgeving:dossiertitel"),
      indieners: indieners.length ? indieners : null,
      kamer: first(r, "dcterms:creator")?.replace(KAMER_SUFFIX, "") ?? null,
      url: first(r, "gzd:preferredUrl"),
      xml: first(r, "gzd:url"),
      lezen: kst ?? id,
    });
  }
  return { totaal: Number(NUMBER_OF_RECORDS.exec(xml)?.[1] ?? 0), items };
}

export function sruUrl(o: SruOptions): string {
  const params = new URLSearchParams({
    operation: "searchRetrieve",
    version: "2.0",
    query: buildCql(o),
    maximumRecords: String(Math.min(o.top ?? 25, SRU_MAX_RECORDS)),
    startRecord: String(o.start ?? 1),
  });
  return `${SRU}?${params}`;
}

const SRU_HINT = 'Use plain words or "quoted phrases"; narrow with since/until, kind, subrubriek or dossier.';

function fetchSru(url: string): Tk<SruResult> {
  return Effect.gen(function* () {
    const up = yield* Upstream;
    const spec: RequestSpec = { source: SOURCE_ID, url, throttle: THROTTLE, timeoutMs: 25_000, breakerKey: SRU_BREAKER };
    const xml = yield* up.text(spec);
    const diag = sruDiagnostic(xml);
    if (diag) return yield* inputError(`full-text search rejected the query: ${diag}`, SRU_HINT);
    return parseSru(xml);
  });
}

export function sruSearch(o: SruOptions, ttl: number = TTL.search): Tk<SruResult> {
  return Effect.gen(function* () {
    if ((o.start ?? 1) > SRU_MAX_START)
      return yield* inputError(
        `the full-text index serves only the first 10 000 hits (start ≤ ${SRU_MAX_START})`,
        "Narrow the search with since/until, kind or dossier instead of paging deeper.",
      );
    const url = sruUrl(o);
    const cache = yield* Cache;
    return yield* cache.cached({ source: SOURCE_ID, key: `sru:${url}`, ttlSeconds: ttl }, fetchSru(url));
  });
}

/**
 * Hosts that serve officiële publicaties. The manifestation URL comes out of a search response; anything else (a
 * changed or poisoned index record) is not fetched.
 */
const PUBLICATION_HOSTS = new Set(["repository.overheid.nl", "zoek.officielebekendmakingen.nl"]);

/** XML (or PDF for blg-) manifestation of a publication id such as kst-37020-XIV-87, h-tk-…, ah-tk-…, blg-…. */
export function publicationUrl(id: string): Tk<{ url: string; meta: SruItem } | null> {
  return Effect.gen(function* () {
    const { items } = yield* sruSearch({ identifier: id, top: 1, relevantie: true }, TTL.publicationLookup);
    const it = items[0];
    if (!it?.xml) return null;
    if (!isPublicationHost(it.xml))
      return yield* inputError(
        `publication ${id} points to an unexpected location (${it.xml.slice(0, 120)})`,
        `Open it on officielebekendmakingen.nl: ${it.url ?? id}`,
      );
    return { url: it.xml, meta: it };
  });
}

function isPublicationHost(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return u.protocol === "https:" && PUBLICATION_HOSTS.has(u.hostname);
}
