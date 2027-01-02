/**
 * pdok_address: one address with its building facts. The Locatieserver adres doc (ids, area codes, linked parcels,
 * point), then the BAG verblijfsobject / ligplaats / standplaats by its identificatie, then its panden. Three requests;
 * the BAG part is cached as the shaped rows (keyed by object id and geometry), a failed pand is left out of the cache.
 */
import { Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { inputError, type SourceUnavailable, type UpstreamError } from "../../core/errors.ts";
import { lacking, rowsIn } from "../../core/http/count.ts";
import { Upstream } from "../../core/http/upstream.ts";
import type { Geometry } from "../../lib/geo.ts";
import { qs } from "../../lib/odata.ts";
import { findAddressDoc, type AdresDoc } from "../shared/pdok.ts";
import { AREA_FL, AREA_TYPES, areaOf, BAG_BREAKER, CRS_GEOMETRY, CRS_PUNT, DAY_S, LICENCE_BRK, LOC_CALLER, MAX_ITEMS, SOURCE, puntOf, thinGeometry, type AreaRef, type AreaType } from "./client.ts";
import { type Punt } from "../shared/point.ts";
import type { PdokFn } from "./types.ts";

export const BAG = "https://api.pdok.nl/kadaster/bag/ogc/v2";
/** Panden fetched per address; a complex with more says how many were left out. */
const MAX_PANDEN = 5;
const PAND_CONCURRENCY = 3;
/** BAG's placeholder for an unknown bouwjaar (seen on panden in Amsterdam). */
export const UNKNOWN_BOUWJAAR = 1005;
export const NOTE_BOUWJAAR = "BAG bouwjaar 1005 = unknown (shown as null)";
const ADDRESS_FL = `${AREA_FL},postcode,huisnummer,nummeraanduiding_id,adresseerbaarobject_id,gekoppeld_perceel,centroide_ll,centroide_rd`;
const PLACE_HINT = "For a place or area use pdok_locate.";

/** BAG object type code (digits 5-6 of an identificatie) → the BAG collection. */
const OBJECT_COLLECTIONS: Record<string, "verblijfsobject" | "ligplaats" | "standplaats"> = { "01": "verblijfsobject", "02": "ligplaats", "03": "standplaats" };

interface AddressDoc extends AdresDoc {
  postcode?: string;
  huisnummer?: number;
  nummeraanduiding_id?: string;
  adresseerbaarobject_id?: string;
  gekoppeld_perceel?: string[];
  centroide_ll?: string;
  centroide_rd?: string;
}

interface Feature<P> {
  geometry?: Geometry | null;
  properties: P;
}

interface ObjectProps {
  identificatie: string;
  oppervlakte?: number | null;
  gebruiksdoel?: string | null;
  status?: string | null;
  "pand.href"?: string[] | null;
}

interface PandProps {
  identificatie: string;
  bouwjaar?: number | null;
  gebruiksdoel?: string | null;
  status?: string | null;
  aantal_verblijfsobjecten?: number | null;
}

export interface BagObject {
  soort: string;
  identificatie: string;
  oppervlakteM2: number | null;
  gebruiksdoelen: string[];
  status: string | null;
  geometrie?: Geometry;
}

export interface Pand {
  identificatie: string | null;
  bouwjaar: number | null;
  status: string | null;
  gebruiksdoelen: string[];
  aantalVerblijfsobjecten: number | null;
  geometrie?: Geometry;
  /** This pand could not be fetched; the other parts are valid. */
  fout?: string;
}

/** The BAG part of an answer: what the cache keeps. */
interface BagPart {
  object: BagObject | null;
  panden: Pand[];
  meerPanden?: number;
  notities: string[];
  bron: string[];
}

/** "winkelfunctie,woonfunctie" → ["winkelfunctie", "woonfunctie"]. */
export function splitDoelen(s: string | null | undefined): string[] {
  return s ? s.split(",").map((x) => x.trim()).filter(Boolean) : [];
}

function toObject(soort: string, f: Feature<ObjectProps>, geometry: boolean): BagObject {
  const p = f.properties;
  const g = geometry && f.geometry ? thinGeometry(f.geometry) : undefined;
  return { soort, identificatie: p.identificatie, oppervlakteM2: p.oppervlakte ?? null, gebruiksdoelen: splitDoelen(p.gebruiksdoel), status: p.status ?? null, ...(g ? { geometrie: g } : {}) };
}

/** A pand with whether its bouwjaar was BAG's placeholder, and the URL asked. */
interface PandFetch {
  pand: Pand;
  url: string;
  placeholder: boolean;
}

function toPand(f: Feature<PandProps>, geometry: boolean): Pand {
  const p = f.properties;
  const g = geometry && f.geometry ? thinGeometry(f.geometry) : undefined;
  return {
    identificatie: p.identificatie,
    bouwjaar: p.bouwjaar === UNKNOWN_BOUWJAAR ? null : (p.bouwjaar ?? null),
    status: p.status ?? null,
    gebruiksdoelen: splitDoelen(p.gebruiksdoel),
    aantalVerblijfsobjecten: p.aantal_verblijfsobjecten ?? null,
    ...(g ? { geometrie: g } : {}),
  };
}

function failedPand(href: string, message: string): PandFetch {
  const pand: Pand = { identificatie: null, bouwjaar: null, status: null, gebruiksdoelen: [], aantalVerblijfsobjecten: null, fout: `pand ${href.split("/").pop()}: ${message}` };
  return { pand, url: href, placeholder: false };
}

function bagJson<A>(url: string): Effect.Effect<A, UpstreamError | SourceUnavailable, Upstream> {
  return Effect.flatMap(Upstream, (up) => up.json<A>({ source: SOURCE, url, breakerKey: BAG_BREAKER }));
}

/** One pand by its href; a failure is a `fout` on this pand, not on the answer. Only hrefs on the BAG API are followed. */
function fetchPand(href: string, geometry: boolean): Effect.Effect<PandFetch, SourceUnavailable, Upstream> {
  if (!href.startsWith(`${BAG}/`)) return Effect.succeed(failedPand(href, "not a BAG URL"));
  const url = `${href}?f=json`;
  return bagJson<Feature<PandProps> | null>(url).pipe(
    Effect.flatMap((f) => (f?.properties ? Effect.succeed(f) : Effect.fail(lacking("no properties", url, SOURCE)))),
    Effect.map((f) => ({ pand: toPand(f, geometry), url, placeholder: f.properties.bouwjaar === UNKNOWN_BOUWJAAR })),
    Effect.catchTag("UpstreamError", (e) => Effect.succeed(failedPand(href, e.status && e.reason !== "refused" ? `HTTP ${e.status}` : e.message))),
  );
}

const fetchBag = Effect.fn("pdok.fetchBag")(function* (collection: string, id: string, geometry: boolean): PdokFn<BagPart> {
  const url = `${BAG}/collections/${collection}/items${qs({ identificatie: id, f: "json" })}`;
  const found = yield* bagJson<{ features?: Feature<ObjectProps>[] }>(url);
  const [feature] = yield* rowsIn(found?.features, url, SOURCE);
  if (!feature) return { object: null, panden: [], notities: [`BAG has no ${collection} ${id}`], bron: [url] };
  const hrefs = feature.properties["pand.href"] ?? [];
  const shown = hrefs.slice(0, MAX_PANDEN);
  // at most 5 and 3 at a time: the fan-out is bounded
  const fetched = yield* Effect.forEach(shown, (h) => fetchPand(h, geometry), { concurrency: PAND_CONCURRENCY });
  return {
    object: toObject(collection, feature, geometry),
    panden: fetched.map((x) => x.pand),
    ...(hrefs.length > shown.length ? { meerPanden: hrefs.length - shown.length } : {}),
    notities: fetched.some((x) => x.placeholder) ? [NOTE_BOUWJAAR] : [],
    bron: [url, ...fetched.map((x) => x.url)],
  };
});

/** The part of the answer the Locatieserver doc gives. */
interface AddressPart {
  adres: { weergavenaam: string; postcode: string | null; huisnummer: number | null; huisletter: string | null; toevoeging: string | null; adrestype: string | null; nummeraanduiding: string | null };
  gebied: Record<AreaType, AreaRef | null>;
  percelen: string[];
  meerPercelen?: number;
  punt: Punt | null;
}

function addressPart(d: AddressDoc): AddressPart {
  const gebied = {} as Record<AreaType, AreaRef | null>;
  for (const t of AREA_TYPES) gebied[t] = areaOf(d, t);
  const ids = (d.gekoppeld_perceel ?? []).filter(Boolean);
  return {
    adres: {
      weergavenaam: d.weergavenaam,
      postcode: d.postcode ?? null,
      huisnummer: d.huisnummer ?? null,
      huisletter: d.huisletter ?? null,
      toevoeging: d.huisnummertoevoeging ?? null,
      adrestype: d.adrestype ?? null,
      nummeraanduiding: d.nummeraanduiding_id ?? null,
    },
    gebied,
    percelen: ids.slice(0, MAX_ITEMS),
    ...(ids.length > MAX_ITEMS ? { meerPercelen: ids.length - MAX_ITEMS } : {}),
    punt: puntOf(d) ?? null,
  };
}

/** Only a verblijfsobject, ligplaats or standplaats id has a BAG object; a doc without one is a data gap. */
function collectionOf(id: string | undefined): string | undefined {
  return id ? OBJECT_COLLECTIONS[id.slice(4, 6)] : undefined;
}

export interface AddressResult extends AddressPart {
  object: BagObject | null;
  panden: Pand[];
  meerPanden?: number;
  benadering?: boolean;
  notities?: string[];
  licentie: string;
  crs: string;
  bron: string[];
}

/** A cached BAG part with a failed pand is returned but not kept: a transient failure must not stand for a day. */
function complete(part: BagPart): boolean {
  return !part.panden.some((p) => p.fout);
}

const LICENCE_BAG = "BAG: Public Domain Mark 1.0";

export const pdokAddress = Effect.fn("pdok.address")(function* (input: { adres: string; geometrie: boolean }): PdokFn<AddressResult> {
  const { doc, url, approx } = yield* findAddressDoc<AddressDoc>(LOC_CALLER, input.adres, ADDRESS_FL, PLACE_HINT);
  const objectId = doc.adresseerbaarobject_id;
  const collection = collectionOf(objectId);
  if (!objectId || !collection) return yield* inputError(`PDOK has no BAG object for ${doc.weergavenaam}`, "The address exists but is linked to no verblijfsobject, ligplaats or standplaats.");
  const cache = yield* Cache;
  const bag = yield* cache.cached({ source: SOURCE, key: `address:${collection}:${objectId}:${input.geometrie}`, ttlSeconds: DAY_S, valid: complete }, fetchBag(collection, objectId, input.geometrie));
  const part = addressPart(doc);
  return {
    ...part,
    object: bag.object,
    panden: bag.panden,
    ...(bag.meerPanden ? { meerPanden: bag.meerPanden } : {}),
    ...(approx ? { benadering: true } : {}),
    ...(bag.notities.length ? { notities: bag.notities } : {}),
    licentie: part.percelen.length ? `${LICENCE_BAG}; ${LICENCE_BRK}` : LICENCE_BAG,
    crs: input.geometrie ? `${CRS_PUNT}; ${CRS_GEOMETRY}` : CRS_PUNT,
    bron: [url, ...bag.bron],
  };
});
