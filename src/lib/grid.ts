/**
 * A regular grid of points inside polygons, for asking a point-only service about an area. Planar coordinates
 * (projected metres): the area and distance sums are meaningless in degrees.
 */
import { bboxOf, distanceToGeometry, inPoly, polygonsOf, ringArea, type Geometry, type Position } from "./geo.ts";
import { round } from "./numbers.ts";

/**
 * At most this many candidates per asked point. A thin diagonal shape fills little of its bounding box, so a step
 * derived from its area alone could mean millions of candidates.
 */
const CANDIDATES_PER_POINT = 50;

interface Part {
  geometry: Geometry;
  box: [number, number, number, number];
}

/** Area of polygons given as rings: the outer ring less its holes. `ringArea` is twice the area. */
function areaOf(polygons: readonly Position[][][]): number {
  let sum = 0;
  for (const rings of polygons) for (let i = 0; i < rings.length; i++) sum += ((i === 0 ? 1 : -1) * ringArea(rings[i] as Position[])) / 2;
  return sum;
}

/** The cell indices of a grid from `origin` whose centres can lie in `from`..`to`. */
function cells(origin: number, step: number, from: number, to: number): [number, number] {
  return [Math.ceil((from - origin) / step - 0.5), Math.floor((to - origin) / step - 0.5)];
}

/**
 * The grid points of spacing `step` inside a part and clear of `edges`. One grid for all parts, walked box by box, so
 * parts far apart cost nothing for the space between them. O(candidates × vertices), at most some 20,000 × a few
 * hundred for 400 points.
 */
function pointsAt(parts: readonly Part[], edges: Geometry, origin: [number, number], step: number, margin: number): [number, number][] {
  const seen = new Set<string>();
  const out: [number, number][] = [];
  for (const { geometry, box } of parts) {
    const [i0, i1] = cells(origin[0], step, box[0], box[2]);
    const [j0, j1] = cells(origin[1], step, box[1], box[3]);
    for (let j = j0; j <= j1; j++)
      for (let i = i0; i <= i1; i++) {
        const key = `${i} ${j}`;
        // rounded first: the point that is returned is the point that was tested
        const x = round(origin[0] + (i + 0.5) * step, 2);
        const y = round(origin[1] + (j + 0.5) * step, 2);
        if (seen.has(key) || !inPoly(x, y, geometry) || distanceToGeometry(edges, x, y) < margin) continue;
        seen.add(key);
        out.push([x, y]);
      }
  }
  return out;
}

/**
 * About `max` points on a regular grid over the (Multi)Polygons of `parts` (spaced by their area), never more; each
 * inside a part, outside its holes, and at least `margin` from every edge of every part. Other geometries are ignored.
 */
export function gridInside(parts: readonly Geometry[], o: { max: number; margin: number }): [number, number][] {
  const boxed: Part[] = [];
  const rings: Position[][] = [];
  let area = 0;
  let boxArea = 0;
  let [minX, minY] = [Infinity, Infinity];
  for (const geometry of parts) {
    const polygons = polygonsOf(geometry);
    const box = polygons.length ? bboxOf(geometry) : null;
    if (!box) continue;
    boxed.push({ geometry, box });
    for (const polygon of polygons) for (const r of polygon) rings.push(r);
    area += areaOf(polygons);
    boxArea += (box[2] - box[0]) * (box[3] - box[1]);
    minX = Math.min(minX, box[0]);
    minY = Math.min(minY, box[1]);
  }
  if (area <= 0) return [];
  const edges: Geometry = { type: "MultiLineString", coordinates: rings };
  let step = Math.sqrt(Math.max(area / o.max, boxArea / (o.max * CANDIDATES_PER_POINT)));
  for (;;) {
    const points = pointsAt(boxed, edges, [minX, minY], step, o.margin);
    if (points.length <= o.max) return points;
    // the count can exceed area / step² by the cells along the edges: widen until it fits
    step *= Math.max(Math.sqrt(points.length / o.max), 1.02);
  }
}
