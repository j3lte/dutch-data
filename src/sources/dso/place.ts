/**
 * Where a question is about, in RD (EPSG:28992): an address with its parcels, a coordinate, or a gemeente. An address
 * also gives points spread over its parcels: a point alone misses plans that lie on another part of the parcel.
 */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { inputError, type SourceUnavailable, type ToolInputError, type UpstreamError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { inPoly, parseWktParts, wktPoint, type Geometry } from "../../lib/geo.ts";
import { areaOf, gridInside, type Grid } from "../../lib/grid.ts";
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
/** Points every parcel gets whatever its size: a garage next to a field must not be skipped. */
const MIN_QUOTA = 20;
/** Metres between points above which the answer says that something smaller can be missed. */
const COARSE_STEP = 5;
const HINT = "Give an address with street + number + place ('Dam 1, Amsterdam'), a coordinate ('52.3731,4.8926' or RD '121000,487000') or a gemeente name ('gemeente Utrecht').";
const ONLY_POINT = "only the address point was checked: another plan or bestemming can apply elsewhere on the parcel";
const OFF_PARCEL = "the address point does not lie on its linked parcel";
const GEMEENTE_WORD = /^gemeente\s+/i;
const DIGIT = /\d/;
const DOTS = /\./g;

type Xy = [number, number];

export interface Place {
  naam: string;
  /** A fuzzy address match, not the exact street + number. */
  benadering?: boolean;
  soort: "adres" | "punt" | "gemeente";
  punt: Xy;
  /** Points spread over the parcels of an address, the address point included when it lies on one. */
  vlak?: Xy[];
  /** The widest spacing of the points on a parcel, in metres. */
  rasterM?: number;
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

/** The grid over one parcel, closer to its border when it is narrow. */
function gridOver(parts: readonly Geometry[], max: number): Grid {
  const grid = gridInside(parts, { max, margin: MARGIN });
  return grid.points.length < MIN_POINTS ? gridInside(parts, { max, margin: NARROW_MARGIN }) : grid;
}

function onAny(parts: readonly Geometry[], [x, y]: Xy): boolean {
  return parts.some((g) => inPoly(x, y, g));
}

interface Outline {
  id: string;
  parts: Geometry[];
  area: number;
}

function outlineOf(p: PerceelDoc): Outline {
  const parts = parseWktParts(p.geometrie_rd ?? "");
  return { id: p.identificatie ?? "", parts, area: parts.reduce((sum, g) => sum + areaOf(g), 0) };
}

interface Sample {
  points: Xy[];
  step: number;
  /** Parcels that got no point. */
  missed: string[];
}

/** A grid per parcel, at most MAX_POINTS in all: each its minimum, the rest by area. */
function sample(outlines: readonly Outline[]): Sample {
  const usable = outlines.filter((o) => o.area > 0);
  const total = usable.reduce((sum, o) => sum + o.area, 0);
  const rest = MAX_POINTS - MIN_QUOTA * usable.length;
  const points = new Map<string, Xy>();
  const sampled = new Set<Outline>();
  let step = 0;
  for (const outline of usable) {
    const grid = gridOver(outline.parts, MIN_QUOTA + Math.floor((rest * outline.area) / total));
    if (grid.points.length) sampled.add(outline);
    for (const p of grid.points) points.set(p.join(" "), p);
    step = Math.max(step, grid.step);
  }
  return { points: [...points.values()], step: round(step, 1), missed: outlines.filter((o) => !sampled.has(o)).map((o) => o.id) };
}

function noPointNote(missed: readonly string[]): string[] {
  return missed.length ? [`no point checked on parcel ${missed.join(", ")} (no usable outline, or too narrow): another plan or bestemming can apply there`] : [];
}

function uncheckedNote(r: LinkedParcels<Address, PerceelDoc>): string[] {
  const unchecked = r.linked - r.parcels.length;
  return r.parcels.length && unchecked > 0 ? [`${unchecked} of ${r.linked} linked parcels not checked`] : [];
}

function stepNote(step: number): string[] {
  return step > COARSE_STEP ? [`the points on the parcel are up to ${step} m apart: something smaller between them can be missed`] : [];
}

/** What the parcels of an address add: the points to check and what the reader must know about them. */
function sampled(r: LinkedParcels<Address, PerceelDoc>, punt: Xy): { vlak?: Xy[]; rasterM?: number; notities: string[] } {
  const outlines = r.parcels.map(outlineOf);
  const parts = outlines.flatMap((o) => o.parts);
  const { points, step, missed } = sample(outlines);
  const onParcel = onAny(parts, punt);
  const offParcel = parts.length && !onParcel ? [OFF_PARCEL] : [];
  const gaps = [...noPointNote(missed), ...uncheckedNote(r)];
  if (!points.length) return { notities: [...offParcel, ONLY_POINT, ...gaps] };
  if (onParcel) points.push(punt);
  return { vlak: points.map(safePoint), rasterM: step, notities: [...offParcel, ...gaps, ...stepNote(step)] };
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

/** Gemeente names without diacritics and dots: "Sudwest-Fryslan" is "Súdwest-Fryslân", "Bergen (NH.)" is "Bergen (NH)". */
function gemeenteKey(name: string): string {
  return normQuotes(name).replace(DOTS, "");
}

/** The one gemeente called `name`; "Bergen" is none of "Bergen (L)" and "Bergen (NH)" and is asked back. */
const gemeentePlace = Effect.fn("dso.gemeentePlace")(function* (input: string): PlaceFn<Place> {
  const typed = input.replace(GEMEENTE_WORD, "");
  const alias = placeAlias(typed);
  const name = alias ?? typed;
  const { docs } = yield* searchFree<PlaceDoc>(CALLER, { q: "*:*", fq: `type:gemeente AND gemeentenaam:"${quote(name)}"`, fl: "weergavenaam,gemeentenaam,gemeentecode,centroide_rd", rows: MAX_PARCELS });
  const asked = gemeenteKey(name);
  const exact = docs.filter((d) => gemeenteKey(d.gemeentenaam ?? "") === asked);
  // an alias can be written unlike the official name (no article): a single answer to it is the one meant
  const [doc, second] = exact.length === 0 && alias && docs.length === 1 ? docs : exact;
  const gemeente = doc && !second ? gemeenteOf(doc) : undefined;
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
