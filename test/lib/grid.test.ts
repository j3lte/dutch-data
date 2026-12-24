import { describe, expect, test } from "bun:test";
import { distanceToGeometry, inPoly, type Geometry } from "../../src/lib/geo.ts";
import { gridInside } from "../../src/lib/grid.ts";

type Ring = [number, number][];

function pointsIn(parts: Geometry[], o: { max: number; margin: number }): [number, number][] {
  return gridInside(parts, o).points;
}

function ring(...ps: Ring): Ring {
  return [...ps, ps[0] as [number, number]];
}

function box(x0: number, y0: number, x1: number, y1: number): Ring {
  return ring([x0, y0], [x1, y0], [x1, y1], [x0, y1]);
}

function polygon(...rings: Ring[]): Geometry {
  return { type: "Polygon", coordinates: rings };
}

/** Every point lies in a part and at least `margin` from every edge. */
function check(points: [number, number][], parts: Geometry[], margin: number): void {
  const edges = parts.flatMap((p) => (p.coordinates as Ring[]).map((r): Geometry => ({ type: "LineString", coordinates: r })));
  for (const [x, y] of points) {
    expect(parts.some((p) => inPoly(x, y, p))).toBe(true);
    for (const e of edges) expect(distanceToGeometry(e, x, y)).toBeGreaterThanOrEqual(margin);
  }
}

describe("gridInside", () => {
  test("a square gets a regular grid of max points, 2 decimals", () => {
    const parts = [polygon(box(1000, 2000, 1100, 2100))];
    const points = pointsIn(parts, { max: 400, margin: 1 });
    expect(points.length).toBe(400);
    expect(points[0]).toEqual([1002.5, 2002.5]);
    check(points, parts, 1);
    const odd = pointsIn([polygon(box(0, 0, 10, 10))], { max: 9, margin: 0 });
    expect(odd[0]).toEqual([1.67, 1.67]);
  });

  test.each([
    ["an L shape", [polygon(ring([0, 0], [100, 0], [100, 30], [30, 30], [30, 100], [0, 100]))], 250],
    ["a square with a hole", [polygon(box(0, 0, 100, 100), box(20, 20, 80, 80))], 200],
    ["a MultiPolygon", [{ type: "MultiPolygon", coordinates: [[box(0, 0, 50, 50)], [box(60, 0, 110, 50)]] }], 300],
  ] as [string, Geometry[], number][])("%s: inside, clear of the edges, close to max", (_name, parts, least) => {
    const points = pointsIn(parts, { max: 400, margin: 1 });
    expect(points.length).toBeGreaterThan(least);
    expect(points.length).toBeLessThanOrEqual(400);
    if (parts[0]?.type === "Polygon") check(points, parts, 1);
  });

  test("two parts far apart both get points", () => {
    const parts = [polygon(box(0, 0, 20, 20)), polygon(box(5000, 5000, 5020, 5020))];
    const points = pointsIn(parts, { max: 400, margin: 1 });
    check(points, parts, 1);
    expect(points.filter(([x]) => x < 100).length).toBeGreaterThan(100);
    expect(points.filter(([x]) => x > 100).length).toBeGreaterThan(100);
    expect(points.length).toBeLessThanOrEqual(400);
  });

  test("overlapping parts give no point twice", () => {
    const part = polygon(box(0, 0, 10, 10));
    const points = pointsIn([part, part], { max: 100, margin: 0.3 });
    expect(new Set(points.map(String)).size).toBe(points.length);
    expect(points.length).toBeGreaterThan(0);
  });

  test("a strip narrower than twice the margin gives nothing", () => {
    expect(pointsIn([polygon(box(0, 0, 200, 1.5))], { max: 400, margin: 1 })).toEqual([]);
    expect(pointsIn([polygon(box(0, 0, 200, 1.5))], { max: 400, margin: 0.3 }).length).toBeGreaterThan(0);
  });

  test.each([
    ["a long strip", polygon(box(0, 0, 100_000, 3))],
    ["a thin diagonal", polygon(ring([0, 0], [3, 0], [5003, 5000], [5000, 5000]))],
    ["a thin comb of a shape", polygon(ring([0, 0], [1000, 0], [1000, 1000], [999, 1000], [999, 1], [0, 1]))],
  ])("%s stays within max", (_name, part) => {
    expect(pointsIn([part], { max: 400, margin: 0.3 }).length).toBeLessThanOrEqual(400);
  });

  test("no area, no points", () => {
    expect(pointsIn([], { max: 400, margin: 1 })).toEqual([]);
    expect(pointsIn([{ type: "Point", coordinates: [1, 1] }], { max: 400, margin: 1 })).toEqual([]);
    expect(pointsIn([polygon(box(0, 0, 10, 0))], { max: 400, margin: 1 })).toEqual([]);
  });

  test("says how far apart the points are, in metres", () => {
    expect(gridInside([polygon(box(0, 0, 1000, 1000))], { max: 400, margin: 1 }).step).toBe(50);
    expect(gridInside([polygon(box(0, 0, 10, 10))], { max: 400, margin: 1 }).step).toBe(0.5);
    expect(gridInside([], { max: 400, margin: 1 }).step).toBe(0);
  });

  // a road: it fills 0.1 % of its box, which must not make the grid coarse
  test("a thin diagonal with many vertices is sampled as finely as its area allows", () => {
    const n = 3000;
    const side = (dx: number): Ring => Array.from({ length: n }, (_, i): [number, number] => [(i * 5000) / n + dx, (i * 5000) / n]);
    const road = polygon(ring(...side(0), ...side(5.66).reverse()));
    const got = gridInside([road], { max: 400, margin: 0.3 });
    expect(got.points.length).toBeGreaterThan(200);
    expect(got.points.length).toBeLessThanOrEqual(400);
    for (const [x, y] of got.points) expect(inPoly(x, y, road)).toBe(true);
  });

  test("a strip that the first grid steps over still gets points", () => {
    const got = gridInside([polygon(box(0, 0, 500, 2))], { max: 20, margin: 0.3 });
    expect(got.points.length).toBeGreaterThan(0);
    expect(got.points.length).toBeLessThanOrEqual(20);
  });

  // area / step² is 92, but 10 rows of 10 cells have their centre inside: the step must widen
  test("widens the step until the points fit, and says the wider step", () => {
    const got = gridInside([polygon(box(0, 0, 10, 10))], { max: 92, margin: 0 });
    expect(got.points.length).toBe(81);
    expect(got.step).toBeGreaterThan(10 / Math.sqrt(92));
  });
});
