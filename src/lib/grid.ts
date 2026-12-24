/**
 * A regular grid of points inside polygons, for asking a point-only service about an area. Planar coordinates
 * (projected metres): the area and distance sums are meaningless in degrees.
 */
import { bboxOf, distanceToGeometry, polygonsOf, ringArea, type Geometry, type Position } from "./geo.ts";
import { round } from "./numbers.ts";

/** Rows of one pass at most: a tiny area spread over a tall box would otherwise ask for millions. */
const MAX_ROWS = 4000;
/** A strip narrower than the step can lie between all rows: the step is halved at most this often. */
const HALVINGS = 6;
/** Points measured per `max`, over all passes of one call: a shape that no point fits in must not cost millions. */
const WORK = 20;
/** Fewer points than this and the next margin is tried. */
const MIN_POINTS = 5;
/**
 * A vertex farther than this (or than two steps, if that is more) from every point lies in a piece that got none. A
 * square corner is within a few metres of one, a sharp tip within about ten; an arm or a tail that was stepped over is
 * not. The area the points stand for would not show this: a long path beside a field is a few percent of it.
 */
const FAR_M = 10;

interface Area {
  rings: readonly Position[][];
  edges: Geometry;
  box: [number, number, number, number];
  margin: number;
  /** Points that may still be measured. */
  left: number;
}

export interface Grid {
  points: [number, number][];
  /** Spacing of neighbouring points in metres, at most; 0 without points. */
  step: number;
}

export interface Sampled extends Grid {
  /** Part of the polygon has no point near it. */
  short: boolean;
  /** Points measured against the edges: the work done. */
  tested: number;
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

/** The points of row `j` inside the polygon and clear of all edges, added to `out`, while there is work left. */
function addRow(a: Area, step: number, j: number, out: [number, number][]): void {
  // rounded first: the point that is returned is the point that was tested
  const y = round(a.box[1] + (j + 0.5) * step, 2);
  const xs = crossings(a.rings, y);
  for (let k = 0; k + 1 < xs.length; k += 2) {
    const from = xs[k] as number;
    const to = xs[k + 1] as number;
    const [i0, i1] = cells(a.box[0], step, from, to);
    for (let i = i0; i <= i1 && a.left > 0; i++) {
      const x = round(a.box[0] + (i + 0.5) * step, 2);
      if (x <= from || x >= to) continue;
      a.left--;
      if (distanceToGeometry(a.edges, x, y) >= a.margin) out.push([x, y]);
    }
  }
}

/** One pass: O((rows + points inside) × vertices), as only a point inside is measured against the edges. */
function pointsAt(a: Area, step: number): [number, number][] {
  const out: [number, number][] = [];
  const [j0, j1] = cells(a.box[1], step, a.box[1], a.box[3]);
  for (let j = j0; j <= j1 && a.left > 0; j++) addRow(a, step, j, out);
  return out;
}

/** At most `max` points: a coarser grid, or every nth point when a coarser grid would hold none. */
function fitted(a: Area, points: [number, number][], step: number, max: number): Grid {
  while (points.length > max) {
    // the count can exceed area / step² by the cells along the edges: widen until it fits
    const wider = step * Math.max(Math.sqrt(points.length / max), 1.02);
    const at = pointsAt(a, wider);
    // a pass cut short covers only the first rows
    if (at.length === 0 || a.left <= 0) break;
    [points, step] = [at, wider];
  }
  const nth = Math.ceil(points.length / max);
  return nth > 1 ? { points: points.filter((_, i) => i % nth === 0), step: step * nth } : { points, step: points.length ? step : 0 };
}

function gridAt(a: Area, area: number, max: number): Grid {
  const finest = (a.box[3] - a.box[1]) / MAX_ROWS;
  let step = Math.max(Math.sqrt(area / max), finest);
  let points = pointsAt(a, step);
  for (let i = 0; i < HALVINGS && points.length === 0 && a.left > 0; i++) {
    step = Math.max(step / 2, finest);
    points = pointsAt(a, step);
  }
  return fitted(a, points, step, max);
}

/** How many vertices have no point near. O(vertices × points), the points being at most `max`. */
function unreached(rings: readonly Position[][], { points, step }: Grid): number {
  const far = Math.max(FAR_M, 2 * step);
  let count = 0;
  for (const ring of rings) for (const [x = 0, y = 0] of ring) if (!points.some(([px, py]) => Math.hypot(px - x, py - y) <= far)) count++;
  return count;
}

/**
 * At most `max` points on a regular grid inside one polygon (its outer ring and holes), spaced by its area. The
 * `margins` are tried in order, each the least distance to the edges, until one gives points near every vertex;
 * otherwise the one that misses the fewest, the later one on a tie.
 */
export function gridInside(rings: readonly Position[][], o: { max: number; margins: readonly number[] }): Sampled {
  const coordinates = rings as Position[][];
  const area = areaOf({ type: "Polygon", coordinates });
  const box = bboxOf({ type: "Polygon", coordinates });
  let best: Grid = { points: [], step: 0 };
  let missed = Infinity;
  let tested = 0;
  if (!box || area <= 0 || o.max < 1) return { ...best, short: area > 0, tested };
  const edges: Geometry = { type: "MultiLineString", coordinates };
  const work = Math.floor((WORK * o.max) / o.margins.length);
  for (const margin of o.margins) {
    const a: Area = { rings, edges, box, margin, left: work };
    const grid = gridAt(a, area, o.max);
    tested += work - a.left;
    const count = grid.points.length ? unreached(rings, grid) : Infinity;
    if (count <= missed) [best, missed] = [grid, count];
    if (count === 0 && grid.points.length >= MIN_POINTS) break;
  }
  return { ...best, short: missed > 0, tested };
}
