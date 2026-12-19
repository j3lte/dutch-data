/**
 * Rijkswaterstaat GDR (geo.rijkswaterstaat.nl ArcGIS 11 MapServers: NWB, maximum speeds, DISK assets, VILD), for any
 * source that needs it: the caller passes its source id and breaker key (as with shared/pdok.ts).
 * Always POST: a GET over ~12 kB (a long `IN` list) gets an IIS HTML 404. Errors come as HTTP 200 `{"error": …}`.
 */
import { Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { type SourceUnavailable, UpstreamError } from "../../core/errors.ts";
import { Upstream } from "../../core/http/upstream.ts";

export const GDR = "https://geo.rijkswaterstaat.nl/arcgis/rest/services/GDR";

export interface GdrCaller {
  source: string;
  breakerKey: string;
}

export interface GdrQuery {
  service: string;
  layer: number;
  where: string;
  outFields: readonly string[];
  geometry?: boolean;
  orderBy?: string;
  limit?: number;
  offset?: number;
  countOnly?: boolean;
  distinct?: boolean;
  /** ArcGIS outStatistics definitions, with `groupBy` fields */
  stats?: readonly object[];
  groupBy?: readonly string[];
  /** xmin, ymin, xmax, ymax in WGS84 */
  envelope?: readonly [number, number, number, number];
}

export interface GdrFeature {
  attributes: Record<string, unknown>;
  lat: number | null;
  lon: number | null;
}

export interface GdrResult {
  features: GdrFeature[];
  count?: number;
  more: boolean;
}

interface RawAnswer {
  error?: { code?: number; message?: string };
  features?: { attributes?: Record<string, unknown>; geometry?: { x?: number; y?: number } }[];
  count?: number;
  exceededTransferLimit?: boolean;
}

/** A text attribute without its padding; "" and " " (GDR's empty) are null. */
export function trimmed(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t === "" ? null : t;
}

function optional(q: GdrQuery): Record<string, string> {
  const p: Record<string, string> = {};
  if (q.limit !== undefined) p.resultRecordCount = String(q.limit);
  if (q.offset !== undefined) p.resultOffset = String(q.offset);
  if (q.orderBy) p.orderByFields = q.orderBy;
  if (q.countOnly) p.returnCountOnly = "true";
  if (q.distinct) p.returnDistinctValues = "true";
  if (q.stats) p.outStatistics = JSON.stringify(q.stats);
  if (q.groupBy) p.groupByFieldsForStatistics = q.groupBy.join(",");
  if (q.envelope) Object.assign(p, { geometry: q.envelope.join(","), geometryType: "esriGeometryEnvelope", inSR: "4326", spatialRel: "esriSpatialRelIntersects" });
  return p;
}

export function gdrForm(q: GdrQuery): string {
  const p = { f: "json", outSR: "4326", where: q.where, outFields: q.outFields.join(",") || "*", returnGeometry: q.geometry ? "true" : "false", ...optional(q) };
  return new URLSearchParams(p).toString();
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function features(raw: RawAnswer): GdrFeature[] {
  return (raw.features ?? []).map((f) => ({ attributes: f.attributes ?? {}, lat: num(f.geometry?.y), lon: num(f.geometry?.x) }));
}

/**
 * One GDR query, cached under `cache.key`. An ArcGIS `{"error": …}` body with HTTP 200 is a failure inside the fetch:
 * counted for the breaker (as a 502, whatever ArcGIS' own code: a 400 "Unable to complete operation" is the usual
 * failure and must not pass for an answer), never stored, so a stored row (even a stale one) answers instead of the error body.
 */
export const gdrQuery = Effect.fn("shared.gdr.query")(function* (
  c: GdrCaller,
  q: GdrQuery,
  cache: { key?: string; ttlSeconds: number },
): Effect.fn.Return<GdrResult, UpstreamError | SourceUnavailable, Upstream | Cache> {
  const url = `${GDR}/${q.service}/MapServer/${q.layer}/query`;
  const body = gdrForm(q);
  const up = yield* Upstream;
  const spec = {
    source: c.source,
    url,
    method: "POST" as const,
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body,
    timeoutMs: 30_000,
    throttle: { key: c.breakerKey, perSecond: 2 },
    breakerKey: c.breakerKey,
  };
  const fetch = Effect.gen(function* () {
    const raw = yield* up.json<RawAnswer>(spec);
    if (!raw.error) return { features: features(raw), ...(raw.count === undefined ? {} : { count: raw.count }), more: raw.exceededTransferLimit === true } satisfies GdrResult;
    const error = new UpstreamError({ source: c.source, status: 502, message: `GDR ${q.service}/${q.layer}: error ${raw.error.code ?? "?"} ${raw.error.message ?? ""}`.trim(), url, reason: "status" });
    yield* up.count(spec, error);
    return yield* error;
  });
  // The default key is the whole query: two callers asking the same thing share it. `gdr2:` because the stored value is
  // the projected GdrResult; `gdr:` rows (up to 30 days old) hold the raw ArcGIS body and must never be read as one.
  return yield* (yield* Cache).cached({ source: c.source, key: `gdr2:${cache.key ?? `${q.service}/${q.layer}?${body}`}`, ttlSeconds: cache.ttlSeconds }, fetch);
});
