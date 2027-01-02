/**
 * BRON road accidents through Rijkswaterstaat's GeoServer WFS (verkeersongevallen_nederland): 2022-2024, one typeName
 * per year plus one for the three. Filters are CQL built here from whitelisted fields only, string values quoted with
 * `'` doubled; counts use resultType=hits, so they are exact and cheap. A GetFeature without a filter is refused
 * upstream ("Zoeken in de volledige dataset is niet toegestaan"); hits without one work. There is no road-number field
 * (and Rijk roads have no wegvak_id), so a road filter can't be exact: wegbeheerder and straatnaam instead.
 */
import { Effect } from "effect";
import { fromPure, inputError, type SourceUnavailable, type ToolInputError, UpstreamError } from "../../core/errors.ts";
import { countIn, holds, rowsIn } from "../../core/http/count.ts";
import { parse } from "../../core/http/odata.ts";
import { type RequestSpec, Upstream } from "../../core/http/upstream.ts";
import { qs } from "../../lib/odata.ts";
import { sqlString } from "../../lib/sql.ts";
import { nameKey } from "../../lib/text.ts";
import { serviceException } from "../../lib/wms.ts";
import { LOC } from "../shared/pdok.ts";
import { normalise } from "./catalog.ts";

/** The data.overheid.nl record of the accidents dataset (checked 2026-12-20). */
export const ACCIDENTS_URL = "https://data.overheid.nl/dataset/53580-verkeersongevallen-nederland----ongevallen--rws-";
export const BRON = "https://geo.rijkswaterstaat.nl/services/ogc/gdr/verkeersongevallen_nederland/ows";
export const FIRST_YEAR = 2022;
export const LAST_YEAR = 2024;
const DAY_S = 86_400;

export type Afloop = "dodelijk" | "letsel" | "ums";

export interface AccidentFilter {
  jaar?: number;
  jaarTot?: number;
  gemeente?: string;
  provincie?: string;
  wegbeheerder?: string;
  straatnaam?: string;
  afloop?: Afloop;
  aard?: string;
  bebouwdeKom?: boolean;
}

const AFLOOP: Record<Afloop, string> = { dodelijk: "Dodelijk", letsel: "Letsel", ums: "Uitsluitend materiele schade" };
/** LIKE wildcards and the backslash: GeoServer's ECQL LIKE has no escape clause, so they can't be matched literally. */
const WILDCARD = /[%_\\]/;
const OLDER_YEARS = "The WFS has 2022-2024; older years (2003-2021) and 2025 are yearly zip downloads: see the rws skill (references/bron.md).";

function eq(field: string, v: string | undefined): string[] {
  return v === undefined ? [] : [`${field} = ${sqlString(v)}`];
}

function like(v: string | undefined): string[] {
  if (v === undefined) return [];
  if (WILDCARD.test(v)) throw inputError("straatnaam may not contain %, _ or \\", "Give a plain part of the street name, e.g. 'Rijksweg' or 'Catharijnesingel'.");
  // ILIKE: names are stored as 'Catharijnesingel', and LIKE is case-sensitive (probed 2026-12-22)
  return [`straatnaam ILIKE ${sqlString(`%${v}%`)}`];
}

function kom(v: boolean | undefined): string[] {
  return v === undefined ? [] : [`bebouwde_kom = '${v ? "Binnen" : "Buiten"}'`];
}

function years(f: AccidentFilter): string[] {
  const from = f.jaar ?? LAST_YEAR;
  return f.jaarTot !== undefined && f.jaarTot !== from ? [`jaar_ongeval BETWEEN ${from} AND ${f.jaarTot}`] : [];
}

/** The CQL filter for `f`, undefined when nothing filters (a year alone is its typeName). */
export function cqlFor(f: AccidentFilter): string | undefined {
  const parts = [
    ...eq("gemeente", f.gemeente),
    ...eq("provincie", f.provincie),
    ...eq("wegbeheerder", f.wegbeheerder),
    ...like(f.straatnaam),
    ...eq("verkeersongeval_afloop", f.afloop && AFLOOP[f.afloop]),
    ...eq("aard_ongeval", f.aard),
    ...kom(f.bebouwdeKom),
    ...years(f),
  ];
  return parts.length > 0 ? parts.join(" AND ") : undefined;
}

function inRange(y: number): boolean {
  return y >= FIRST_YEAR && y <= LAST_YEAR;
}

export function typeNameFor(f: AccidentFilter): string {
  const from = f.jaar ?? LAST_YEAR;
  const to = f.jaarTot ?? from;
  if (!inRange(from) || !inRange(to)) throw inputError(`no accident data for ${from === to ? from : `${from}-${to}`} in the WFS`, OLDER_YEARS);
  if (to < from) throw inputError("jaarTot is before jaar", "Give jaarTot ≥ jaar.");
  return from === to ? `ongevallen_${from}` : `ongevallen_${FIRST_YEAR}_${LAST_YEAR}`;
}

function wfsSpec(params: Record<string, string | number | undefined>): RequestSpec {
  return {
    source: "rws",
    url: `${BRON}${qs({ service: "WFS", version: "2.0.0", request: "GetFeature", ...params })}`,
    timeoutMs: 30_000,
    throttle: { key: "rws-geo", perSecond: 2 },
    breakerKey: "rws-geo",
    allowStatus: [400],
    report: serviceException,
  };
}

const EXCEPTION = /<ows:ExceptionText>([^<]*)</;
const MATCHED = /numberMatched="(\d+)"/;
/** GeoJSON with its list of features, which is an empty one when nothing matched. */
const FEATURES = /^\{[^]*?"features"\s*:\s*\[/;

function wfsFailure(url: string, body: string): UpstreamError | undefined {
  const m = EXCEPTION.exec(body);
  return m ? new UpstreamError({ source: "rws", status: 400, message: `BRON WFS: ${m[1] ?? "exception"}`, url, reason: "status" }) : undefined;
}

export const accidentHits = Effect.fn("rws.accidentHits")(function* (typeName: string, cql: string | undefined): Effect.fn.Return<number, UpstreamError | SourceUnavailable, Upstream> {
  const spec = wfsSpec({ typeNames: typeName, resultType: "hits", cql_filter: cql });
  const body = yield* (yield* Upstream).text({ ...spec, cache: { key: `hits:${spec.url}`, ttlSeconds: DAY_S, valid: (b) => MATCHED.test(b) } });
  const failed = wfsFailure(spec.url, body);
  if (failed) return yield* failed;
  return yield* countIn(Number(MATCHED.exec(body)?.[1]), spec.url, "rws");
});

export const accidentFeatures = Effect.fn("rws.accidentFeatures")(function* (typeName: string, cql: string, count: number): Effect.fn.Return<unknown[], UpstreamError | SourceUnavailable, Upstream> {
  const spec = wfsSpec({ typeNames: typeName, cql_filter: cql, count, outputFormat: "application/json", srsName: "EPSG:4326" });
  const body = yield* (yield* Upstream).text({ ...spec, cache: { key: `features:${spec.url}`, ttlSeconds: DAY_S, valid: (b) => FEATURES.test(b) } });
  const failed = wfsFailure(spec.url, body);
  if (failed) return yield* failed;
  const answer = yield* parse<{ features?: unknown[] } | null>(body, spec.url, "rws", 200);
  return yield* rowsIn(answer?.features, spec.url, "rws");
});

/** Common names whose official form PDOK only finds fuzzily. */
const ALIASES: Record<string, string> = { "den haag": "'s-Gravenhage", "den bosch": "'s-Hertogenbosch" };
const SUFFIX = / \([^)]*\)$/;

/** The hit that is this gemeente: exact, else the one "Name (X)", else the alias; undefined when nothing is. */
function matchGemeente(name: string, hits: readonly string[]): string | undefined {
  const want = normalise(name);
  const exact = hits.find((h) => normalise(h) === want || nameKey(h) === nameKey(name));
  if (exact) return exact;
  const suffixed = hits.filter((h) => normalise(h.replace(SUFFIX, "")) === want);
  if (suffixed.length > 1) throw inputError(`'${name}' is ${suffixed.length} gemeenten: ${suffixed.join(", ")}`, "Give the gemeente as written there.");
  return suffixed[0] ?? ALIASES[want];
}

/** PDOK's spelling if a hit is this gemeente; no hits keeps the name (the count then says 0, with a hint). */
export function pickGemeente(name: string, hits: readonly string[]): string {
  if (hits.length === 0) return name;
  const m = matchGemeente(name, hits);
  if (m) return m;
  throw inputError(`no gemeente '${name}'; close: ${hits.join(", ")}`, "Give the official gemeente name, e.g. 's-Gravenhage.");
}

interface PdokGemeente {
  gemeentenaam?: string;
  gemeentecode?: string;
}

/** A gemeente in the WFS's spelling, with its CBS code (GM + PDOK's gemeentecode; null when PDOK has none for it). */
export interface Gemeente {
  naam: string;
  code: string | null;
}

/**
 * The WFS's own spelling of a gemeente ("'s-Gravenhage" for "Den Haag", "Hengelo (O)" for "Hengelo"): PDOK's
 * gemeentenaam, accepted only when it is this gemeente, never PDOK's fuzzy top hit for something else. PDOK knows
 * today's gemeenten, as BRON does: it files accidents from before a herindeling under the new gemeente.
 */
export const gemeenteOf = Effect.fn("rws.gemeenteOf")(function* (name: string): Effect.fn.Return<Gemeente, ToolInputError | UpstreamError | SourceUnavailable, Upstream> {
  const url = `${LOC}${qs({ q: name, fq: "type:gemeente", fl: "gemeentenaam,gemeentecode", rows: 5 })}`;
  const r = yield* (yield* Upstream).json<{ response?: { docs?: PdokGemeente[] } } | null>({
    source: "rws",
    url,
    breakerKey: "rws-pdok",
    cache: { key: `gemeente:v3:${name.toLowerCase()}`, ttlSeconds: 30 * DAY_S, valid: (v) => holds(v?.response, { rows: "docs" }) },
  });
  const docs = yield* rowsIn(r?.response?.docs, url, "rws");
  const hits = docs.map((d) => d.gemeentenaam).filter((g): g is string => typeof g === "string");
  const naam = yield* fromPure(() => pickGemeente(name, hits));
  const code = docs.find((d) => d.gemeentenaam === naam)?.gemeentecode;
  return { naam, code: code ? `GM${code}` : null };
});

export const officialGemeente = Effect.fn("rws.officialGemeente")(function* (name: string): Effect.fn.Return<string, ToolInputError | UpstreamError | SourceUnavailable, Upstream> {
  return (yield* gemeenteOf(name)).naam;
});
