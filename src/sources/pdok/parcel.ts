/**
 * pdok_parcel: kadastrale percelen at an address, at a coordinate or by kadastrale aanduiding, from the
 * Locatieserver's perceel docs (BRK kadastrale kaart, CC BY 4.0 Kadaster): identification, kadastrale gemeente, size
 * and point, optionally the outline. No owner and no price: those are not open data.
 */
import { Effect } from "effect";
import { inputError } from "../../core/errors.ts";
import { parseWkt, type Geometry } from "../../lib/geo.ts";
import { inNetherlands, parsePoint, type ParsedPoint } from "../../lib/rd.ts";
import { findAddressDoc, quote, reversePage, searchFree, type AdresDoc, type PdokDoc } from "../shared/pdok.ts";
import { CRS_GEOMETRY, CRS_PUNT, GEOMETRY_DECIMALS, LOC_CALLER, MAX_ITEMS, neitherPointNorAddress, puntOf, thinGeometry, type Punt } from "./client.ts";
import type { Pdok, PdokFn } from "./types.ts";

const LICENCE = "CC BY 4.0, Kadaster";
export const PERCEEL_FL = "identificatie,kadastrale_gemeentecode,kadastrale_gemeentenaam,kadastrale_sectie,perceelnummer,kadastrale_grootte,centroide_ll,centroide_rd";
const PLACE_HINT = "For a place or area use pdok_locate.";
const PARCEL_HINT = "Give an address ('Dam 1, Amsterdam'), a point ('52.3731,4.8926' or RD '121000,487000') or a kadastrale aanduiding ('ASD04 F 6417', 'ASD04-F-6417', 'Amsterdam F 6417').";

/** A kadastrale aanduiding as typed: with the kadastrale gemeente's code (ASD04) or its name (Amsterdam). */
export type Aanduiding = { kind: "code"; identificatie: string } | { kind: "naam"; gemeente: string; sectie: string; nummer: number };

const CODE_FORM = /^([a-z]{3}\d{2})[\s-]+([a-z]{1,2})[\s-]+(\d+)$/i;
/** Three letters and two digits start a kadastrale gemeente code ("ASD04"): no address looks like it. */
const CODE_LEAD = /^[a-z]{3}\d{2}[\s-]/i;
const PLACE_TAIL = /\s*,.*$/;
// The name may not end in a digit: "Oudegracht 99 A 1" is an address with letter and toevoeging, not a parcel.
const NAME_FORM = /^([^,\d](?:[^,]*[^,\d])?)[\s-]+([a-z]{1,2})[\s-]+(\d+)$/i;

/** Whether the input starts like a kadastrale gemeente code: it is meant as an aanduiding, and a bad one is an error. */
export function looksLikeCode(input: string): boolean {
  return CODE_LEAD.test(input.trim());
}

/**
 * "ASD04 F 6417", "asd04-f-6417" → identificatie ASD04-F-6417; "Amsterdam F 6417" → name, sectie, number; else undefined.
 * A trailing ", plaats" is ignored ("ASD04 F 6417, Amsterdam").
 */
export function parseAanduiding(input: string): Aanduiding | undefined {
  const s = input.trim().replace(PLACE_TAIL, "");
  const c = CODE_FORM.exec(s);
  if (c) return { kind: "code", identificatie: `${(c[1] as string).toUpperCase()}-${(c[2] as string).toUpperCase()}-${Number(c[3])}` };
  const n = NAME_FORM.exec(s);
  return n ? { kind: "naam", gemeente: n[1] as string, sectie: (n[2] as string).toUpperCase(), nummer: Number(n[3]) } : undefined;
}

export interface PerceelDoc extends PdokDoc {
  identificatie?: string;
  kadastrale_gemeentecode?: string;
  kadastrale_gemeentenaam?: string;
  kadastrale_sectie?: string;
  perceelnummer?: number;
  kadastrale_grootte?: number;
  centroide_ll?: string;
  centroide_rd?: string;
  geometrie_ll?: string;
  geometrie_rd?: string;
}

export interface Perceel {
  identificatie: string;
  kadastraleGemeente: { code: string | null; naam: string | null };
  sectie: string | null;
  perceelnummer: number | null;
  grootteM2: number | null;
  /** Only the BRK kadastrale kaart knows it (pdok_features); the Locatieserver does not. */
  soortGrootte: string | null;
  punt: Punt | null;
  geometrie?: Geometry;
}

/** The outline of a perceel doc, thinned to 0.1 m. */
function outline(d: PerceelDoc, rd: boolean): Geometry | undefined {
  const wkt = rd ? d.geometrie_rd : d.geometrie_ll;
  const g = wkt ? parseWkt(wkt) : null;
  return g ? thinGeometry(g, GEOMETRY_DECIMALS) : undefined;
}

/** A perceel row from a Locatieserver doc; the outline in RD (`geometrie_rd`) instead of WGS84 when `rd`. */
export function toPerceel(d: PerceelDoc, withGeometry: boolean, rd = false): Perceel {
  const geometrie = withGeometry ? outline(d, rd) : undefined;
  return {
    identificatie: d.identificatie ?? "",
    kadastraleGemeente: { code: d.kadastrale_gemeentecode ?? null, naam: d.kadastrale_gemeentenaam ?? null },
    sectie: d.kadastrale_sectie ?? null,
    perceelnummer: d.perceelnummer ?? null,
    grootteM2: d.kadastrale_grootte ?? null,
    soortGrootte: null,
    punt: puntOf(d) ?? null,
    ...(geometrie ? { geometrie } : {}),
  };
}

function fieldList(geometry: boolean): string {
  return geometry ? `${PERCEEL_FL},geometrie_ll` : PERCEEL_FL;
}

/** What one way of finding parcels returns: the docs, how many more matched than are listed, the URLs asked and what to tell the reader. */
interface Found {
  docs: PerceelDoc[];
  /** Parcels that matched but are not in `docs` (capped at MAX_ITEMS). */
  meer: number;
  bron: string[];
  adres?: string;
  benadering?: boolean;
  notities: string[];
}

const NO_PARCEL_AT_POINT = "no perceel at this point (public roads and water are often no perceel)";

const parcelsAtPoint = Effect.fn("pdok.parcelsAtPoint")(function* (p: ParsedPoint, geometry: boolean): PdokFn<Found> {
  const at = p.kind === "rd" ? { x: p.x, y: p.y } : { lat: p.lat, lon: p.lon };
  const page = yield* reversePage<PerceelDoc>(LOC_CALLER, at, ["perceel"], { distance: 0, rows: MAX_ITEMS, fl: fieldList(geometry) });
  // a point lies in one perceel (two at most, on a shared edge): never more than MAX_ITEMS
  const notities = [...(p.kind === "wgs84" && p.swapped ? ["read as lon,lat and swapped to lat,lon"] : []), ...(page.docs.length ? [] : [NO_PARCEL_AT_POINT])];
  return { docs: page.docs, meer: 0, bron: [page.url], notities };
});

/** fq of a name-based aanduiding: kadastrale gemeente (by name, any case), sectie and number. */
function nameFq(a: Extract<Aanduiding, { kind: "naam" }>): string {
  return `type:perceel AND kadastrale_gemeentenaam:"${quote(a.gemeente)}" AND kadastrale_sectie:"${a.sectie}" AND perceelnummer:${a.nummer}`;
}

/** A name matches every kadastrale gemeente of that name: all are returned, and the reader is told. */
function spanNote(docs: readonly PerceelDoc[]): string[] {
  const codes = [...new Set(docs.map((d) => d.kadastrale_gemeentecode ?? ""))];
  return codes.length > 1 ? [`the name matches ${codes.length} kadastrale gemeenten (${codes.join(", ")}): all are listed; use the code form ('ASD04 F 6417') to pick one`] : [];
}

const parcelsByAanduiding = Effect.fn("pdok.parcelsByAanduiding")(function* (a: Aanduiding, input: string, geometry: boolean): PdokFn<Found> {
  const fq = a.kind === "code" ? `type:perceel AND identificatie:"${a.identificatie}"` : nameFq(a);
  const page = yield* searchFree<PerceelDoc>(LOC_CALLER, { q: "*:*", fq, fl: fieldList(geometry), rows: MAX_ITEMS });
  if (!page.docs.length) return yield* inputError(`perceel not found: ${input}`, `${PARCEL_HINT} Appartementsrechten (A1, A2) are not parcels here.`);
  return { docs: page.docs, meer: Math.max(0, page.numFound - page.docs.length), bron: [page.url], notities: a.kind === "naam" ? spanNote(page.docs) : [] };
});

interface LinkedAddress extends AdresDoc {
  gekoppeld_perceel?: string[];
}

const parcelsAtAddress = Effect.fn("pdok.parcelsAtAddress")(function* (input: string, geometry: boolean): PdokFn<Found> {
  const { doc, url, approx } = yield* findAddressDoc<LinkedAddress>(LOC_CALLER, input, "gekoppeld_perceel", PLACE_HINT);
  const ids = (doc.gekoppeld_perceel ?? []).filter(Boolean);
  const base = { adres: doc.weergavenaam, ...(approx ? { benadering: true } : {}) };
  if (!ids.length) return { ...base, docs: [], meer: 0, bron: [url], notities: ["no perceel is linked to this address"] };
  const shown = ids.slice(0, MAX_ITEMS);
  const list = shown.map((i) => `"${quote(i)}"`).join(" OR ");
  const page = yield* searchFree<PerceelDoc>(LOC_CALLER, { q: "*:*", fq: `type:perceel AND identificatie:(${list})`, fl: fieldList(geometry), rows: MAX_ITEMS });
  // the address lists its parcels in a meaningful order (main parcel first): keep it
  const order = new Map(shown.map((id, i) => [id, i]));
  const docs = [...page.docs].sort((x, y) => (order.get(x.identificatie ?? "") ?? 0) - (order.get(y.identificatie ?? "") ?? 0));
  const missing = shown.length - docs.length;
  const notities = missing > 0 ? [`${missing} linked perceel id${missing > 1 ? "s are" : " is"} not in the Locatieserver (not listed)`] : [];
  return { ...base, docs, meer: ids.length - shown.length, bron: [url, page.url], notities };
});

function find(input: string, geometry: boolean): Pdok<Found> {
  const p = parsePoint(input);
  if (p && inNetherlands(p)) return parcelsAtPoint(p, geometry);
  const a = parseAanduiding(input);
  if (a) return parcelsByAanduiding(a, input, geometry);
  // "ASD04 F 99999999x" is a malformed aanduiding, never an address
  if (looksLikeCode(input)) return Effect.fail(inputError(`"${input}" is not a kadastrale aanduiding`, PARCEL_HINT));
  const lookup = parcelsAtAddress(input, geometry);
  // two numbers outside the country ("3511 99") may still be an address
  return p ? neitherPointNorAddress(lookup, input, PARCEL_HINT) : lookup;
}

export interface ParcelResult {
  percelen: Perceel[];
  meer?: number;
  adres?: string;
  benadering?: boolean;
  notities?: string[];
  licentie: string;
  crs: string;
  bron: string[];
}

export const pdokParcel = Effect.fn("pdok.parcel")(function* (input: { locatie: string; geometrie: boolean }): PdokFn<ParcelResult> {
  const found = yield* find(input.locatie.trim(), input.geometrie);
  const docs = found.docs.slice(0, MAX_ITEMS);
  return {
    percelen: docs.map((d) => toPerceel(d, input.geometrie)),
    ...(found.meer > 0 ? { meer: found.meer } : {}),
    ...(found.adres ? { adres: found.adres } : {}),
    ...(found.benadering ? { benadering: true } : {}),
    ...(found.notities.length ? { notities: found.notities } : {}),
    licentie: LICENCE,
    crs: input.geometrie ? `${CRS_PUNT}; ${CRS_GEOMETRY}` : CRS_PUNT,
    bron: found.bron,
  };
});
