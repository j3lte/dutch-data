/**
 * Requests to the KOOP SRU index and PDOK for bekendmakingen: searches, grouped counts, facet term lists (to resolve
 * and check names), the metadata lookup and the text. What is cached is parsed (rows, term lists, text), never the raw
 * XML. Every record route has `staleSeconds: 3600` and a TTL of at most 3600: records can name persons (AGENTS: 1 h for
 * data about people), and a stale limit below the TTL would cut the row's life (src/core/cache/cache.ts). Term lists
 * name no one: 7 days, default stale limit.
 */
import { Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { fromPure, inputError, type SourceUnavailable, type ToolInputError, type UpstreamError } from "../../core/errors.ts";
import { Upstream } from "../../core/http/upstream.ts";
import { closest, fold } from "../../lib/closest.ts";
import { round } from "../../lib/numbers.ts";
import { inNetherlands, parsePoint, wgs84ToRd } from "../../lib/rd.ts";
import { placeAlias } from "../../lib/text.ts";
import { xmlToText } from "../../lib/xml-text.ts";
import { cqlQuote as q, fetchKoopSru, KOOP_SRU_THROTTLE, koopSruUrl, numberOfRecords, parseFacets } from "../shared/koop-sru.ts";
import { locate, type Loc, placeUsed } from "../shared/pdok.ts";
import { bladClause, buildCql, GROUP_INDEX, isPersonRecord, isPersonRubriek, streetOf, type Filters, type Geo } from "./cql.ts";
import { PDOK_CALLER, SOURCE, SRU_CALLER, SRU_HINT } from "./notes.ts";
import { parseRecords, toRow, type Detail, type Row } from "./records.ts";

type BmError = ToolInputError | UpstreamError | SourceUnavailable;
type BmFn<A> = Effect.fn.Return<A, BmError, Upstream | Cache>;

const DAY_S = 86_400;
/** Search pages: new publications arrive all day. A count is a number only, so it may be older. */
export const TTL = { search: 900, count: 3_600, lookup: 3_600, text: 3_600, terms: 7 * DAY_S } as const;
const PERSON_STALE_S = 3_600;
/** The seven bladen (not the parliamentary types and creators of the other officielepublicaties). */
const SEVEN_BLADEN = bladClause(undefined);
const CREATOR_CANDIDATES = 50;
const TERM_LIMIT = 200;
const CREATOR_LIMIT = 1_000;

export interface Rd {
  x: number;
  y: number;
}

export interface Page {
  /** The server's estimate. */
  totaal: number;
  rows: Row[];
  /** Records the server returned (rows may be fewer when the second line of defence dropped one). */
  fetched: number;
}

export interface Paging {
  limit: number;
  start: number;
  relevantie: boolean;
}

/** One page of rows. `rd` (the bij point) adds each row's distance and is part of the key (a street search has no point in the URL). */
export const searchPage = Effect.fn("bekendmakingen.searchPage")(function* (f: Filters, p: Paging, rd?: Rd): BmFn<Page> {
  const url = koopSruUrl({ cql: buildCql(f, { privacy: true, sort: p.relevantie ? "relevantie" : "datum" }), max: p.limit, start: p.start });
  const cache = yield* Cache;
  const fetch = Effect.map(fetchKoopSru(SRU_CALLER, url, SRU_HINT), (xml): Page => {
    const records = parseRecords(xml, rd);
    // second line of defence behind the NOT clauses: nothing about private persons is shown
    return { totaal: numberOfRecords(xml), rows: records.filter((d) => !isPersonRecord(d.types, d.titel)).map(toRow), fetched: records.length };
  });
  return yield* cache.cached({ source: SOURCE, key: `s2:${url}${rd ? `:${rd.x}:${rd.y}` : ""}`, ttlSeconds: TTL.search, staleSeconds: PERSON_STALE_S }, fetch);
});

export interface Counts {
  totaal: number;
  groepen: { waarde: string; aantal: number }[];
}

/** `top` values of one facet index with their counts, in one request without records. */
export const groupCounts = Effect.fn("bekendmakingen.groupCounts")(function* (f: Filters, groep: string, top: number): BmFn<Counts> {
  const index = GROUP_INDEX.get(groep) ?? groep;
  const url = koopSruUrl({ cql: buildCql(f, { privacy: true, sort: "none" }), max: 0, start: 1, facets: [{ index, limit: top }] });
  const cache = yield* Cache;
  const fetch = Effect.map(fetchKoopSru(SRU_CALLER, url, SRU_HINT), (xml): Counts => ({
    totaal: numberOfRecords(xml),
    groepen: (parseFacets(xml)[0]?.terms ?? []).map((t) => ({ waarde: t.term, aantal: t.count })),
  }));
  return yield* cache.cached({ source: SOURCE, key: `g:${url}`, ttlSeconds: TTL.count, staleSeconds: PERSON_STALE_S }, fetch);
});

/** The terms of one facet index within `cql`, most frequent first. An empty list is not stored when `keepEmpty` is false. */
const termList = Effect.fn("bekendmakingen.termList")(function* (key: string, cql: string, index: string, limit: number, keepEmpty: boolean): BmFn<string[]> {
  const url = koopSruUrl({ cql, max: 0, start: 1, facets: [{ index, limit }] });
  const cache = yield* Cache;
  const fetch = Effect.map(fetchKoopSru(SRU_CALLER, url, SRU_HINT), (xml) => (parseFacets(xml)[0]?.terms ?? []).map((t) => t.term));
  return yield* cache.cached({ source: SOURCE, key: `t:${key}`, ttlSeconds: TTL.terms, valid: (v) => keepEmpty || v.length > 0 }, fetch);
});

const BODY_PREFIX = /^(gemeente|provincie)\s+/i;
/** The index splits words at an apostrophe: "'s-Gravenhage" is found by "Gravenhage". */
const LEADING_S = /^(?:['’‘`]?s)-/i;

/** The name to look for: alias applied ("Den Haag" is published as 's-Gravenhage), no "Gemeente " or "Provincie " in front. */
export function creatorName(input: string): string {
  // the prefix first: "gemeente Den Haag" must reach the alias, not the small creator "Den Haag"
  const bare = input.trim().replace(BODY_PREFIX, "");
  return placeAlias(bare) ?? bare;
}

/** "gemeente Utrecht" says which of the two bodies: its organisatietype, or undefined. */
export function prefixType(input: string): string | undefined {
  return input.trim().match(BODY_PREFIX)?.[1]?.toLowerCase();
}

/** The published name for a wanted one: the exact (case-insensitive) one, else the only candidate, else the candidates (none, or several). */
export function pickCreator(wanted: string, candidates: readonly string[]): string | string[] {
  const key = fold(wanted);
  const exact = candidates.find((c) => fold(c) === key);
  if (exact) return exact;
  return candidates.length === 1 ? (candidates[0] as string) : [...candidates];
}

/** `organisatie` as dt.creator publishes it (`==` is exact and case-sensitive), from one cached facet request per name. */
export const resolveCreator = Effect.fn("bekendmakingen.resolveCreator")(function* (input: string): BmFn<string> {
  const name = creatorName(input);
  const terms = yield* termList(`creator:${fold(name)}`, `${SEVEN_BLADEN} AND dt.creator all ${q(name.replace(LEADING_S, ""))}`, "dt.creator", CREATOR_CANDIDATES, true);
  const hit = pickCreator(name, terms);
  if (typeof hit === "string") return hit;
  if (hit.length > 1) return yield* inputError(`organisatie "${input}" is ambiguous`, `Use the published name: ${hit.slice(0, 8).join("; ")}.`);
  const top = yield* termList("creators", SEVEN_BLADEN, "dt.creator", CREATOR_LIMIT, false);
  const near = closest(input, top);
  return yield* inputError(`no organisatie "${input}" in the publications`, near.length ? `Did you mean ${near.join(", ")}?` : "Give a gemeente, provincie, waterschap or ministerie as published, e.g. 'Utrecht'.");
});

const TERMS = { soort: "dt.type", activiteit: "w.activiteit" } as const;

/** The term as the index publishes it, or a ToolInputError with the nearest known terms (a 0-hit answer on an unknown value is a typo). */
const verifyTerm = Effect.fn("bekendmakingen.verifyTerm")(function* (what: keyof typeof TERMS, value: string): BmFn<string> {
  const terms = yield* termList(what, SEVEN_BLADEN, TERMS[what], TERM_LIMIT, false);
  const key = fold(value);
  const hit = terms.find((t) => fold(t) === key);
  if (hit && what === "soort" && isPersonRubriek(hit)) return yield* inputError(`soort "${hit}" is not served: publications about private persons`, "Pick another soort; groepeerOp=soort lists the values.");
  if (hit) return hit;
  const near = closest(value, terms);
  return yield* inputError(`unknown ${what} "${value}"`, near.length ? `Did you mean ${near.join(", ")}? The exact values: bekendmakingen_search with groepeerOp=${what}.` : `The exact values: bekendmakingen_search with groepeerOp=${what}.`);
});

/** The filters with soort and activiteit in the published spelling; fails when one is not a known term. */
export const verifyTerms = Effect.fn("bekendmakingen.verifyTerms")(function* (f: Filters): BmFn<Filters> {
  const soort = f.soort ? yield* verifyTerm("soort", f.soort) : undefined;
  const activiteit = f.activiteit ? yield* verifyTerm("activiteit", f.activiteit) : undefined;
  return { ...f, soort, activiteit };
});

const POINT_ONLY = new Set(["postcode", "coördinaat"]);
const AREA_TYPES = new Set(["woonplaats", "gemeente", "provincie", "wijk", "buurt"]);

/** The geo filter for a located `bij`: address = point OR street, weg = street, postcode / coordinate = point; a whole place is no location. */
export function geoFor(loc: Loc, straalM: number): { geo: Geo; rd: Rd } {
  if (AREA_TYPES.has(loc.type)) throw inputError(`bij "${loc.naam}" is a ${loc.type}, not a location`, "Use organisatie (with blad gemeenteblad) for a whole gemeente, or give an address, street or postcode.");
  const street = POINT_ONLY.has(loc.type) ? undefined : streetOf(loc.naam);
  if (loc.type === "weg" && !street) throw inputError(`bij "${loc.naam}": no street name found`, "Give an address ('Oudegracht 119, Utrecht').");
  const point = loc.type === "weg" ? undefined : { lat: round(loc.lat, 5), lon: round(loc.lon, 5) };
  return { geo: { point, km: straalM / 1000, street }, rd: wgs84ToRd(loc.lat, loc.lon) };
}

/** A typed coordinate is a point, not the address PDOK reverse-geocodes it to ("52.09,5.12 (bij Oudegracht 119, …)"). */
function isCoordinate(bij: string): boolean {
  const p = parsePoint(bij.trim());
  return p !== undefined && inNetherlands(p);
}

export interface Bij {
  geo: Geo;
  rd: Rd;
  /** The place used, as the answer names it. */
  plaats: ReturnType<typeof placeUsed>;
}

export const locateBij = Effect.fn("bekendmakingen.locateBij")(function* (bij: string, straalM: number): BmFn<Bij> {
  const found = yield* locate(PDOK_CALLER, bij);
  const loc = isCoordinate(bij) ? { ...found, type: "coördinaat" } : found;
  return { ...(yield* fromPure(() => geoFor(loc, straalM))), plaats: placeUsed(loc) };
});

/** The record of one id (metadata and manifestation URLs), null when the index has none. A miss is not stored: it may be indexed soon. */
export const lookupDetail = Effect.fn("bekendmakingen.lookup")(function* (id: string): BmFn<Detail | null> {
  const url = koopSruUrl({ cql: `dt.identifier==${q(id)}`, max: 1, start: 1 });
  const cache = yield* Cache;
  const fetch = Effect.map(fetchKoopSru(SRU_CALLER, url, SRU_HINT), (xml): Detail | null => parseRecords(xml)[0] ?? null);
  return yield* cache.cached({ source: SOURCE, key: `m2:${id}`, ttlSeconds: TTL.lookup, staleSeconds: PERSON_STALE_S, valid: (v) => v !== null }, fetch);
});

const BOM = /^\uFEFF/;

/** Text of the XML manifestation (OEP schema), from the shared repository host and its throttle. */
export const readText = Effect.fn("bekendmakingen.readText")(function* (id: string, xmlUrl: string): BmFn<string> {
  const up = yield* Upstream;
  const cache = yield* Cache;
  const fetch = Effect.map(up.text({ source: SOURCE, url: xmlUrl, throttle: KOOP_SRU_THROTTLE, timeoutMs: 25_000, breakerKey: SRU_CALLER.breakerKey }), (x) => xmlToText(x.replace(BOM, "")));
  return yield* cache.cached({ source: SOURCE, key: `x:${id}`, ttlSeconds: TTL.text, staleSeconds: PERSON_STALE_S }, fetch);
});
