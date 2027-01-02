/**
 * The keyless JSON API behind open.overheid.nl (probed 2026-12-22; its OpenAPI is behind a 401, so it is not
 * documented for third parties).
 *
 * `GET /zoek`: `zoektekst` is all words in any order (quotes change nothing, so no phrase search; no OR; a trailing `*`
 * works). `organisatie`, `informatiecategorie`, `documentsoort` and `thema` repeat: values of one field are ORed,
 * fields are ANDed, and they match exactly and case-sensitively (a wrong value gives totaal 0, not an error). Dates are
 * dd-mm-yyyy, `sort=publicatiedatum` is newest first (absent: relevance), `aantalResultaten` is 10, 20 or 50, `start`
 * the row offset. Anything else is a 400, and unknown parameters (`q`, `rows`) are silently ignored. Every answer
 * counts its own filtered set per filter value (`filters`); a filtered field shows the selected values only, except
 * `thema`: a document has several, and the co-themes of the matches are counted too.
 * A filter value is decoded once more upstream: a comma splits it and a `+` becomes a space (totaal 0) unless they
 * arrive still encoded (`%252C`, `%252B`), as in "ministerie van Onderwijs, Cultuur en Wetenschap".
 *
 * `GET /zoek/<id>` is one record; unknown: 404 with an empty body.
 *
 * The search index's `openbaarmakingsdatum` is not always the record's. What was indexed up to 1 July 2024 can be one
 * day early (26 of 32 documents of February 2022 to June 2024 sampled), and `publicatiedatumVan`/`Tot` filter on that
 * same shifted day. What was indexed again later has the record's date. The search row's `mutatiedatumtijd` says
 * when that was (measured 2026-12-22: 1 July 2024 early, 2 July right).
 */
import { Effect } from "effect";
import { Cache, type CacheRoute } from "../../core/cache/cache.ts";
import type { SourceUnavailable, ToolInputError, UpstreamError } from "../../core/errors.ts";
import { holding, lacking } from "../../core/http/count.ts";
import { requestParsed } from "../../core/http/request-parsed.ts";
import type { RequestSpec, Upstream } from "../../core/http/upstream.ts";
import { htmlToText } from "../../lib/html-text.ts";
import { cacheKey } from "../../lib/cache-key.ts";

export const SOURCE = "woo";
export const ORIGIN = "https://open.overheid.nl";
export const API = `${ORIGIN}/overheid/openbaarmakingen/api/v0`;
/** 5 requests a second: polite for a keyless site API with no documented limit. */
export const THROTTLE = { key: SOURCE, perSecond: 5 } as const;

/** The first day from which the search has the record's own date (see above). */
export const SEARCH_DATES_RIGHT_FROM = "2024-07-02";

export const TTL = { search: 900, facets: 86_400, document: 3_600 } as const;
/**
 * A document published by mistake gets withdrawn, and it lives on in search fragments too: nothing about a document
 * is served older than an hour, not even when the source is down. Facet lists name no document and keep the default.
 */
export const STALE_S = 3_600;

export type WooError = UpstreamError | SourceUnavailable | ToolInputError;

export interface Count {
  naam: string;
  aantal: number;
}

export const FIELDS = { organisatie: "organisatie", categorie: "informatiecategorie", soort: "documentsoort", thema: "thema" } as const;
export type Field = keyof typeof FIELDS;
export type Facets = Record<Field, Count[]>;

export interface Row {
  id: string;
  titel: string | null;
  /** Who published the record: not always the responsible body the organisatie filter matches. */
  publisher: string | null;
  datum: string | null;
  aanbieder: string | null;
  fragment: string | null;
  link: string | null;
}

export interface Page {
  totaal: number;
  rows: Row[];
  facets: Facets;
  /** Ids of the rows whose date can be one day early. */
  twijfel: string[];
}

interface RawHit {
  highlightedText?: string;
  document: { id: string; titel?: string; publisher?: string; aanbieder?: string; openbaarmakingsdatum?: string; mutatiedatumtijd?: string; pid?: string };
}

/** An answer to a search; the site sends all three when nothing matches too (`"resultaten":[]`, `"totaal":0`). */
export interface RawAnswer {
  totaal: number;
  resultaten: RawHit[];
  filters: Partial<Record<string, Count[]>>;
}

const VERSION = /_\d+$/;
const SPACES = /\s+/g;

/** `document.id` can carry a version ("…_1", "…_2"); detail and download want it without. */
export function bareId(id: string): string {
  return id.replace(VERSION, "");
}

function fragment(html: string | undefined): string | null {
  return html ? htmlToText(html).replace(SPACES, " ").trim() || null : null;
}

function row(h: RawHit): Row {
  const d = h.document;
  const id = bareId(d.id);
  return {
    id,
    titel: d.titel?.trim() || null,
    publisher: d.publisher ?? null,
    datum: d.openbaarmakingsdatum ?? null,
    aanbieder: d.aanbieder ?? null,
    fragment: fragment(h.highlightedText),
    link: d.pid ?? `${ORIGIN}/documenten/${id}`,
  };
}

function facetsOf(a: RawAnswer): Facets {
  const of = (field: Field) => (a.filters[FIELDS[field]] ?? []).map(({ naam, aantal }) => ({ naam, aantal }));
  return { organisatie: of("organisatie"), categorie: of("categorie"), soort: of("soort"), thema: of("thema") };
}

/** Dated and last changed before the search had the record's own date; a row without a date has none to doubt. */
function doubtful({ document: d }: RawHit): boolean {
  return !!d.openbaarmakingsdatum && [d.openbaarmakingsdatum, d.mutatiedatumtijd].every((t) => (t ?? "") < SEARCH_DATES_RIGHT_FROM);
}

export function pageOf(a: RawAnswer): Page {
  const hits = a.resultaten;
  return { totaal: a.totaal, rows: hits.map(row), facets: facetsOf(a), twijfel: hits.filter(doubtful).map((h) => bareId(h.document.id)) };
}

export function spec(url: string): RequestSpec {
  return { source: SOURCE, url, throttle: THROTTLE, headers: { accept: "application/json" } };
}

const ask = Effect.fn("woo.ask")(function* (url: string): Effect.fn.Return<RawAnswer, WooError, Upstream> {
  const answer = yield* holding(yield* requestParsed<Partial<RawAnswer>>(spec(url)), { rows: "resultaten", count: "totaal" }, url, SOURCE);
  const { filters } = answer;
  return filters ? { ...answer, filters } : yield* lacking("no facets", url, SOURCE);
});

/** One /zoek request, shaped before it is cached. */
export const search = Effect.fn("woo.zoek")(function* (params: URLSearchParams, route: Omit<CacheRoute<Page>, "source">): Effect.fn.Return<Page, WooError, Upstream | Cache> {
  const cache = yield* Cache;
  const url = `${API}/zoek?${params}`;
  return yield* cache.cached({ source: SOURCE, ...route }, Effect.map(ask(url), pageOf));
});

/** The values every filter knows, with their document counts: one unfiltered request a day. */
export const facetList = Effect.fn("woo.facets")(function* (): Effect.fn.Return<Facets, WooError, Upstream | Cache> {
  const page = yield* search(new URLSearchParams({ aantalResultaten: "10" }), { key: "facets", ttlSeconds: TTL.facets });
  return page.facets;
});

/** The cache route of a search: keyed on the query, short-lived. */
export function searchRoute(kind: string, params: URLSearchParams): Omit<CacheRoute<Page>, "source"> {
  return { key: cacheKey(kind, String(params)), ttlSeconds: TTL.search, staleSeconds: STALE_S };
}
