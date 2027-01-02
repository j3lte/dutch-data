/**
 * KOOP SRU 2.0 (the officiële publicaties index), shared by the sources that search it: CQL quoting, request URLs
 * (records and facet counts), response splitting, diagnostics, tag and facet reading, and one fetch. The caller names
 * its source and breaker key, so the cache file, cutoff and stats stay with the source that asked.
 *
 * Quirks (manual v24-06-2025 + live 2026-12-15): `sortBy` must be inside the CQL (the URL parameter is ignored);
 * maximumRecords ≤ 1000; only the first 10 000 hits are reachable (startRecord ≥ 10 000 → immediate HTTP 504);
 * occasional outages of minutes (500/504 on every query). Diagnostics come back as HTTP 200 with a
 * <…:diagnostic><…:message> whose namespace prefix varies.
 */
import { Effect } from "effect";
import { inputError, type SourceUnavailable, type ToolInputError, type UpstreamError } from "../../core/errors.ts";
import { countIn, lacking } from "../../core/http/count.ts";
import { Upstream, type RequestSpec } from "../../core/http/upstream.ts";
import { closedElements, decode, type ElementPattern } from "../../lib/xml.ts";

/** Which source asks: its cache file and stats, the breaker key SRU failures count against, and how it names itself. */
export interface KoopSruCaller {
  source: string;
  breakerKey: string;
  /** Subject of the "rejected the query" message; default "full-text search". */
  label?: string;
}

export const KOOP_SRU = "https://repository.overheid.nl/sru";
/** startRecord ≥ 10 000 → immediate HTTP 504 (live 2026-12-15). */
export const SRU_MAX_START = 9999;
export const SRU_MAX_RECORDS = 1000;
/** "Fair use", no published numbers; 20 sequential + 10 parallel requests were all served. One host, one throttle. */
export const KOOP_SRU_THROTTLE = { key: "koop-sru", perSecond: 5 } as const;

const BACKSLASH = /\\/g;
const DQUOTE = /"/g;
const TOKENS = /"([^"]+)"|(\S+)/g;
const RECORD_SPLIT = /<(?:\w+:)?record>/;
const NUMBER_OF_RECORDS = /<(?:\w+:)?numberOfRecords>(\d+)</;
const DIAGNOSTIC = /<(?:\w+:)?diagnostic>/;
const MESSAGE = /<(?:\w+:)?message>([^<]*)</;
const FACET: ElementPattern = { start: /<(?:\w+:)?facet(?=>)/g, close: /<\/(?:\w+:)?facet>/g };
const FACET_INDEX = /<(?:\w+:)?index>([^<]*)</;
const FACET_TERM: ElementPattern = { start: /<(?:\w+:)?term(?=>)/g, close: /<\/(?:\w+:)?term>/g };
const FACET_ACTUAL = /<(?:\w+:)?actualTerm>([^<]*)</;
const FACET_COUNT = /<(?:\w+:)?count>(\d+)</;

/**
 * CQL string literal. The server does not read `\\` as an escaped backslash (a value ending in `\` would re-open the
 * string: CQL injection), so a backslash becomes a space (words are split there anyway); only `"` is escaped.
 */
export function cqlQuote(v: string): string {
  return `"${v.replace(BACKSLASH, " ").replace(DQUOTE, '\\"')}"`;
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

/** Diagnostic message of an SRU response, if any. */
export function sruDiagnostic(xml: string): string | null {
  const at = xml.search(DIAGNOSTIC);
  const m = at < 0 ? null : MESSAGE.exec(xml.slice(at));
  return m ? decode(m[1] ?? "") : null;
}

/** `numberOfRecords` of a searchRetrieveResponse (NaN when absent: `fetchKoopSru` refuses such an answer). */
export function numberOfRecords(xml: string): number {
  return Number(NUMBER_OF_RECORDS.exec(xml)?.[1] ?? Number.NaN);
}

/** The record fragments of a response, in order (the text before the first record is dropped). */
export function splitRecords(xml: string): string[] {
  return xml.split(RECORD_SPLIT).slice(1);
}

export interface TagReader<T extends string> {
  /** Decoded, trimmed text of every `<tag>` in the fragment. */
  all(x: string, tag: T): string[];
  first(x: string, tag: T): string | null;
}

/** Readers for a fixed tag list: one regexp per tag, built once. */
export function tagReader<T extends string>(tags: readonly T[]): TagReader<T> {
  const res = new Map<T, RegExp>(tags.map((t) => [t, new RegExp(`<${t}(?:\\s[^<>]*)?>([^<]*)</${t}>`, "g")]));
  const all = (x: string, tag: T): string[] => {
    const re = res.get(tag) as RegExp;
    const out: string[] = [];
    for (const m of x.matchAll(re)) out.push(decode(m[1] ?? "").trim());
    return out;
  };
  return { all, first: (x, tag) => all(x, tag)[0] ?? null };
}

export interface FacetTerm {
  term: string;
  count: number;
}

export interface Facet {
  index: string;
  terms: FacetTerm[];
}

/** Facet counts of a response requested with `facetLimit` (namespace prefixes vary like the diagnostic's). */
export function parseFacets(xml: string): Facet[] {
  const out: Facet[] = [];
  for (const { inner: body } of closedElements(xml, FACET)) {
    const index = FACET_INDEX.exec(body)?.[1];
    if (!index) continue;
    const terms: FacetTerm[] = [];
    for (const { inner } of closedElements(body, FACET_TERM)) {
      const term = FACET_ACTUAL.exec(inner)?.[1];
      const count = FACET_COUNT.exec(inner)?.[1];
      if (term !== undefined && count !== undefined) terms.push({ term: decode(term), count: Number(count) });
    }
    out.push({ index: decode(index), terms });
  }
  return out;
}

export interface KoopSruQuery {
  cql: string;
  /** maximumRecords; 0 for a facet-only request. Capped at SRU_MAX_RECORDS. */
  max: number;
  /** startRecord, 1-based. */
  start: number;
  /** Facet counts to return with the response: `limit` terms of `index`. */
  facets?: { index: string; limit: number }[];
}

/** searchRetrieve URL (version 2.0). */
export function koopSruUrl(q: KoopSruQuery): string {
  const params = new URLSearchParams({
    operation: "searchRetrieve",
    version: "2.0",
    query: q.cql,
    maximumRecords: String(Math.min(Math.max(q.max, 0), SRU_MAX_RECORDS)),
    startRecord: String(q.start),
  });
  if (q.facets?.length) params.set("facetLimit", q.facets.map((f) => `${f.limit}:${f.index}`).join(","));
  return `${KOOP_SRU}?${params}`;
}

/**
 * Hosts that serve officiële publicaties. The manifestation URL comes out of a search response; anything else (a
 * changed or poisoned index record) is not fetched.
 */
const PUBLICATION_HOSTS = new Set(["repository.overheid.nl", "zoek.officielebekendmakingen.nl"]);

export function isPublicationHost(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return u.protocol === "https:" && PUBLICATION_HOSTS.has(u.hostname);
}

export type KoopSruError = ToolInputError | UpstreamError | SourceUnavailable;

/** One SRU request on the shared throttle: the XML, or a ToolInputError when the server answers with a diagnostic. */
export const fetchKoopSru = Effect.fn("shared.koopSruFetch")(function* (
  caller: KoopSruCaller,
  url: string,
  hint: string,
): Effect.fn.Return<string, KoopSruError, Upstream> {
  const up = yield* Upstream;
  const spec: RequestSpec = { source: caller.source, url, throttle: KOOP_SRU_THROTTLE, timeoutMs: 25_000, breakerKey: caller.breakerKey };
  const xml = yield* up.text(spec);
  const diag = sruDiagnostic(xml);
  if (diag) return yield* inputError(`${caller.label ?? "full-text search"} rejected the query: ${diag}`, hint);
  yield* countIn(numberOfRecords(xml), url, caller.source);
  return xml;
});

/**
 * The terms of the one facet that was asked with a request. The server sends a facet without terms as such
 * (`<facet:terms/>`, asked on 2027-01-02); only an answer without records may lack the facet.
 */
export const fetchKoopTerms = Effect.fn("shared.koopSruTerms")(function* (
  caller: KoopSruCaller,
  url: string,
  hint: string,
): Effect.fn.Return<{ totaal: number; terms: FacetTerm[] }, KoopSruError, Upstream> {
  const xml = yield* fetchKoopSru(caller, url, hint);
  const totaal = numberOfRecords(xml);
  const facet = parseFacets(xml)[0];
  if (!facet && totaal > 0) return yield* lacking("no facet", url, caller.source);
  return { totaal, terms: facet?.terms ?? [] };
});
