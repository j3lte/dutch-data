/**
 * pdok_features: the objects of one collection (pand, verblijfsobject, ligplaats, standplaats, perceel) in a small area,
 * from the BAG OGC API and the BRK kadastrale kaart OGC API. PDOK has no counting, no `skipGeometry` and no
 * `properties` parameter, so a request returns whole features and the shaping happens here.
 *
 * `bij` mode (a point or address and a radius): a perceel asks the Locatieserver (`reverse type=perceel`, sorted by
 * distance by the server); the BAG collections take one request of up to 1 000 items for the circle's box, then keep
 * what lies within the radius, nearest first. `bbox` mode: `limit` items in server order. Every collection is one entry
 * of COLLECTIONS (url, filters it takes, row mapper), so the flow below has no per-collection branches.
 */
import { Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { fromPure, inputError } from "../../core/errors.ts";
import { Upstream } from "../../core/http/upstream.ts";
import { distanceToGeometry, representativePoint, type Geometry, type Position } from "../../lib/geo.ts";
import { round } from "../../lib/numbers.ts";
import { qs } from "../../lib/odata.ts";
import { inNetherlands, parsePoint, wgs84ToRd } from "../../lib/rd.ts";
import { locate, reversePage } from "../shared/pdok.ts";
import { BAG, NOTE_BOUWJAAR, UNKNOWN_BOUWJAAR, splitDoelen } from "./address.ts";
import { BAG_BREAKER, BRK_BREAKER, CRS_GEOMETRY, CRS_PUNT, DAY_S, GEOMETRY_DECIMALS, LOC_CALLER, RD_DECIMALS, SOURCE, puntFromRd, puntFromWgs84, thinGeometry, type Punt } from "./client.ts";
import { PERCEEL_FL, toPerceel, type PerceelDoc } from "./parcel.ts";
import type { Pdok, PdokFn } from "./types.ts";

export const BRK = "https://api.pdok.nl/kadaster/brk-kadastrale-kaart/ogc/v1";
const RD_CRS = "http://www.opengis.net/def/crs/EPSG/0/28992";
const CRS_PUNT_RD = "punt: x/y RD (EPSG:28992) en lat/lon WGS84 (EPSG:4326)";
const CRS_GEOMETRY_RD = "geometrie: GeoJSON, x/y RD (EPSG:28992)";
/** PDOK's cap per page; in `bij` mode one page serves the circle. */
const PAGE = 1000;
const MAX_SIDE_DEG = 0.05;
/** Metres per degree, rounded down so the circle's box is a little too large rather than too small. */
const M_PER_DEG_LAT = 110_500;
const M_PER_DEG_LON_EQUATOR = 111_000;

export const COLLECTION_IDS = ["pand", "verblijfsobject", "ligplaats", "standplaats", "perceel"] as const;
export type CollectionId = (typeof COLLECTION_IDS)[number];
export type FilterName = "bouwjaar" | "gebruiksdoel" | "minOppervlakte";
export type CrsChoice = "wgs84" | "rd";

/** The 11 gebruiksfuncties of the BAG. */
export const GEBRUIKSDOELEN = [
  "woonfunctie",
  "bijeenkomstfunctie",
  "celfunctie",
  "gezondheidszorgfunctie",
  "industriefunctie",
  "kantoorfunctie",
  "logiesfunctie",
  "onderwijsfunctie",
  "sportfunctie",
  "winkelfunctie",
  "overige gebruiksfunctie",
] as const;

interface Feature {
  geometry?: Geometry | null;
  properties: Record<string, unknown>;
}

interface Page {
  features?: Feature[];
  links?: { rel?: string }[];
}

/** One row of the answer; `punt` is the representative point of the feature in both systems. */
export interface FeatureRow {
  identificatie: string;
  punt: Punt | null;
  afstandM?: number;
  geometrie?: Geometry;
  [field: string]: unknown;
}

/** The fields of a row that the collection decides (everything but punt, afstand and geometry). */
type Fields = Record<string, unknown>;

interface CollectionSpec {
  /** Items URL of the OGC API. */
  url: string;
  breaker: string;
  /** Server-side filters this collection takes (its queryables). */
  filters: readonly FilterName[];
  licence: string;
  shape: (p: Record<string, unknown>) => Fields;
  /** Statuses a list leaves out: demolished, never built, withdrawn or wrongly entered objects (BAG keeps them). */
  excluded: readonly string[];
  /** Notes a page of features earns (e.g. BAG's bouwjaar placeholder). */
  notes: (fs: readonly Feature[]) => string[];
}

const BAG_LICENCE = "BAG: Public Domain Mark 1.0";
const BRK_LICENCE = "CC BY 4.0, Kadaster";

function text(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

function num(v: unknown): number | null {
  return typeof v === "number" ? v : null;
}

/** "Dam 1A-2, 1012JS Amsterdam" from a BAG object's address properties; null without a street. */
function adresOf(p: Record<string, unknown>): string | null {
  const street = text(p.openbare_ruimte_naam);
  if (!street) return null;
  const toev = text(p.toevoeging);
  const nr = `${num(p.huisnummer) ?? ""}${text(p.huisletter) ?? ""}${toev ? `-${toev}` : ""}`;
  const place = [text(p.postcode), text(p.woonplaats_naam)].filter(Boolean).join(" ");
  return [[street, nr].filter(Boolean).join(" "), place].filter(Boolean).join(", ");
}

function placeShape(p: Record<string, unknown>): Fields {
  return { identificatie: text(p.identificatie) ?? "", status: text(p.status), adres: adresOf(p) };
}

/** BAG statuses of objects that do not (or no longer) exist. */
const PAND_GONE = ["Pand gesloopt", "Niet gerealiseerd pand", "Pand ten onrechte opgevoerd"] as const;
const VBO_GONE = ["Verblijfsobject ingetrokken", "Niet gerealiseerd verblijfsobject", "Verblijfsobject ten onrechte opgevoerd"] as const;
const PLAATS_GONE = ["Plaats ingetrokken"] as const;

export const COLLECTIONS: Record<CollectionId, CollectionSpec> = {
  pand: {
    url: `${BAG}/collections/pand/items`,
    breaker: BAG_BREAKER,
    filters: ["bouwjaar", "gebruiksdoel"],
    licence: BAG_LICENCE,
    excluded: PAND_GONE,
    shape: (p) => ({
      identificatie: text(p.identificatie) ?? "",
      bouwjaar: p.bouwjaar === UNKNOWN_BOUWJAAR ? null : num(p.bouwjaar),
      status: text(p.status),
      gebruiksdoelen: splitDoelen(text(p.gebruiksdoel)),
      aantalVerblijfsobjecten: num(p.aantal_verblijfsobjecten),
    }),
    notes: (fs) => (fs.some((f) => f.properties.bouwjaar === UNKNOWN_BOUWJAAR) ? [NOTE_BOUWJAAR] : []),
  },
  verblijfsobject: {
    url: `${BAG}/collections/verblijfsobject/items`,
    breaker: BAG_BREAKER,
    filters: ["gebruiksdoel", "minOppervlakte"],
    licence: BAG_LICENCE,
    excluded: VBO_GONE,
    shape: (p) => ({ identificatie: text(p.identificatie) ?? "", oppervlakteM2: num(p.oppervlakte), gebruiksdoelen: splitDoelen(text(p.gebruiksdoel)), status: text(p.status), adres: adresOf(p) }),
    notes: () => [],
  },
  ligplaats: { url: `${BAG}/collections/ligplaats/items`, breaker: BAG_BREAKER, filters: [], licence: BAG_LICENCE, excluded: PLAATS_GONE, shape: placeShape, notes: () => [] },
  standplaats: { url: `${BAG}/collections/standplaats/items`, breaker: BAG_BREAKER, filters: [], licence: BAG_LICENCE, excluded: PLAATS_GONE, shape: placeShape, notes: () => [] },
  perceel: {
    url: `${BRK}/collections/perceel/items`,
    breaker: BRK_BREAKER,
    filters: [],
    licence: BRK_LICENCE,
    excluded: [],
    shape: (p) => {
      const code = text(p.akr_kadastrale_gemeente_code_waarde);
      const sectie = text(p.sectie);
      const nummer = num(p.perceelnummer);
      return {
        identificatie: `${code ?? ""}-${sectie ?? ""}-${nummer ?? ""}`,
        kadastraleGemeente: { code, naam: text(p.kadastrale_gemeente_waarde) },
        sectie,
        perceelnummer: nummer,
        grootteM2: num(p.kadastrale_grootte_waarde),
        soortGrootte: text(p.soort_grootte_waarde),
      };
    },
    notes: () => [],
  },
};

// ---------------------------------------------------------------------------------------------------- filters

export interface FeaturesInput {
  collectie: CollectionId;
  bij?: string;
  straalM: number;
  bbox?: readonly number[];
  bouwjaar?: string;
  gebruiksdoel?: string;
  minOppervlakte?: number;
  limit: number;
  geometrie: boolean;
  crs: CrsChoice;
}

const BOUWJAAR_HINT = "Give a year ('1990'), a range ('1900-1950') or a comparison ('<1900', '<=1950', '>1990', '>=2000').";
const RANGE = /^(\d{4})\s*-\s*(\d{4})$/;
const COMPARE = /^(<=|>=|<|>|=)?\s*(\d{4})$/;

/** A bouwjaar filter as CQL2 and the lowest year it admits (BAG's placeholder 1005 must not leak into ranges that reach it). */
function bouwjaarClause(v: string): { cql: string; lowest: number } {
  const s = v.trim();
  const r = RANGE.exec(s);
  if (r) {
    const [from, to] = [Number(r[1]), Number(r[2])];
    if (from > to) throw inputError(`bouwjaar range runs backwards: ${v}`, BOUWJAAR_HINT);
    return { cql: `bouwjaar >= ${from} AND bouwjaar <= ${to}`, lowest: from };
  }
  const c = COMPARE.exec(s);
  if (!c) throw inputError(`bouwjaar not understood: ${v}`, BOUWJAAR_HINT);
  const op = c[1] ?? "=";
  const year = Number(c[2]);
  return { cql: `bouwjaar ${op} ${year}`, lowest: op === "<" || op === "<=" ? 0 : year };
}

function gebruiksdoelClause(v: string): string {
  const s = v.trim().toLowerCase();
  if (!(GEBRUIKSDOELEN as readonly string[]).includes(s)) throw inputError(`gebruiksdoel not known: ${v}`, `Use one of: ${GEBRUIKSDOELEN.join(", ")}.`);
  return `gebruiksdoel LIKE '%${s}%'`;
}

const FILTER_NAMES: readonly FilterName[] = ["bouwjaar", "gebruiksdoel", "minOppervlakte"];

/** Which collections take a filter, for the error that names them. */
function takers(name: FilterName): string {
  return COLLECTION_IDS.filter((c) => COLLECTIONS[c].filters.includes(name)).join(", ");
}

/** The CQL2 text of the filters given, or undefined; a filter the collection does not take is an input error. */
export function cqlFilter(input: Pick<FeaturesInput, "collectie" | FilterName>): string | undefined {
  const clauses: string[] = [];
  for (const name of FILTER_NAMES) {
    if (input[name] === undefined) continue;
    if (!COLLECTIONS[input.collectie].filters.includes(name)) throw inputError(`${name} does not apply to ${input.collectie}`, `${name} applies to: ${takers(name)}.`);
  }
  if (input.bouwjaar !== undefined) {
    const b = bouwjaarClause(input.bouwjaar);
    clauses.push(b.cql, ...(b.lowest <= UNKNOWN_BOUWJAAR ? [`bouwjaar <> ${UNKNOWN_BOUWJAAR}`] : []));
  }
  if (input.gebruiksdoel !== undefined) clauses.push(gebruiksdoelClause(input.gebruiksdoel));
  if (input.minOppervlakte !== undefined) clauses.push(`oppervlakte >= ${input.minOppervlakte}`);
  return clauses.length ? clauses.join(" AND ") : undefined;
}

/** The status exclusion of a collection as CQL2, or undefined when it has none. */
function statusClause(collectie: CollectionId): string | undefined {
  const list = COLLECTIONS[collectie].excluded;
  return list.length ? `status NOT IN (${list.map((x) => `'${x}'`).join(",")})` : undefined;
}

/** The user's filters and the status exclusion, as one CQL2 text. */
function requestFilter(input: FeaturesInput): string | undefined {
  const parts = [cqlFilter(input), statusClause(input.collectie)].filter((x): x is string => !!x);
  return parts.length ? parts.join(" AND ") : undefined;
}

// ---------------------------------------------------------------------------------------------------- where

type Bbox = [number, number, number, number];

/** What the answer is about: a circle around a centre, or a box. */
type Where = { mode: "bij"; centre: Punt; naam: string; box: Bbox; notes: string[] } | { mode: "bbox"; box: Bbox; notes: string[] };

/** The box around a circle of `radius` m: a little too large, never too small. */
function circleBox(c: Punt, radius: number): Bbox {
  const dLat = radius / M_PER_DEG_LAT;
  const dLon = radius / (M_PER_DEG_LON_EQUATOR * Math.cos((c.lat * Math.PI) / 180));
  return [round(c.lon - dLon, GEOMETRY_DECIMALS), round(c.lat - dLat, GEOMETRY_DECIMALS), round(c.lon + dLon, GEOMETRY_DECIMALS), round(c.lat + dLat, GEOMETRY_DECIMALS)];
}

function checkBox(b: readonly number[]): Bbox {
  const [minLon, minLat, maxLon, maxLat] = b as Bbox;
  if (!(minLon < maxLon && minLat < maxLat)) throw inputError("bbox must be [minLon, minLat, maxLon, maxLat] with min below max", "Example: [4.890, 52.370, 4.895, 52.374] (WGS84, degrees).");
  if (maxLon - minLon > MAX_SIDE_DEG || maxLat - minLat > MAX_SIDE_DEG) throw inputError(`bbox too big: a side may be at most ${MAX_SIDE_DEG}° (about 3.5 km)`, "Shrink the bbox, or use bij with straalM; for counts or whole municipalities use overheid_query with gebied.");
  return [minLon, minLat, maxLon, maxLat];
}

const BIJ_HINT = "Give an address with a number ('Dam 1, Amsterdam') or a point ('52.3731,4.8926' or RD '121000,487000'); landmarks, streets and places are not in the Locatieserver as a point.";

/** A point given as coordinates is used as it is (no request); anything else is geocoded. */
const centreOf = Effect.fn("pdok.featuresCentre")(function* (bij: string, radius: number): PdokFn<Where> {
  const s = bij.trim();
  const p = parsePoint(s);
  if (p && inNetherlands(p)) {
    const centre = p.kind === "rd" ? puntFromRd(p.x, p.y) : puntFromWgs84(p.lat, p.lon);
    const notes = p.kind === "wgs84" && p.swapped ? ["read as lon,lat and swapped to lat,lon"] : [];
    return { mode: "bij", centre, naam: s, box: circleBox(centre, radius), notes };
  }
  const loc = yield* locate(LOC_CALLER, s);
  // a place, street or landmark would silently become a centre point somewhere else: only an exact address is a centre
  if (loc.type !== "adres" || loc.benadering) return yield* inputError(`bij "${s}" is not an address the Locatieserver knows (${loc.benadering ? `closest match: ${loc.naam}` : `read as ${loc.type} ${loc.naam}`})`, BIJ_HINT);
  const centre = puntFromWgs84(loc.lat, loc.lon);
  return { mode: "bij", centre, naam: loc.naam, box: circleBox(centre, radius), notes: [] };
});

function whereOf(input: FeaturesInput): Pdok<Where> {
  if ((input.bij === undefined) === (input.bbox === undefined)) return Effect.fail(inputError("give exactly one of bij and bbox", "bij = an address or point with straalM; bbox = [minLon, minLat, maxLon, maxLat]."));
  if (input.bbox) {
    const bbox = input.bbox;
    return fromPure((): Where => ({ mode: "bbox", box: checkBox(bbox), notes: [] }));
  }
  return centreOf(input.bij as string, input.straalM);
}

// ---------------------------------------------------------------------------------------------------- shaping

/** The point that stands for a feature, in both systems (the API's coordinates are in `crs`). */
function puntOfFeature(g: Geometry | null | undefined, crs: CrsChoice): Punt | null {
  const rp = g ? representativePoint(g) : null;
  if (!rp) return null;
  return crs === "rd" ? puntFromRd(rp[0], rp[1]) : puntFromWgs84(rp[1], rp[0]);
}

function toRow(spec: CollectionSpec, f: Feature, o: { geometry: boolean; crs: CrsChoice }): FeatureRow {
  const fields = spec.shape(f.properties) as Fields & { identificatie: string };
  const g = o.geometry && f.geometry ? thinGeometry(f.geometry, o.crs === "rd" ? RD_DECIMALS : GEOMETRY_DECIMALS) : undefined;
  return { ...fields, punt: puntOfFeature(f.geometry, o.crs), ...(g ? { geometrie: g } : {}) };
}

/** A WGS84 position as RD metres. */
function toRd(p: Position): [number, number] {
  const r = wgs84ToRd(p[1] ?? 0, p[0] ?? 0);
  return [r.x, r.y];
}

/** Metres from the centre to the feature: 0 inside it, else to its nearest edge (not to its representative point). */
function distanceM(f: Feature, centre: Punt, crs: CrsChoice): number | null {
  if (!f.geometry) return null;
  const d = distanceToGeometry(f.geometry, centre.x, centre.y, crs === "rd" ? undefined : toRd);
  return Number.isFinite(d) ? round(d, 1) : null;
}

/** The rows within `radius` of the centre, each with its distance, nearest first (ties keep server order). */
function withinRadius(features: readonly Feature[], rows: readonly FeatureRow[], o: { centre: Punt; radius: number; crs: CrsChoice }): FeatureRow[] {
  const hits: FeatureRow[] = [];
  for (const [i, f] of features.entries()) {
    const afstandM = distanceM(f, o.centre, o.crs);
    if (afstandM !== null && afstandM <= o.radius) hits.push({ ...(rows[i] as FeatureRow), afstandM });
  }
  return hits.sort((a, b) => (a.afstandM ?? 0) - (b.afstandM ?? 0));
}

/** What is cached for one request: the shaped rows and what the reader needs to know about them. */
interface Shaped {
  /** The rows for the answer; for a BAG circle all within the radius, cut to `limit` after the cache. */
  items: FeatureRow[];
  /** Why the list may be incomplete (the note for the reader), or null when it is complete. */
  onvolledig: string | null;
  notes: string[];
  bron: string[];
}

const NOT_COMPLETE_BOX = "items are in server order: not sorted and not complete; shrink the bbox, add a filter or raise limit";
const NOT_COMPLETE_CIRCLE = `more than ${PAGE} objects lie in the area around the point: the nearest of the first ${PAGE} are shown, not all; shrink straalM`;
const NOT_COMPLETE_PERCELEN = "more percelen lie within the radius than limit: the nearest are shown; raise limit or shrink straalM";

function ogcUrl(spec: CollectionSpec, box: Bbox, limit: number, cql: string | undefined, crs: CrsChoice): string {
  return `${spec.url}${qs({ f: "json", limit, bbox: box.join(","), crs: crs === "rd" ? RD_CRS : undefined, "filter-lang": cql ? "cql2-text" : undefined, filter: cql })}`;
}

const fetchOgc = Effect.fn("pdok.featuresFetch")(function* (spec: CollectionSpec, url: string, where: Where, input: FeaturesInput): PdokFn<Shaped> {
  const page = yield* Effect.flatMap(Upstream, (up) => up.json<Page>({ source: SOURCE, url, breakerKey: spec.breaker }));
  const features = page.features ?? [];
  const rows = features.map((f) => toRow(spec, f, { geometry: input.geometrie, crs: input.crs }));
  const more = (page.links ?? []).some((l) => l.rel === "next");
  const notes = spec.notes(features);
  if (where.mode === "bbox") return { items: rows.slice(0, input.limit), onvolledig: more ? NOT_COMPLETE_BOX : null, notes, bron: [url] };
  const hits = withinRadius(features, rows, { centre: where.centre, radius: input.straalM, crs: input.crs });
  return { items: hits, onvolledig: more ? NOT_COMPLETE_CIRCLE : null, notes, bron: [url] };
});

/** `bij` mode for perceel: the Locatieserver sorts by distance; one row more than `limit` tells whether it was cut (its count is only the rows returned). */
const fetchPercelen = Effect.fn("pdok.featuresPercelen")(function* (where: Extract<Where, { mode: "bij" }>, input: FeaturesInput): PdokFn<Shaped> {
  const fl = `${PERCEEL_FL},afstand${input.geometrie ? `,${input.crs === "rd" ? "geometrie_rd" : "geometrie_ll"}` : ""}`;
  const page = yield* reversePage<PerceelDoc>(LOC_CALLER, { lat: where.centre.lat, lon: where.centre.lon }, ["perceel"], { distance: input.straalM, rows: input.limit + 1, fl });
  const shown = page.docs.slice(0, input.limit);
  const items = shown.map((d): FeatureRow => {
    const { geometrie, ...rest } = toPerceel(d, input.geometrie, input.crs === "rd");
    const afstandM = typeof d.afstand === "number" ? Math.round(d.afstand * 10) / 10 : undefined;
    return { ...rest, punt: rest.punt, ...(afstandM === undefined ? {} : { afstandM }), ...(geometrie ? { geometrie } : {}) };
  });
  return { items, onvolledig: page.docs.length > shown.length ? NOT_COMPLETE_PERCELEN : null, notes: [], bron: [page.url] };
});

function fetchShaped(spec: CollectionSpec, where: Where, input: FeaturesInput, cql: string | undefined): Pdok<Shaped> {
  if (where.mode === "bij" && input.collectie === "perceel") return fetchPercelen(where, input);
  const url = ogcUrl(spec, where.box, where.mode === "bij" ? PAGE : input.limit, cql, input.crs);
  return fetchOgc(spec, url, where, input);
}

/**
 * Cache key: what the stored rows depend on. Geometry only when asked; the centre as it is used (6 decimals). Not
 * `limit` for a BAG circle: its request is the same whatever the limit. A bbox and the percelen send it upstream.
 */
function cacheKey(input: FeaturesInput, where: Where, cql: string | undefined): string {
  const at = where.mode === "bij" ? [where.centre.lat, where.centre.lon, input.straalM] : where.box;
  const limit = where.mode === "bij" && input.collectie !== "perceel" ? null : input.limit;
  return `features:${JSON.stringify([input.collectie, at, cql ?? null, limit, input.crs, input.geometrie])}`;
}

export interface FeaturesResult {
  items: FeatureRow[];
  aantal: number;
  meer?: number;
  onvolledig?: boolean;
  bij?: string;
  notities?: string[];
  licentie: string;
  crs: string;
  bron: string[];
}

function crsText(input: FeaturesInput): string {
  const punt = input.crs === "rd" ? CRS_PUNT_RD : CRS_PUNT;
  if (!input.geometrie) return punt;
  return `${punt}; ${input.crs === "rd" ? CRS_GEOMETRY_RD : CRS_GEOMETRY}`;
}

/** The reader's notes: what the where-part and the data add, and why the list may be incomplete. */
function notesOf(spec: CollectionSpec, where: Where, s: Shaped): string[] {
  const radius = where.mode === "bij" ? ["afstandM: metres from the point to the object (0 = the point lies inside it)"] : [];
  const excluded = spec.excluded.length ? ["not listed: demolished, withdrawn and never-built objects"] : [];
  return [...where.notes, ...s.notes, ...excluded, ...radius, ...(s.onvolledig ? [s.onvolledig] : [])];
}

export const pdokFeatures = Effect.fn("pdok.features")(function* (input: FeaturesInput): PdokFn<FeaturesResult> {
  const spec = COLLECTIONS[input.collectie];
  const cql = yield* fromPure((): string | undefined => requestFilter(input));
  const where = yield* whereOf(input);
  const cache = yield* Cache;
  const shaped = yield* cache.cached({ source: SOURCE, key: cacheKey(input, where, cql), ttlSeconds: DAY_S }, fetchShaped(spec, where, input, cql));
  const notities = notesOf(spec, where, shaped);
  const items = shaped.items.slice(0, input.limit);
  const meer = shaped.items.length - items.length;
  return {
    items,
    aantal: items.length,
    ...(meer > 0 ? { meer } : {}),
    ...(shaped.onvolledig ? { onvolledig: true } : {}),
    ...(where.mode === "bij" ? { bij: where.naam } : {}),
    ...(notities.length ? { notities } : {}),
    licentie: spec.licence,
    crs: crsText(input),
    bron: shaped.bron,
  };
});
