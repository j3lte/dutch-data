/**
 * PDOK for politie: the CBS boundary WFS services (gemeente/provincie/landsdeel from gebiedsindelingen, wijk/buurt
 * from wijkenbuurten), and the shared Locatieserver client bound to politie's cache file and breaker.
 */
import { Clock, Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { inputError, UpstreamError } from "../../core/errors.ts";
import { rowsIn } from "../../core/http/count.ts";
import { Upstream } from "../../core/http/upstream.ts";
import { DAY_S, PDOK_BREAKER, SOURCE, url, type Params, type Pol, type PolFn, type PolitieError } from "./client.ts";
import { simplifyGeometry, type Geometry } from "../../lib/geo.ts";
import { locate as sharedLocate, type Loc } from "../shared/pdok.ts";
import { getFeatureParams, type FeatureCollection } from "../../lib/wfs.ts";
import { serviceException } from "../../lib/wms.ts";
import { escapeXml } from "../../lib/xml.ts";

const WFS = "https://service.pdok.nl/cbs";
/** Boundaries are a yearly release. */
const WFS_TTL = 30 * DAY_S;
/** Which yearly release is newest: re-checked weekly (a new year appears once a year, mid-year for wijkenbuurten). */
const RELEASE_TTL = 7 * DAY_S;
/** Years probed below the current one before giving up. */
const RELEASE_LOOKBACK = 3;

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
    up.json<FeatureCollection<WfsFeature> | null>({ source: SOURCE, url: u, timeoutMs: 60_000, breakerKey: PDOK_BREAKER, report: serviceException }).pipe(
      Effect.flatMap((j) => rowsIn(j?.features, u, SOURCE)),
      Effect.map((features) => features.map((f) => ({ props: f.properties, geometry: f.geometry ? simplifyGeometry(f.geometry, decimals) : null }))),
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
        up.request({ source: SOURCE, url: `${WFS}/${service}/${y}/wfs/v1_0?request=GetCapabilities&service=WFS`, timeoutMs: 30_000, allowStatus: [404], breakerKey: PDOK_BREAKER, report: serviceException }),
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

/** The Locatieserver for politie: its own cache file and PDOK breaker. */
const POLITIE_PDOK = { source: SOURCE, breakerKey: PDOK_BREAKER };

/** Address, postcode [+ huisnummer], plaats, gemeente, CBS code (GM/WK/BU) or "lat,lon" → point + CBS codes. */
export function locate(input: string): Pol<Loc> {
  return sharedLocate(POLITIE_PDOK, input);
}
