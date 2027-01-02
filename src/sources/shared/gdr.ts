/**
 * Rijkswaterstaat GDR (geo.rijkswaterstaat.nl ArcGIS 11 MapServers: NWB, maximum speeds, DISK assets, VILD), for any
 * source that needs it: the caller passes its source id and breaker key (as with shared/pdok.ts).
 * Always POST: a GET over ~12 kB (a long `IN` list) gets an IIS HTML 404. Errors come as HTTP 200 `{"error": …}`.
 */
import { Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { type SourceUnavailable, UpstreamError } from "../../core/errors.ts";
import { countIn, rowsIn } from "../../core/http/count.ts";
import { Upstream } from "../../core/http/upstream.ts";
import { num } from "../../lib/numbers.ts";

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

function projected(features: NonNullable<RawAnswer["features"]>): GdrFeature[] {
  return features.map((f) => ({ attributes: f.attributes ?? {}, lat: num(f.geometry?.y), lon: num(f.geometry?.x) }));
}

/** What a caller reads in the answer to `form`, stored as `kind`. */
interface Wanted<T> {
  kind: string;
  form: string;
  read: (raw: RawAnswer, url: string) => Effect.Effect<T, UpstreamError>;
}

/** How an answer is kept: under `key` (default: the whole query), for `ttlSeconds`. */
interface Kept {
  key?: string;
  ttlSeconds: number;
}

type Failure = UpstreamError | SourceUnavailable;

/**
 * POST `form` to the query page of a layer and cache what `read` makes of the answer, under `kind` and the key. An
 * ArcGIS `{"error": …}` body with HTTP 200 is a failure inside the fetch: counted for the breaker (as a 502, whatever
 * ArcGIS' own code: a 400 "Unable to complete operation" is the usual failure and must not pass for an answer), never
 * stored, so a stored row (even a stale one) answers instead of the error body.
 */
const ask = Effect.fn("shared.gdr.ask")(function* <T>(
  c: GdrCaller,
  q: Pick<GdrQuery, "service" | "layer">,
  { kind, form, read }: Wanted<T>,
  cache: Kept,
): Effect.fn.Return<T, Failure, Upstream | Cache> {
  const url = `${GDR}/${q.service}/MapServer/${q.layer}/query`;
  const up = yield* Upstream;
  const spec = {
    source: c.source,
    url,
    method: "POST" as const,
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: form,
    timeoutMs: 30_000,
    throttle: { key: c.breakerKey, perSecond: 2 },
    breakerKey: c.breakerKey,
  };
  const fetch = Effect.gen(function* () {
    const raw = yield* up.json<RawAnswer>(spec);
    if (!raw.error) return yield* read(raw, url);
    const error = new UpstreamError({ source: c.source, status: 502, message: `GDR ${q.service}/${q.layer}: error ${raw.error.code ?? "?"} ${raw.error.message ?? ""}`.trim(), url, reason: "status" });
    yield* up.count(spec, error);
    return yield* error;
  });
  // The default key is the whole query: two callers asking the same thing share it.
  return yield* (yield* Cache).cached({ source: c.source, key: `${kind}:${cache.key ?? `${q.service}/${q.layer}?${form}`}`, ttlSeconds: cache.ttlSeconds }, fetch);
});

/** The features of one GDR query. */
export const gdrQuery = Effect.fn("shared.gdr.query")(function* (c: GdrCaller, q: GdrQuery, cache: Kept): Effect.fn.Return<GdrResult, Failure, Upstream | Cache> {
  // `gdr2:` because the stored value is the projected GdrResult; `gdr:` rows (up to 30 days old) hold the raw ArcGIS
  // body and must never be read as one
  const read = (raw: RawAnswer, url: string) => Effect.map(rowsIn(raw.features, url, c.source), (rows) => ({ features: projected(rows), more: raw.exceededTransferLimit === true }));
  return yield* ask(c, q, { kind: "gdr2", form: gdrForm(q), read }, cache);
});

/** How many features a GDR query has. */
export const gdrCount = Effect.fn("shared.gdr.count")(function* (c: GdrCaller, q: GdrQuery, cache: Kept): Effect.fn.Return<number, Failure, Upstream | Cache> {
  return yield* ask(c, q, { kind: "gdrcount", form: `${gdrForm(q)}&returnCountOnly=true`, read: (raw, url) => countIn(raw.count, url, c.source) }, cache);
});
