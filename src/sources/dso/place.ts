/**
 * Where a question is about, in RD (EPSG:28992): an address with its parcels, a coordinate, or a gemeente. An address
 * also gives points spread over its parcels: a point alone misses plans that lie on another part of the parcel.
 */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { inputError, type SourceUnavailable, type ToolInputError, type UpstreamError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { inPoly, parseWktParts, wktPoint, type Geometry } from "../../lib/geo.ts";
import { gridInside } from "../../lib/grid.ts";
import { round } from "../../lib/numbers.ts";
import { inNetherlands, parsePoint, wgs84ToRd, type ParsedPoint } from "../../lib/rd.ts";
import { normQuotes, placeAlias } from "../../lib/text.ts";
import { linkedParcels, noHuisnummerMessage, quote, searchFree, type AdresDoc, type LinkedParcels, type ParcelDoc, type PdokCaller, type PdokDoc } from "../shared/pdok.ts";

const CALLER: PdokCaller = { source: "dso", breakerKey: "dso-pdok" };
const MAX_PARCELS = 10;
const MAX_POINTS = 400;
/** Metres from the parcel border: keeps out neighbours' plans that overlap it by centimetres. */
const MARGIN = 1;
/** For a parcel so narrow that MARGIN leaves fewer than MIN_POINTS. */
const NARROW_MARGIN = 0.3;
const MIN_POINTS = 5;
const HINT = "Give an address with street + number + place ('Dam 1, Amsterdam'), a coordinate ('52.3731,4.8926' or RD '121000,487000') or a gemeente name ('gemeente Utrecht').";
const ONLY_POINT = "only the address point was checked: another plan or bestemming can apply elsewhere on the parcel";
const OFF_PARCEL = "the address point does not lie on its linked parcel";
const GEMEENTE_WORD = /^gemeente\s+/i;
const DIGIT = /\d/;

type Xy = [number, number];

export interface Place {
  naam: string;
  /** A fuzzy address match, not the exact street + number. */
  benadering?: boolean;
  soort: "adres" | "punt" | "gemeente";
  punt: Xy;
  /** Points spread over the parcels of an address, the address point included when it lies on one. */
  vlak?: Xy[];
  percelen: { id: string; grootteM2: number | null }[];
  /** `code` as the Omgevingswet APIs write a bevoegd gezag: gm0344. */
  gemeente?: { code: string; naam: string };
  notities: string[];
}

type PlaceError = ToolInputError | UpstreamError | SourceUnavailable;
type PlaceFn<A> = Effect.fn.Return<A, PlaceError, Upstream | Cache>;

interface PlaceDoc extends PdokDoc {
  gemeentecode?: string;
  gemeentenaam?: string;
  centroide_rd?: string;
}

type Address = AdresDoc & PlaceDoc;

interface PerceelDoc extends ParcelDoc {
  kadastrale_grootte?: number;
  geometrie_rd?: string;
}

/**
 * A point both Omgevingswet APIs answer for: at most 3 decimals (more is a 400), and never a y that is an exact multiple
 * of 10,000: both answer that with an empty 200 (seen 2026-12-24). x does not matter.
 */
export function safePoint([x, y]: readonly [number, number]): Xy {
  const ry = round(y, 3);
  return [round(x, 3), ry % 10_000 === 0 ? round(ry + 0.001, 3) : ry];
}

function gemeenteOf(d: PlaceDoc): Place["gemeente"] {
  return d.gemeentecode && d.gemeentenaam ? { code: `gm${d.gemeentecode}`, naam: d.gemeentenaam } : undefined;
}

function rdOf(d: PlaceDoc, naam: string): Effect.Effect<Xy, ToolInputError> {
  const p = wktPoint(d.centroide_rd);
  return p ? Effect.succeed(p) : Effect.fail(inputError(`PDOK returned no coordinate for ${naam}`, HINT));
}

/** The grid over the parcels, closer to their border when they are narrow. */
function gridOver(parts: readonly Geometry[]): Xy[] {
  const points = gridInside(parts, { max: MAX_POINTS, margin: MARGIN });
  return points.length < MIN_POINTS ? gridInside(parts, { max: MAX_POINTS, margin: NARROW_MARGIN }) : points;
}

function onAny(parts: readonly Geometry[], [x, y]: Xy): boolean {
  return parts.some((g) => inPoly(x, y, g));
}

/** What the parcels of an address add: the points to check and what the reader must know about them. */
function sampled(r: LinkedParcels<Address, PerceelDoc>, punt: Xy): { vlak?: Xy[]; notities: string[] } {
  const parts = r.parcels.flatMap((p) => parseWktParts(p.geometrie_rd ?? ""));
  const points = gridOver(parts);
  const onParcel = onAny(parts, punt);
  const notities = parts.length && !onParcel ? [OFF_PARCEL] : [];
  if (!points.length) return { notities: [...notities, ONLY_POINT] };
  const unchecked = r.linked - r.parcels.length;
  if (unchecked > 0) notities.push(`${unchecked} of ${r.linked} linked parcels not checked`);
  if (onParcel) points.push(punt);
  return { vlak: points.map(safePoint), notities };
}

const addressPlace = Effect.fn("dso.addressPlace")(function* (input: string): PlaceFn<Place> {
  const r = yield* linkedParcels<Address, PerceelDoc>(CALLER, input, {
    fl: "identificatie,kadastrale_grootte,geometrie_rd",
    addressFields: ["centroide_rd", "gemeentecode"],
    max: MAX_PARCELS,
    placeHint: HINT,
  });
  const punt = yield* rdOf(r.address, r.address.weergavenaam);
  const gemeente = gemeenteOf(r.address);
  return {
    naam: r.address.weergavenaam,
    ...(r.approx ? { benadering: true } : {}),
    soort: "adres",
    punt: safePoint(punt),
    percelen: r.parcels.map((p) => ({ id: p.identificatie ?? "", grootteM2: p.kadastrale_grootte ?? null })),
    ...(gemeente ? { gemeente } : {}),
    ...sampled(r, punt),
  };
});

function pointPlace(naam: string, p: ParsedPoint): Effect.Effect<Place, ToolInputError> {
  if (!inNetherlands(p)) return Effect.fail(inputError(`"${naam}" lies outside the Netherlands`, HINT));
  const rd = p.kind === "rd" ? p : wgs84ToRd(p.lat, p.lon);
  const notities = p.kind === "wgs84" && p.swapped ? ["read as lon,lat and swapped to lat,lon"] : [];
  return Effect.succeed({ naam, soort: "punt", punt: safePoint([rd.x, rd.y]), percelen: [], notities });
}

/** The gemeente called `name` exactly; "Bergen" is two ("Bergen (L.)", "Bergen (NH.)") and is asked back. */
const gemeentePlace = Effect.fn("dso.gemeentePlace")(function* (input: string): PlaceFn<Place> {
  const typed = input.replace(GEMEENTE_WORD, "");
  const alias = placeAlias(typed);
  const name = alias ?? typed;
  const { docs } = yield* searchFree<PlaceDoc>(CALLER, { q: "*:*", fq: `type:gemeente AND gemeentenaam:"${quote(name)}"`, fl: "weergavenaam,gemeentenaam,gemeentecode,centroide_rd", rows: MAX_PARCELS });
  const asked = normQuotes(name);
  // an alias can be written unlike the official name (no article): a single answer to it is the one meant
  const doc = docs.find((d) => normQuotes(d.gemeentenaam ?? "") === asked) ?? (alias && docs.length === 1 ? docs[0] : undefined);
  const gemeente = doc && gemeenteOf(doc);
  if (!doc || !gemeente) {
    const near = docs.map((d) => d.gemeentenaam).join(", ");
    return yield* inputError(`"${input}" is no address and no gemeente`, near ? `Gemeenten with that name: ${near}. ${HINT}` : HINT);
  }
  const punt = yield* rdOf(doc, gemeente.naam);
  return { naam: doc.weergavenaam ?? gemeente.naam, soort: "gemeente", punt: safePoint(punt), percelen: [], gemeente, notities: [] };
});

/**
 * An address, 'lat,lon', RD 'x,y' or a gemeente name. A point costs no request and gets no parcel; a street, wijk,
 * woonplaats or postcode without a huisnummer is an input error.
 */
export const resolvePlace = Effect.fn("dso.resolvePlace")(function* (locatie: string): PlaceFn<Place> {
  const input = locatie.trim();
  const p = parsePoint(input);
  if (p) return yield* pointPlace(input, p);
  return yield* addressPlace(input).pipe(
    // only "no huisnummer" (no request made yet) leaves room for a gemeente name, which never holds a digit
    Effect.catchTag("ToolInputError", (e) => (e.message === noHuisnummerMessage(input) && !DIGIT.test(input) ? gemeentePlace(input) : Effect.fail(e))),
  );
});
