/**
 * PDOK pieces the pdok tools share: the callers (one breaker key per API, so a flaky service cannot cut off the
 * others), the coordinate and area shapes of every result, and the crs/bron fields.
 */
import { Effect } from "effect";
import { inputError, type ToolInputError } from "../../core/errors.ts";
import { DID_YOU_MEAN, noHuisnummerMessage, notFoundMessage, type PdokCaller } from "../shared/pdok.ts";
import type { Pdok } from "./types.ts";
import { simplifyGeometry, wktPoint, type Geometry } from "../../lib/geo.ts";
import { round } from "../../lib/numbers.ts";
import { rdToWgs84, wgs84ToRd } from "../../lib/rd.ts";

export const SOURCE = "pdok";
/** Locatieserver: addresses, areas, parcels by name or point. */
export const LOC_CALLER: PdokCaller = { source: SOURCE, breakerKey: "pdok-loc" };
/** BAG OGC API: verblijfsobjecten, panden. */
export const BAG_BREAKER = "pdok-bag";
/** BRK kadastrale kaart OGC API (pdok_features). */
export const BRK_BREAKER = "pdok-brk";

export const DAY_S = 86_400;

/** What every result with a `punt` says about its coordinates. */
export const CRS_PUNT = "punt: lat/lon WGS84 (EPSG:4326) en x/y RD (EPSG:28992)";
export const CRS_GEOMETRY = "geometrie: GeoJSON, lon/lat WGS84 (EPSG:4326)";

/** A point in both systems the Dutch data uses. */
export interface Punt {
  lat: number;
  lon: number;
  x: number;
  y: number;
}

/** Decimals of a coordinate kept in answers: 6 of a degree is 0.1 m (1 of an RD metre); more digits would only claim precision. */
export const GEOMETRY_DECIMALS = 6;
export const RD_DECIMALS = 1;

/** A geometry thinned to 0.1 m (`decimals` 6 for degrees, 1 for RD metres). */
export function thinGeometry(g: Geometry, decimals = GEOMETRY_DECIMALS): Geometry {
  return simplifyGeometry(g, decimals) ?? g;
}

export function puntFromWgs84(lat: number, lon: number): Punt {
  const rd = wgs84ToRd(lat, lon);
  return { lat: round(lat, GEOMETRY_DECIMALS), lon: round(lon, GEOMETRY_DECIMALS), x: round(rd.x, RD_DECIMALS), y: round(rd.y, RD_DECIMALS) };
}

export function puntFromRd(x: number, y: number): Punt {
  const w = rdToWgs84(x, y);
  return { lat: round(w.lat, GEOMETRY_DECIMALS), lon: round(w.lon, GEOMETRY_DECIMALS), x: round(x, RD_DECIMALS), y: round(y, RD_DECIMALS) };
}

/** A Locatieserver doc's `centroide_ll` (lon lat) and `centroide_rd` as a Punt; the RD point is computed when absent. */
export function puntOf(d: { centroide_ll?: string; centroide_rd?: string }): Punt | undefined {
  const ll = wktPoint(d.centroide_ll);
  if (!ll) return undefined;
  const rd = wktPoint(d.centroide_rd);
  return rd ? { lat: round(ll[1], GEOMETRY_DECIMALS), lon: round(ll[0], GEOMETRY_DECIMALS), x: round(rd[0], RD_DECIMALS), y: round(rd[1], RD_DECIMALS) } : puntFromWgs84(ll[1], ll[0]);
}

export interface AreaRef {
  code: string;
  naam: string;
}

/** Area types by the doc fields that name them; the gemeentecode lacks its GM prefix in the Locatieserver. */
export const AREA_FIELDS = {
  provincie: { code: "provinciecode", naam: "provincienaam", prefix: "" },
  gemeente: { code: "gemeentecode", naam: "gemeentenaam", prefix: "GM" },
  woonplaats: { code: "woonplaatscode", naam: "woonplaatsnaam", prefix: "" },
  wijk: { code: "wijkcode", naam: "wijknaam", prefix: "" },
  buurt: { code: "buurtcode", naam: "buurtnaam", prefix: "" },
  waterschap: { code: "waterschapscode", naam: "waterschapsnaam", prefix: "" },
} as const;

export type AreaType = keyof typeof AREA_FIELDS;
export const AREA_TYPES = Object.keys(AREA_FIELDS) as AreaType[];

/** The doc fields that carry every area's code and name (an address doc has them all, an area doc its own). */
export const AREA_FL = AREA_TYPES.map((t) => `${AREA_FIELDS[t].code},${AREA_FIELDS[t].naam}`).join(",");

/** An area's code and name from a doc's fields, or null when the doc lacks them. Names come from the `*naam` field, never from weergavenaam. */
export function areaOf(d: Record<string, unknown>, type: AreaType): AreaRef | null {
  const f = AREA_FIELDS[type];
  const code = d[f.code];
  const naam = d[f.naam];
  return typeof code === "string" && typeof naam === "string" ? { code: `${f.prefix}${code}`, naam } : null;
}

/** Cap on items in one answer; the rest is counted in `meer`. */
export const MAX_ITEMS = 10;

/** The licence line of the BRK kadastrale kaart, for results that carry perceel ids. */
export const LICENCE_BRK = "kadastrale kaart: CC BY 4.0, Kadaster";

/**
 * Two numbers outside the Netherlands may still be an address ("3511 99"): the address lookup runs, and when it
 * fails the error says the input is neither.
 */
export function neitherPointNorAddress<A>(lookup: Pdok<A>, input: string, hint: string): Pdok<A> {
  return Effect.catchTag(lookup, "ToolInputError", (e) => Effect.fail(plainMiss(e, input) ? inputError(`"${input}" is neither a point in the Netherlands nor an address`, hint) : e));
}

/** The lookup found nothing or saw no huisnummer; errors that say more (candidates, a near miss, no postcode letters) stay as they are. */
function plainMiss(e: ToolInputError, input: string): boolean {
  if (e.message === noHuisnummerMessage(input)) return true;
  return e.message === notFoundMessage(input) && !e.hint?.startsWith(DID_YOU_MEAN);
}
