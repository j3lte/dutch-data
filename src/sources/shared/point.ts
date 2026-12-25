/**
 * One place from text, for the sources that answer about a point: coordinates are used as typed (no request),
 * anything else is geocoded by the PDOK Locatieserver and must be an exact address.
 */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { inputError, type SourceUnavailable, type ToolInputError, type UpstreamError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { round } from "../../lib/numbers.ts";
import { inNetherlands, parsePoint, rdToWgs84, wgs84ToRd, type ParsedPoint } from "../../lib/rd.ts";
import { locate, type PdokCaller } from "./pdok.ts";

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

function rounded(p: Punt): Punt {
  return { lat: round(p.lat, GEOMETRY_DECIMALS), lon: round(p.lon, GEOMETRY_DECIMALS), x: round(p.x, RD_DECIMALS), y: round(p.y, RD_DECIMALS) };
}

export function puntFromWgs84(lat: number, lon: number): Punt {
  return rounded({ lat, lon, ...wgs84ToRd(lat, lon) });
}

export function puntFromRd(x: number, y: number): Punt {
  return rounded({ ...rdToWgs84(x, y), x, y });
}

export interface Place {
  /** Rounded, for answers. */
  punt: Punt;
  /** Not rounded: for a reading where 0.1 m can cross a raster cell edge. */
  precise: Punt;
  /** Which system `precise` was given in; the other is our conversion. A geocoded address is in WGS84. */
  given: "rd" | "wgs84";
  naam: string;
  /** Typed as coordinates, not geocoded. */
  exact: boolean;
  notes: string[];
}

const ADDRESS_HINT = "Give an address with a number ('Dam 1, Amsterdam') or a point ('52.3731,4.8926' or RD '121000,487000'); landmarks, streets and places are not in the Locatieserver as a point.";

function typed(p: ParsedPoint, naam: string): Place {
  const precise = p.kind === "rd" ? { ...rdToWgs84(p.x, p.y), x: p.x, y: p.y } : { lat: p.lat, lon: p.lon, ...wgs84ToRd(p.lat, p.lon) };
  const notes = p.kind === "wgs84" && p.swapped ? ["read as lon,lat and swapped to lat,lon"] : [];
  return { punt: rounded(precise), precise, given: p.kind, naam, exact: true, notes };
}

const POSTCODE = /^\s*\d{4}\s?[a-z]{2}\s*$/i;

/** Geocodes to one address, though a postcode covers several. */
export function isPostcodeOnly(text: string): boolean {
  return POSTCODE.test(text);
}

/** `param` is the tool parameter the text came in, named in the error; `hint` says what to give instead. */
export const placeOf = Effect.fn("shared.placeOf")(function* (c: PdokCaller, text: string, param: string, hint = ADDRESS_HINT): Effect.fn.Return<Place, ToolInputError | UpstreamError | SourceUnavailable, Upstream | Cache> {
  const s = text.trim();
  const p = parsePoint(s);
  if (p && inNetherlands(p)) return typed(p, s);
  const loc = yield* locate(c, s);
  // a place, street or landmark would silently become a point somewhere else: only an exact address is one
  if (loc.type !== "adres" || loc.benadering) return yield* inputError(`${param} "${s}" is not an address the Locatieserver knows (${loc.benadering ? `closest match: ${loc.naam}` : `read as ${loc.type} ${loc.naam}`})`, hint);
  const precise = { lat: loc.lat, lon: loc.lon, ...wgs84ToRd(loc.lat, loc.lon) };
  return { punt: rounded(precise), precise, given: "wgs84", naam: loc.naam, exact: false, notes: [] };
});
