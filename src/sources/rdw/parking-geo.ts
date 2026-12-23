/**
 * rdw_parking: where an area is. Zones have a shape (`nsk3-v9n7`, WKT in lon lat); garages, P+R and lots have entrances
 * (`c653-u9z2`) whose positions are a set of their own (`k3dr-ge3w`, keyed on the entrance id alone: ids are unique over
 * the country). The area id differs in case between the usage set and the others, so both are matched on the upper case.
 */
import { Effect } from "effect";
import type { AppConfig } from "../../core/config.ts";
import { Cache } from "../../core/cache/cache.ts";
import type { SourceUnavailable, UpstreamError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { cacheKey } from "../../lib/cache-key.ts";
import { insidePoint, parseWktParts, toWkt, type Geometry } from "../../lib/geo.ts";
import { pushTo } from "../../lib/multimap.ts";
import { round } from "../../lib/numbers.ts";
import { inNetherlands } from "../../lib/rd.ts";
import { sqlString } from "../../lib/sql.ts";
import { SOURCE, soql, type Row } from "./client.ts";
import { inList, textOrNull, toNum } from "./fields.ts";
import { joinWhere } from "./parking-query.ts";
import type { AreaRef } from "./parking-rows.ts";

const DAY_SECONDS = 86_400;
/** The whole registry has about 8 500 shape rows and 3 500 entrances. */
const SHAPE_LIMIT = 10_000;
const ENTRANCE_LIMIT = 5_000;
/** Entrance ids per request: keeps the URL short. */
const GPS_BATCH = 200;
/** 5 decimals is about 1 m. */
const WKT_DECIMALS = 5;
/** About 1 cm: coarser rounding puts the point of a very narrow zone outside it. */
const POINT_DECIMALS = 7;

export interface Point {
  lat: number;
  lon: number;
}

export interface Shape extends Point {
  /** The id as the shape set writes it. */
  areaId: string;
  /** A surface; false: the registry only has a point (or a line). */
  vlak: boolean;
  /** Only when shapes were asked. */
  wkt: string | null;
}

export function shapeKey(manager: string, areaId: string): string {
  return `${manager}|${areaId.toUpperCase()}`;
}

/** The ids a sub-area may hang under: `A_B_C` → `A_B`, `A`. */
export function ancestors(areaId: string): string[] {
  const out: string[] = [];
  for (let at = areaId.lastIndexOf("_"); at > 0; at = areaId.lastIndexOf("_", at - 1)) out.push(areaId.slice(0, at));
  return out;
}

/**
 * Only a point in the Netherlands is a place. A few rows carry latitude 0, and some 45 entrances in Zuid-Limburg have
 * minutes for decimals (50°56.4' as 50.564), which puts them in Belgium.
 */
function isPlace(p: Point): boolean {
  return inNetherlands({ kind: "wgs84", ...p, swapped: false });
}

/** The geometries of one area: the union of its current rows, each distinct text once. */
function shapeOf(areaId: string, texts: ReadonlySet<string>, wantWkt: boolean): Shape | null {
  const parts: Geometry[] = [];
  for (const text of texts) parts.push(...parseWktParts(text));
  const inside = insidePoint(parts);
  if (!inside) return null;
  const point = { lat: round(inside[1], POINT_DECIMALS), lon: round(inside[0], POINT_DECIMALS) };
  if (!isPlace(point)) return null;
  const vlak = parts.some((g) => g.type.endsWith("Polygon"));
  return { areaId, ...point, vlak, wkt: wantWkt ? toWkt(parts, WKT_DECIMALS) : null };
}

/** The rows of the shape set → one shape per (manager, area), keyed by `shapeKey`. */
export function shapesOf(rows: readonly Row[], wantWkt: boolean): Record<string, Shape> {
  const texts = new Map<string, { areaId: string; wkt: Set<string> }>();
  for (const r of rows) {
    const text = textOrNull(r.areageometryastext);
    if (text === null) continue;
    const areaId = String(r.areaid);
    const key = shapeKey(String(r.areamanagerid), areaId);
    const known = texts.get(key);
    if (known) known.wkt.add(text);
    else texts.set(key, { areaId, wkt: new Set([text]) });
  }
  const out: Record<string, Shape> = {};
  for (const [key, area] of texts) {
    const shape = shapeOf(area.areaId, area.wkt, wantWkt);
    if (shape) out[key] = shape;
  }
  return out;
}

/** `(areamanagerid = 'M' AND upper(areaid) in (…))`, or the whole manager when it has many areas; OR-ed. */
function areaWhere(refs: readonly AreaRef[]): string {
  const unique = new Map<string, AreaRef>();
  for (const r of refs) unique.set(shapeKey(r.manager, r.areaId), { manager: r.manager, areaId: r.areaId.toUpperCase() });
  return `(${joinWhere(unique.values(), "upper(areaid)")})`;
}

/**
 * The current shapes of the areas asked (rows of their managers). A manager's rows are up to 1.7 MB, so the reduced
 * value is cached, not the body; WKT is only kept when asked (the source's cache is 50 MB). The day is not in the key:
 * a key of its own per day would leave nothing to fall back on when RDW is down the next day.
 */
export const zoneShapes = Effect.fn("rdw.parking.shapes")(function* (refs: readonly AreaRef[], today: string, wantWkt: boolean): Effect.fn.Return<Record<string, Shape>, UpstreamError | SourceUnavailable, Upstream | AppConfig | Cache> {
  if (refs.length === 0) return {};
  const now = sqlString(`${today}T00:00:00`);
  const areas = areaWhere(refs);
  const where = `startdatearea <= ${now} AND (enddatearea IS NULL OR enddatearea > ${now}) AND ${areas}`;
  const load = soql("geometrie", { select: "areamanagerid,areaid,areageometryastext", where, order: "areamanagerid,areaid,startdatearea", limit: SHAPE_LIMIT });
  const cache = yield* Cache;
  return yield* cache.cached({ source: SOURCE, key: cacheKey(wantWkt ? "parking:shapes:wkt" : "parking:shapes", areas), ttlSeconds: DAY_SECONDS }, Effect.map(load, (rows) => shapesOf(rows, wantWkt)));
});

/** A period in `YYYYMMDD…` text columns that holds on `day`: started, and not ended. */
function holds(start: unknown, end: unknown, day: string): boolean {
  const from = textOrNull(start)?.slice(0, 8);
  const till = textOrNull(end)?.slice(0, 8);
  return (from === undefined || from <= day) && (till === undefined || till > day);
}

function currentEntrances(rows: readonly Row[], day: string): Row[] {
  return rows.filter((r) => holds(r.startdateentranceorexit, r.enddateentranceorexit, day));
}

/** The newest current position per entrance id, in the Netherlands. */
function positions(rows: readonly Row[], day: string): Map<string, Point> {
  const newest = new Map<string, { start: string; point: Point }>();
  for (const r of rows) {
    const lat = toNum(r.latitude);
    const lon = toNum(r.longitude);
    if (lat === null || lon === null || !holds(r.startdatelocation, r.enddatelocation, day) || !isPlace({ lat, lon })) continue;
    const id = String(r.locationreference);
    const start = String(r.startdatelocation ?? "");
    const known = newest.get(id);
    if (!known || start >= known.start) newest.set(id, { start, point: { lat: round(lat, POINT_DECIMALS), lon: round(lon, POINT_DECIMALS) } });
  }
  return new Map([...newest].map(([id, v]) => [id, v.point]));
}

/** A vehicle entrance first, then the lowest entrance id: the same answer every time. */
function byPreference(a: Row, b: Row): number {
  return Number(b.vehicleentrance === "1") - Number(a.vehicleentrance === "1") || Number(a.entranceexitid) - Number(b.entranceexitid);
}

/** One entrance point per (manager, area), keyed by `shapeKey`. */
export function entrancePoints(entrances: readonly Row[], points: readonly Row[], day: string): Map<string, Point> {
  const at = positions(points, day);
  const byArea = new Map<string, Row[]>();
  for (const r of currentEntrances(entrances, day)) pushTo(byArea, shapeKey(String(r.areamanagerid), String(r.areaid)), r);
  const out = new Map<string, Point>();
  for (const [key, rows] of byArea) {
    const best = rows.sort(byPreference).find((r) => at.has(String(r.entranceexitid)));
    if (best) out.set(key, at.get(String(best.entranceexitid)) as Point);
  }
  return out;
}

const gpsBatch = Effect.fn("rdw.parking.gps")(function* (ids: readonly string[]): Effect.fn.Return<Row[], UpstreamError | SourceUnavailable, Upstream | AppConfig> {
  const where = `locationreferencetype = 'I-O' AND ${inList("locationreference", ids)}`;
  return yield* soql("gps", { select: "locationreference,latitude,longitude,startdatelocation,enddatelocation", where, limit: ENTRANCE_LIMIT }, { cache: { key: cacheKey("parking:gps", where), ttlSeconds: DAY_SECONDS } });
});

export const entrances = Effect.fn("rdw.parking.entrances")(function* (refs: readonly AreaRef[], day: string): Effect.fn.Return<Map<string, Point>, UpstreamError | SourceUnavailable, Upstream | AppConfig> {
  if (refs.length === 0) return new Map<string, Point>();
  const where = areaWhere(refs);
  const rows = yield* soql("ingangen", { select: "areamanagerid,areaid,entranceexitid,vehicleentrance,startdateentranceorexit,enddateentranceorexit", where, limit: ENTRANCE_LIMIT }, { cache: { key: cacheKey("parking:entrances", where), ttlSeconds: DAY_SECONDS } });
  const ids = [...new Set(currentEntrances(rows, day).map((r) => String(r.entranceexitid)))];
  const batches = Array.from({ length: Math.ceil(ids.length / GPS_BATCH) }, (_, i) => ids.slice(i * GPS_BATCH, (i + 1) * GPS_BATCH));
  const points = yield* Effect.forEach(batches, gpsBatch, { concurrency: 2 });
  return entrancePoints(rows, points.flat(), day);
});
