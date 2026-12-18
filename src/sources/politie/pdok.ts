/**
 * PDOK: Locatieserver (address / postcode / place / CBS code / coordinate → point + gemeente, wijk, buurt codes) and
 * the CBS boundary WFS services (gemeente/provincie/landsdeel from gebiedsindelingen, wijk/buurt from wijkenbuurten).
 */
import { Clock, Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { fromPure, inputError, UpstreamError } from "../../core/errors.ts";
import { Upstream } from "../../core/http/upstream.ts";
import { DAY_S, PDOK_BREAKER, SOURCE, url, type Params, type Pol, type PolFn, type PolitieError } from "./client.ts";
import { round } from "../../lib/numbers.ts";
import { getFeatureParams, type FeatureCollection } from "../../lib/wfs.ts";
import { escapeXml } from "../../lib/xml.ts";

export const LOC = "https://api.pdok.nl/bzk/locatieserver/search/v3_1/free";
const REVERSE = "https://api.pdok.nl/bzk/locatieserver/search/v3_1/reverse";
const WFS = "https://service.pdok.nl/cbs";
/** Addresses and their wijk/buurt codes change rarely. */
const LOC_TTL = 7 * DAY_S;
/** Boundaries are a yearly release. */
const WFS_TTL = 30 * DAY_S;
/** Which yearly release is newest: re-checked weekly (a new year appears once a year, mid-year for wijkenbuurten). */
const RELEASE_TTL = 7 * DAY_S;
/** Years probed below the current one before giving up. */
const RELEASE_LOOKBACK = 3;

const POINT = /POINT\(([-\d.]+) ([-\d.]+)\)/;
const LATLON = /^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/;
const BU_CODE = /^BU\d{4}\w{4}$/;
const WK_CODE = /^WK\d{4}\w{2}$/;
const GM_CODE = /^GM\d{4}$/;
const POSTCODE = /^(\d{4})\s?([A-Za-z]{2})(?:\s+(\d+)\s*\w*)?$/;
const POSTCODE_ONLY = /^\d{4}\s?[A-Z]{2}$/i;
const STREET_NUMBER = /^(.+?)\s+(\d+)\s*([a-z0-9-]*)$/i;
const QUOTES = /"/g;

export interface Loc {
  naam: string;
  type: string;
  lat: number;
  lon: number;
  gemeente?: string;
  wijk?: string;
  buurt?: string;
  /** A fuzzy fallback matched (not the exact street + number). */
  benadering?: boolean;
}

interface LocDoc {
  type?: string;
  weergavenaam: string;
  centroide_ll: string;
  gemeentecode?: string;
  wijkcode?: string;
  buurtcode?: string;
}

function point(s: string): { lat: number; lon: number } {
  const m = s.match(POINT);
  if (!m) throw inputError(`PDOK returned no coordinate (${s})`);
  return { lon: Number(m[1]), lat: Number(m[2]) };
}

function toLoc(d: LocDoc, approx = false): Loc {
  const l: Loc = { naam: d.weergavenaam, type: d.type ?? "adres", ...point(d.centroide_ll) };
  if (d.gemeentecode) l.gemeente = `GM${d.gemeentecode}`;
  if (d.wijkcode) l.wijk = d.wijkcode;
  if (d.buurtcode) l.buurt = d.buurtcode;
  if (approx) l.benadering = true;
  return l;
}

const FL = "type,weergavenaam,centroide_ll,gemeentecode,wijkcode,buurtcode";

const ask = Effect.fn("politie.ask")(function* (p: Params, base = LOC): PolFn<LocDoc | undefined> {
  const u = url(base, { fl: FL, rows: 1, ...p }, false);
  const up = yield* Upstream;
  const j = yield* up.json<{ response?: { docs?: LocDoc[] } }>({ source: SOURCE, url: u, breakerKey: PDOK_BREAKER, cache: { key: `pdok:${u}`, ttlSeconds: LOC_TTL } });
  return j.response?.docs?.[0];
});

function quote(s: string): string {
  return s.replace(QUOTES, "");
}

/** One Locatieserver query; `approx` marks a fuzzy fallback. */
interface Attempt {
  p: Params;
  approx: boolean;
}

/** CBS codes the Locatieserver knows by field (a gemeentecode without its GM prefix). */
const CODE_FIELDS: readonly { re: RegExp; field: string; type: string; from: number }[] = [
  { re: BU_CODE, field: "buurtcode", type: "buurt", from: 0 },
  { re: WK_CODE, field: "wijkcode", type: "wijk", from: 0 },
  { re: GM_CODE, field: "gemeentecode", type: "gemeente", from: 2 },
];

/** "lat,lon": reverse geocode to the nearest address so the wijk/buurt codes come along. */
function nearestAddress(s: string, lat: number, lon: number): Pol<Loc> {
  return Effect.flatMap(ask({ lat, lon, type: "adres" }, REVERSE), (d) =>
    d ? Effect.map(fromLoc(d), (l) => ({ ...l, lat, lon, naam: `${s} (bij ${d.weergavenaam})` })) : Effect.succeed({ naam: s, type: "coördinaat", lat, lon }),
  );
}

/** toLoc as a step (a doc without a coordinate is an input error). */
function fromLoc(d: LocDoc, approx = false): Pol<Loc> {
  return fromPure(() => toLoc(d, approx));
}

/** postcode [huisnummer] → an address in it (postcode docs carry no wijk/buurt codes). */
function postcodeAttempt(m: RegExpMatchArray): Attempt {
  const pc = `${m[1]}${(m[2] as string).toUpperCase()}`;
  return { p: { q: m[3] ? `postcode:${pc} AND huisnummer:${m[3]}` : `postcode:${pc}`, fq: "type:adres" }, approx: false };
}

/**
 * "straat 12[, Plaats]": exact street + number first; free text happily matches the same street elsewhere
 * ("Oudegracht 100 Utrecht" matched Alkmaar until straatnaam, huisnummer and woonplaats were constrained).
 */
function textAttempts(s: string): Attempt[] {
  const comma = s.lastIndexOf(",");
  const q = (comma >= 0 ? s.slice(0, comma) : s).trim();
  const plaats = comma >= 0 ? s.slice(comma + 1).trim() : undefined;
  const inPlaats = plaats && !POSTCODE_ONLY.test(plaats) ? ` AND (woonplaatsnaam:"${quote(plaats)}" OR gemeentenaam:"${quote(plaats)}")` : "";
  const text = `${q} ${plaats ?? ""}`.trim();
  const adr = q.match(STREET_NUMBER);
  if (adr)
    return [
      { p: { q: text, fq: `type:adres AND huisnummer:${adr[2]} AND straatnaam:"${quote(adr[1] as string)}"${inPlaats}` }, approx: false },
      { p: { q: text, fq: `type:adres${inPlaats}` }, approx: true },
    ];
  return [
    { p: { q: text, fq: `type:(gemeente OR woonplaats OR wijk OR buurt)${inPlaats}` }, approx: false },
    { p: { q: text, fq: `type:(weg OR postcode OR adres)${inPlaats}` }, approx: true },
  ];
}

/** The queries to try for an input, best first: a CBS code, a postcode, else an address or place. */
export function attemptsFor(s: string): Attempt[] {
  const code = s.toUpperCase();
  for (const c of CODE_FIELDS) if (c.re.test(code)) return [{ p: { q: `${c.field}:${code.slice(c.from)}`, fq: `type:${c.type}` }, approx: false }];
  const m = s.match(POSTCODE);
  return m ? [postcodeAttempt(m)] : textAttempts(s);
}

/** Address, postcode [+ huisnummer], plaats, gemeente, CBS code (GM/WK/BU) or "lat,lon" → point + CBS codes. Usually 1 call. */
export const locate = Effect.fn("politie.locate")(function* (input: string): PolFn<Loc> {
  const s = input.trim();
  if (!s) return yield* inputError("location is empty", "Give an address ('Dam 1, Amsterdam'), postcode ('3511AB'), plaats, gemeente, wijk/buurt code or 'lat,lon'.");
  const m = s.match(LATLON);
  if (m) return yield* nearestAddress(s, Number(m[1]), Number(m[2]));
  // fallbacks depend on the previous answer: sequential
  for (const a of attemptsFor(s)) {
    const d = yield* ask(a.p);
    if (d) return yield* fromLoc(d, a.approx);
  }
  return yield* inputError(`location not found: ${input}`, "Try 'Straat 12, Plaats', a postcode with huisnummer ('3511AB 99') or a gemeente/wijk/buurt code.");
});

/** Great-circle distance in km, 2 decimals. */
export function km(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const R = 6371;
  const r = Math.PI / 180;
  const h = Math.sin(((b.lat - a.lat) * r) / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(((b.lon - a.lon) * r) / 2) ** 2;
  return round(2 * R * Math.asin(Math.sqrt(h)), 2);
}

export type Position = number[];
export interface Geometry {
  type: string;
  coordinates: unknown;
}

/** Ray casting on GeoJSON (Multi)Polygon outer rings, [lon, lat]. */
export function inPoly(lon: number, lat: number, geom: Geometry | null | undefined): boolean {
  if (!geom) return false;
  const polys = (geom.type === "Polygon" ? [geom.coordinates] : geom.type === "MultiPolygon" ? geom.coordinates : []) as Position[][][];
  for (const rings of polys) {
    const ring = rings[0];
    if (!ring) continue;
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi = 0, yi = 0] = ring[i] as Position;
      const [xj = 0, yj = 0] = ring[j] as Position;
      if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
    }
    if (inside) return true;
  }
  return false;
}

/**
 * Round a ring to `decimals` and drop vertices within one grid step of the previous kept one (O(n), keeps the
 * closing vertex). Generalised boundaries have spaced vertices; buurt boundaries shrink ~3× at 4 decimals.
 */
export function simplifyRing(ring: readonly Position[], decimals: number): Position[] {
  const f = 10 ** decimals;
  const step = 1 / f;
  const out: Position[] = [];
  let px = Number.NaN;
  let py = Number.NaN;
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i] as Position;
    const x = Math.round((p[0] ?? 0) * f) / f;
    const y = Math.round((p[1] ?? 0) * f) / f;
    const last = i === ring.length - 1;
    if (!last && out.length && Math.abs(x - px) <= step && Math.abs(y - py) <= step) continue;
    out.push([x, y]);
    px = x;
    py = y;
  }
  return out;
}

/** Simplified copy of a (Multi)Polygon; rings that collapse below 4 vertices are dropped. */
export function simplifyGeometry(g: Geometry, decimals: number): Geometry | null {
  function poly(rings: Position[][]): Position[][] {
    const out: Position[][] = [];
    for (const r of rings) {
      const s = simplifyRing(r, decimals);
      if (s.length >= 4) out.push(s);
    }
    return out;
  }
  if (g.type === "Polygon") {
    const p = poly(g.coordinates as Position[][]);
    return p.length ? { type: "Polygon", coordinates: p } : null;
  }
  if (g.type === "MultiPolygon") {
    const ps: Position[][][] = [];
    for (const rings of g.coordinates as Position[][][]) {
      const p = poly(rings);
      if (p.length) ps.push(p);
    }
    return ps.length ? { type: "MultiPolygon", coordinates: ps } : null;
  }
  return null;
}

export interface Boundary {
  code: string;
  naam: string;
  geometry: Geometry | null;
}

interface WfsFeature {
  properties: Record<string, string | null>;
  geometry: Geometry | null;
}

/** WFS GetFeature → simplified features. The cache stores the simplified version (2 MB of raw polygons per layer
 * would crowd the 25 MB cache), one entry per precision. */
function wfs(path: string, typeName: string, propertyNames: string, decimals: number, filter?: [string, string]): Pol<WfsShape[]> {
  const p: Params = {
    ...getFeatureParams(typeName),
    outputFormat: "application/json",
    srsName: "EPSG:4326",
    propertyName: propertyNames,
  };
  if (filter)
    p.filter = `<Filter><PropertyIsEqualTo><PropertyName>${escapeXml(filter[0])}</PropertyName><Literal>${escapeXml(filter[1])}</Literal></PropertyIsEqualTo></Filter>`;
  const u = url(`${WFS}/${path}/wfs/v1_0`, p, false);
  const fetch = Effect.flatMap(Upstream, (up) =>
    Effect.map(up.json<FeatureCollection<WfsFeature>>({ source: SOURCE, url: u, timeoutMs: 60_000, breakerKey: PDOK_BREAKER }), (j) =>
      (j.features ?? []).map((f) => ({ props: f.properties, geometry: f.geometry ? simplifyGeometry(f.geometry, decimals) : null })),
    ),
  );
  return Effect.flatMap(Cache, (cache) => cache.cached({ source: SOURCE, key: `wfs:${decimals}:${u}`, ttlSeconds: WFS_TTL }, fetch));
}

interface WfsShape {
  props: Record<string, string | null>;
  geometry: Geometry | null;
}

/**
 * Newest yearly release of a PDOK CBS service (`wijkenbuurten/<year>`, `gebiedsindelingen/<year>`): GetCapabilities
 * of the current year, then earlier years, until one answers (a missing year is HTTP 404). Cached for a week, so
 * the yearly switch needs no code change. Never next year: the politie data uses the current indeling.
 */
export const newestRelease = Effect.fn("politie.newestRelease")(function* (service: "wijkenbuurten" | "gebiedsindelingen"): PolFn<number> {
  const probe = Effect.gen(function* () {
    const now = new Date(yield* Clock.currentTimeMillis).getUTCFullYear();
    // newest first, stopping at the first hit (usually 1–2 tiny requests): sequential on purpose
    for (let y = now; y >= now - RELEASE_LOOKBACK; y--) if (yield* releaseExists(service, y)) return y;
    return yield* new UpstreamError({ source: SOURCE, status: 404, message: `no ${service} release on PDOK for ${now - RELEASE_LOOKBACK}–${now}`, url: `${WFS}/${service}`, reason: "status" });
  });
  const cache = yield* Cache;
  return yield* cache.cached({ source: SOURCE, key: `pdok-release:${service}`, ttlSeconds: RELEASE_TTL }, probe);
});

/** GetCapabilities of one yearly release: 2xx = it exists, 404 = not (yet). The body is not read. */
function releaseExists(service: string, y: number): Effect.Effect<boolean, PolitieError, Upstream> {
  return Effect.scoped(
    Effect.flatMap(Upstream, (up) =>
      Effect.map(
        up.request({ source: SOURCE, url: `${WFS}/${service}/${y}/wfs/v1_0?request=GetCapabilities&service=WFS`, timeoutMs: 30_000, allowStatus: [404], breakerKey: PDOK_BREAKER }),
        (res) => res.status >= 200 && res.status < 300,
      ),
    ),
  );
}

/**
 * Boundaries for a level: gemeente/provincie/landsdeel from the newest gebiedsindelingen (generalised), wijk/buurt
 * from the newest wijkenbuurten (it lags a year: the politie data uses the newer indeling, so a few changed codes get
 * no value).
 */
export const boundaries = Effect.fn("politie.boundaries")(function* (level: string, gm: string | undefined, decimals: number): PolFn<{ feats: Boundary[]; bron: string }> {
  if (level === "BU" || level === "WK") return yield* wijkBuurtBoundaries(level, gm, decimals);
  const layer = ({ GM: "gemeente", PV: "provincie", LD: "landsdeel" } as Record<string, string>)[level];
  if (!layer) return yield* inputError(`no boundaries for level ${level}`, "GeoJSON levels: gemeente, provincie, landsdeel, wijk, buurt.");
  const path = `gebiedsindelingen/${yield* newestRelease("gebiedsindelingen")}`;
  const fs = yield* wfs(path, `gebiedsindelingen:${layer}_gegeneraliseerd`, "statcode,statnaam,geom", decimals);
  return {
    feats: fs.map((f) => ({ code: String(f.props.statcode ?? ""), naam: String(f.props.statnaam ?? ""), geometry: f.geometry })),
    bron: `${WFS}/${path} (${layer}_gegeneraliseerd)`,
  };
});

const wijkBuurtBoundaries = Effect.fn("politie.wijkBuurtBoundaries")(function* (level: "BU" | "WK", gm: string | undefined, decimals: number): PolFn<{ feats: Boundary[]; bron: string }> {
  if (!gm) return yield* inputError("wijk/buurt boundaries need a gemeente", "Pass within: '<gemeente>' (e.g. Amsterdam).");
  const [layer, code, naam] = level === "BU" ? ["buurten", "buurtcode", "buurtnaam"] : ["wijken", "wijkcode", "wijknaam"];
  const path = `wijkenbuurten/${yield* newestRelease("wijkenbuurten")}`;
  const fs = yield* wfs(path, `wijkenbuurten:${layer}`, `${code},${naam},geom`, decimals, ["gemeentecode", gm]);
  return {
    feats: fs.map((f) => ({ code: String(f.props[code] ?? ""), naam: String(f.props[naam] ?? ""), geometry: f.geometry })),
    bron: `${WFS}/${path} (${layer})`,
  };
});
