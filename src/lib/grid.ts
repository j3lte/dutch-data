/**
 * A regular grid of points inside polygons, for asking a point-only service about an area. Planar coordinates
 * (projected metres): the area and distance sums are meaningless in degrees.
 */
import { bboxOf, distanceToGeometry, polygonsOf, ringArea, type Geometry, type Position } from "./geo.ts";
import { round } from "./numbers.ts";

/** Rows of one grid at most: a tiny area spread over a huge box would otherwise ask for millions. */
const MAX_ROWS = 4000;
/** A strip narrower than the step can lie between all rows: the step is halved this often before giving up. */
const HALVINGS = 6;

interface Polygon {
  rings: Position[][];
  box: [number, number, number, number];
}

interface Area {
  polygons: Polygon[];
  edges: Geometry;
  origin: [number, number];
  margin: number;
}

export interface Grid {
  points: [number, number][];
  /** Spacing of the points in metres; 0 without points. */
  step: number;
}

/** Area of a (Multi)Polygon: the outer rings less their holes; other geometries have none. `ringArea` is twice it. */
export function areaOf(geometry: Geometry): number {
  let sum = 0;
  for (const rings of polygonsOf(geometry)) for (let i = 0; i < rings.length; i++) sum += ((i === 0 ? 1 : -1) * ringArea(rings[i] as Position[])) / 2;
  return sum;
}

/** The cell indices of a grid from `origin` whose centres can lie in `from`..`to`. */
function cells(origin: number, step: number, from: number, to: number): [number, number] {
  return [Math.ceil((from - origin) / step - 0.5), Math.floor((to - origin) / step - 0.5)];
}

/** Where the line at `y` crosses the edges of a polygon, sorted: it is inside between the 1st and 2nd, and so on. */
function crossings(rings: readonly Position[][], y: number): number[] {
  const xs: number[] = [];
  for (const ring of rings)
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi = 0, yi = 0] = ring[i] as Position;
      const [xj = 0, yj = 0] = ring[j] as Position;
      if (yi > y !== yj > y) xs.push(xi + ((y - yi) * (xj - xi)) / (yj - yi));
    }
  return xs.sort((a, b) => a - b);
}

/** The points of row `j` inside the polygon and clear of all edges, added to `out`. */
function addRow(a: Area, { rings }: Polygon, step: number, j: number, seen: Set<string>, out: [number, number][]): void {
  // rounded first: the point that is returned is the point that was tested
  const y = round(a.origin[1] + (j + 0.5) * step, 2);
  const xs = crossings(rings, y);
  for (let k = 0; k + 1 < xs.length; k += 2) {
    const from = xs[k] as number;
    const to = xs[k + 1] as number;
    const [i0, i1] = cells(a.origin[0], step, from, to);
    for (let i = i0; i <= i1; i++) {
      const x = round(a.origin[0] + (i + 0.5) * step, 2);
      const key = `${i} ${j}`;
      if (x <= from || x >= to || seen.has(key) || distanceToGeometry(a.edges, x, y) < a.margin) continue;
      seen.add(key);
      out.push([x, y]);
    }
  }
}

/**
 * The grid points of spacing `step` inside the polygons and clear of their edges. One grid for all, walked polygon by
 * polygon, so parts far apart cost nothing for the space between them. O((rows + points inside) × vertices): a row is
 * cut against the edges once, and only a point inside is measured against them.
 */
function pointsAt(a: Area, step: number): [number, number][] {
  const seen = new Set<string>();
  const out: [number, number][] = [];
  for (const polygon of a.polygons) {
    const [j0, j1] = cells(a.origin[1], step, polygon.box[1], polygon.box[3]);
    for (let j = j0; j <= j1; j++) addRow(a, polygon, step, j, seen, out);
  }
  return out;
}

/** At most `max` points: a coarser grid, or every nth point when a coarser grid would hold none. */
function fitted(a: Area, points: [number, number][], step: number, max: number): Grid {
  while (points.length > max) {
    // the count can exceed area / step² by the cells along the edges: widen until it fits
    const wider = step * Math.max(Math.sqrt(points.length / max), 1.02);
    const at = pointsAt(a, wider);
    if (at.length === 0) break;
    [points, step] = [at, wider];
  }
  const nth = Math.ceil(points.length / max);
  return nth > 1 ? { points: points.filter((_, i) => i % nth === 0), step: step * nth } : { points, step: points.length ? step : 0 };
}

/**
 * About `max` points on a regular grid over the (Multi)Polygons of `parts` (spaced by their area), never more; each
 * inside a part, outside its holes, and at least `margin` from every edge of every part. Other geometries are ignored.
 */
export function gridInside(parts: readonly Geometry[], o: { max: number; margin: number }): Grid {
  const polygons: Polygon[] = [];
  const rings: Position[][] = [];
  let area = 0;
  let [minX, minY, maxY] = [Infinity, Infinity, -Infinity];
  for (const geometry of parts) {
    area += areaOf(geometry);
    for (const p of polygonsOf(geometry)) {
      const box = bboxOf({ type: "Polygon", coordinates: p });
      if (!box) continue;
      polygons.push({ rings: p, box });
      for (const r of p) rings.push(r);
      [minX, minY, maxY] = [Math.min(minX, box[0]), Math.min(minY, box[1]), Math.max(maxY, box[3])];
    }
  }
  if (area <= 0) return { points: [], step: 0 };
  const a: Area = { polygons, edges: { type: "MultiLineString", coordinates: rings }, origin: [minX, minY], margin: o.margin };
  const finest = (maxY - minY) / MAX_ROWS;
  let step = Math.max(Math.sqrt(area / o.max), finest);
  let points = pointsAt(a, step);
  for (let i = 0; i < HALVINGS && points.length === 0; i++) {
    step = Math.max(step / 2, finest);
    points = pointsAt(a, step);
  }
  return fitted(a, points, step, o.max);
}
