/**
 * Geometry on GeoJSON-shaped values in WGS84 ([lon, lat]): point in polygon, great-circle distance, ring
 * simplification, WKT parsing and writing, bounding boxes and a representative point. Pure; knows no upstream.
 */
import { round } from "./numbers.ts";

/** Great-circle distance in metres, unrounded. */
export function metres(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const R = 6_371_000;
  const r = Math.PI / 180;
  const h = Math.sin(((b.lat - a.lat) * r) / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(((b.lon - a.lon) * r) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** Great-circle distance in km, 2 decimals. */
export function km(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  return round(metres(a, b) / 1000, 2);
}

/** Metres per degree, rounded down so a circle's box is a little too large rather than too small. */
const M_PER_DEG_LAT = 110_500;
const M_PER_DEG_LON_EQUATOR = 111_000;

/** `[minLon, minLat, maxLon, maxLat]` around a circle of `radiusM` metres: a little too large, never too small. */
export function boxAround(c: { lat: number; lon: number }, radiusM: number): [number, number, number, number] {
  const dLat = radiusM / M_PER_DEG_LAT;
  const dLon = radiusM / (M_PER_DEG_LON_EQUATOR * Math.cos((c.lat * Math.PI) / 180));
  return [c.lon - dLon, c.lat - dLat, c.lon + dLon, c.lat + dLat];
}

/** A place that may be unknown: a row without coordinates has no distance. */
export interface MaybePoint {
  lat: number | null;
  lon: number | null;
}

/**
 * The rows within `radiusKm` of `point` (inclusive, on the 2-decimal `km`), nearest first, each built by
 * `attach(row, afstandKm)` with the distance rounded to 0.1 km. `at` gives a row's position; rows without one
 * are skipped. Equal distances keep input order (stable sort on the rounded distance).
 */
export function nearest<T, R>(
  rows: readonly T[],
  point: { lat: number; lon: number },
  radiusKm: number,
  at: (row: T) => MaybePoint | undefined,
  attach: (row: T, afstandKm: number) => R,
): R[] {
  const hits: { afstandKm: number; out: R }[] = [];
  for (const row of rows) {
    const p = at(row);
    if (!p || p.lat === null || p.lon === null) continue;
    const d = km(point, { lat: p.lat, lon: p.lon });
    if (d <= radiusKm) {
      const afstandKm = round(d, 1);
      hits.push({ afstandKm, out: attach(row, afstandKm) });
    }
  }
  return hits.sort((a, b) => a.afstandKm - b.afstandKm).map((h) => h.out);
}

export type Position = number[];
export interface Geometry {
  type: string;
  coordinates: unknown;
}

/** Ray casting on one ring, [lon, lat]. */
function inRing(lon: number, lat: number, ring: readonly Position[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi = 0, yi = 0] = ring[i] as Position;
    const [xj = 0, yj = 0] = ring[j] as Position;
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** The polygons of a (Multi)Polygon as rings lists; other types have none. */
export function polygonsOf(geom: Geometry): Position[][][] {
  if (geom.type === "Polygon") return [geom.coordinates as Position[][]];
  if (geom.type === "MultiPolygon") return geom.coordinates as Position[][][];
  return [];
}

/** Point in a GeoJSON (Multi)Polygon, [lon, lat]: inside an outer ring and outside its holes (enclaves, lakes). */
export function inPoly(lon: number, lat: number, geom: Geometry | null | undefined): boolean {
  if (!geom) return false;
  for (const rings of polygonsOf(geom)) {
    const [outer, ...holes] = rings;
    if (outer && inRing(lon, lat, outer) && !holes.some((h) => inRing(lon, lat, h))) return true;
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

const WKT_HEAD = /^\s*(POINT|LINESTRING|MULTILINESTRING|POLYGON|MULTIPOLYGON)\s*(\(.*\))\s*$/i;
const WKT_TYPES: Record<string, string> = {
  POINT: "Point",
  LINESTRING: "LineString",
  MULTILINESTRING: "MultiLineString",
  POLYGON: "Polygon",
  MULTIPOLYGON: "MultiPolygon",
};
/** Nesting depth of the coordinates per type: a position (0), a list of positions (1), …. */
const WKT_DEPTH: Record<string, number> = { Point: 0, LineString: 1, MultiLineString: 2, Polygon: 2, MultiPolygon: 3 };

/** "x y" → [x, y], or null when a part is not a number. */
function position(s: string): Position | null {
  const parts = s.trim().split(/\s+/);
  if (parts.length < 2) return null;
  const p = parts.slice(0, 2).map(Number);
  return p.every(Number.isFinite) ? p : null;
}

/**
 * Parenthesised WKT body → nested arrays in one linear scan: "(" opens a list, "," ends a position, ")" closes.
 * Returns the outermost list.
 */
function parseNested(body: string): unknown[] | null {
  const stack: unknown[][] = [];
  let root: unknown[] | null = null;
  let token = "";
  function flush(): boolean {
    if (!token.trim()) return true;
    const p = position(token);
    token = "";
    if (!p) return false;
    stack[stack.length - 1]?.push(p);
    return true;
  }
  for (const ch of body) {
    if (ch === "(") {
      const list: unknown[] = [];
      stack[stack.length - 1]?.push(list);
      stack.push(list);
    } else if (ch === ")" || ch === ",") {
      if (!flush()) return null;
      if (ch === ")") root = stack.pop() ?? null;
    } else token += ch;
  }
  return stack.length === 0 ? root : null;
}

/** Strip list levels until the depth the type needs (POINT(x y) parses as [[x, y]]). */
function atDepth(v: unknown, depth: number): unknown {
  let cur = v;
  let d = depthOf(cur);
  while (d > depth && Array.isArray(cur) && cur.length === 1) {
    cur = cur[0];
    d--;
  }
  return d === depth ? cur : null;
}

/** List nesting above a position: a position is depth 0. */
function depthOf(v: unknown): number {
  let d = -1;
  let cur = v;
  while (Array.isArray(cur)) {
    if (typeof cur[0] === "number") return d + 1;
    cur = cur[0];
    d++;
  }
  return d;
}

/** WKT (POINT, LINESTRING, MULTILINESTRING, POLYGON, MULTIPOLYGON; x y = lon lat) → GeoJSON-shaped geometry. */
export function parseWkt(wkt: string): Geometry | null {
  const m = WKT_HEAD.exec(wkt);
  if (!m) return null;
  const type = WKT_TYPES[(m[1] as string).toUpperCase()] as string;
  const nested = parseNested(m[2] as string);
  if (!nested) return null;
  const coordinates = atDepth(nested, WKT_DEPTH[type] as number);
  return coordinates === null ? null : { type, coordinates };
}

const WKT_COLLECTION = /^\s*GEOMETRYCOLLECTION\s*\((.*)\)\s*$/is;

/** The members of a collection body: split on the commas outside every parenthesis, in one linear scan. */
function members(body: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (ch === "," && depth === 0) {
      out.push(body.slice(from, i));
      from = i + 1;
    }
  }
  out.push(body.slice(from));
  return out;
}

/** WKT → its geometries, a GEOMETRYCOLLECTION split into its parts. Unknown, empty or broken: none. */
export function parseWktParts(wkt: string): Geometry[] {
  const collection = WKT_COLLECTION.exec(wkt);
  const parts = (collection ? members(collection[1] as string) : [wkt]).map(parseWkt);
  return parts.every((g): g is Geometry => g !== null) ? parts : [];
}

/** Twice the area of a ring (shoelace), in square coordinate units; good enough to compare neighbouring polygons. */
export function ringArea(ring: readonly Position[]): number {
  let sum = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi = 0, yi = 0] = ring[i] as Position;
    const [xj = 0, yj = 0] = ring[j] as Position;
    sum += xj * yi - xi * yj;
  }
  return Math.abs(sum);
}

/** The polygon with the largest outer ring over all parts. */
function largestPolygon(parts: readonly Geometry[]): Position[][] | null {
  let best: Position[][] | null = null;
  let size = -1;
  for (const part of parts)
    for (const rings of polygonsOf(part)) {
      const area = ringArea(rings[0] ?? []);
      if (area > size) {
        size = area;
        best = rings;
      }
    }
  return best;
}

/**
 * One point for a shape of several parts: inside its largest polygon; without polygons the representative point of the
 * first part.
 */
export function insidePoint(parts: readonly Geometry[]): [number, number] | null {
  const polygon = largestPolygon(parts);
  if (polygon) return representativePoint({ type: "Polygon", coordinates: polygon });
  const [first] = parts;
  return first ? representativePoint(first) : null;
}

/** The text of nested coordinates: positions as "x y", every list level in parentheses. */
function wktBody(v: unknown): string {
  const list = v as unknown[];
  return typeof list[0] === "number" ? list.join(" ") : `(${list.map(wktBody).join(", ")})`;
}

function rounded(p: Position, decimals: number): string {
  return `${round(p[0] ?? 0, decimals)} ${round(p[1] ?? 0, decimals)}`;
}

/**
 * The parts as one WKT text, rounded to `decimals`: a POLYGON or MULTIPOLYGON of every polygon (lines are left out), a
 * POINT when there is only a point, else null.
 */
export function toWkt(parts: readonly Geometry[], decimals: number): string | null {
  const polygons: Position[][][] = [];
  for (const part of parts) {
    const simple = simplifyGeometry(part, decimals);
    if (simple) polygons.push(...polygonsOf(simple));
  }
  if (polygons.length === 1) return `POLYGON ${wktBody(polygons[0])}`;
  if (polygons.length > 1) return `MULTIPOLYGON ${wktBody(polygons)}`;
  const point = parts.find((g) => g.type === "Point");
  return point ? `POINT (${rounded(point.coordinates as Position, decimals)})` : null;
}

/** Every position of a geometry, whatever its nesting. */
function positionsOf(v: unknown, out: Position[]): Position[] {
  if (!Array.isArray(v)) return out;
  if (typeof v[0] === "number") {
    if (v.length >= 2 && v.every((n) => typeof n === "number" && Number.isFinite(n))) out.push(v as Position);
    return out;
  }
  for (const c of v) positionsOf(c, out);
  return out;
}

/** [minLon, minLat, maxLon, maxLat], or null for a geometry without positions. */
export function bboxOf(g: Geometry): [number, number, number, number] | null {
  const ps = positionsOf(g.coordinates, []);
  if (!ps.length) return null;
  let [minX, minY, maxX, maxY] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x = 0, y = 0] of ps) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return [minX, minY, maxX, maxY];
}

/** First line of a (Multi)LineString. */
function firstLine(g: Geometry): Position[] {
  if (g.type === "LineString") return g.coordinates as Position[];
  return ((g.coordinates as Position[][])[0] ?? []) as Position[];
}

/**
 * One point that stands for a feature when testing it against an area: a Point itself, the middle vertex of a
 * line, the bbox centre of a polygon's first outer ring when that lies inside it, else that ring's first vertex.
 */
export function representativePoint(g: Geometry): [number, number] | null {
  if (g.type === "Point" || g.type === "MultiPoint") return positionsOf(g.coordinates, [])[0]?.slice(0, 2) as [number, number] | undefined ?? null;
  if (g.type === "LineString" || g.type === "MultiLineString") {
    const line = positionsOf(firstLine(g), []);
    return (line[Math.floor(line.length / 2)]?.slice(0, 2) as [number, number] | undefined) ?? null;
  }
  const rings = polygonsOf(g)[0];
  if (!rings?.[0]) return null;
  const all = rings.map((r) => positionsOf(r, []));
  const outer = all[0] as Position[];
  const box = bboxOf({ type: "LineString", coordinates: outer });
  if (!box) return null;
  const cx = (box[0] + box[2]) / 2;
  const cy = (box[1] + box[3]) / 2;
  if (inPoly(cx, cy, { type: "Polygon", coordinates: rings })) return [cx, cy];
  return scanPoint(all, cy) ?? ((outer[0]?.slice(0, 2) as [number, number] | undefined) ?? null);
}

/**
 * A point inside a polygon (outer ring + holes) on the horizontal line `y`: the middle of the widest stretch between
 * crossings. Same half-open edge rule as inRing, so crossings pair up as inside stretches. Null when the line misses.
 */
function scanPoint(rings: readonly Position[][], y: number): [number, number] | null {
  const xs: number[] = [];
  for (const ring of rings)
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi = 0, yi = 0] = ring[i] as Position;
      const [xj = 0, yj = 0] = ring[j] as Position;
      if (yi > y !== yj > y) xs.push(xi + ((y - yi) * (xj - xi)) / (yj - yi));
    }
  xs.sort((a, b) => a - b);
  let best: [number, number] | null = null;
  let width = 0;
  for (let k = 0; k + 1 < xs.length; k += 2) {
    const w = (xs[k + 1] as number) - (xs[k] as number);
    if (w > width) {
      width = w;
      best = [((xs[k] as number) + (xs[k + 1] as number)) / 2, y];
    }
  }
  return best;
}

const WKT_POINT = /^POINT\(([-\d.]+) ([-\d.]+)\)$/;

/** "POINT(x y)" → its two numbers (lon, lat for WGS84), or undefined for anything else. */
export function wktPoint(s: string | undefined): [number, number] | undefined {
  const m = s ? WKT_POINT.exec(s) : null;
  return m ? [Number(m[1]), Number(m[2])] : undefined;
}

/** Maps a position of a geometry to planar metres (identity when the geometry already is). */
export type Projection = (p: Position) => [number, number];

/** Distance from (x, y) to the segment a-b. */
function distanceToSegment(x: number, y: number, a: readonly number[], b: readonly number[]): number {
  const [ax = 0, ay = 0] = a;
  const [bx = 0, by = 0] = b;
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / len2));
  return Math.hypot(x - (ax + t * dx), y - (ay + t * dy));
}

/** Distance from (x, y) to the nearest edge of a line or ring (to its only vertex when it has one). */
function distanceToLine(x: number, y: number, line: readonly Position[]): number {
  let best = Infinity;
  for (let i = 0; i < line.length; i++) best = Math.min(best, distanceToSegment(x, y, line[i] as Position, (line[i + 1] ?? line[i]) as Position));
  return best;
}

/** The lines of a (Multi)LineString. */
function linesOf(g: Geometry): Position[][] {
  if (g.type === "LineString") return [g.coordinates as Position[]];
  return g.type === "MultiLineString" ? (g.coordinates as Position[][]) : [];
}

/**
 * Distance from (x, y) to a geometry, in the units of its coordinates after `project` (planar metres for RD): 0 when the
 * point lies inside a polygon (outside its holes), else the distance to the nearest edge, line or point. O(vertices).
 */
export function distanceToGeometry(g: Geometry, x: number, y: number, project?: Projection): number {
  const map = (ps: readonly Position[]): Position[] => (project ? ps.map(project) : (ps as Position[]));
  let best = Infinity;
  for (const [outer, ...holes] of polygonsOf(g)) {
    const rings = [outer, ...holes].map((r) => map(r ?? []));
    if (rings[0] && inRing(x, y, rings[0]) && !rings.slice(1).some((h) => inRing(x, y, h))) return 0;
    for (const r of rings) best = Math.min(best, distanceToLine(x, y, r));
  }
  for (const line of linesOf(g)) best = Math.min(best, distanceToLine(x, y, map(line)));
  if (g.type === "Point" || g.type === "MultiPoint") for (const p of map(positionsOf(g.coordinates, []))) best = Math.min(best, Math.hypot(x - (p[0] ?? 0), y - (p[1] ?? 0)));
  return best;
}
