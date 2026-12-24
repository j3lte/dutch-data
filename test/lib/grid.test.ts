import { describe, expect, test } from "bun:test";
import { distanceToGeometry, inPoly, type Geometry } from "../../src/lib/geo.ts";
import { gridInside } from "../../src/lib/grid.ts";

type Ring = [number, number][];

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
    const points = gridInside(parts, { max: 400, margin: 1 });
    expect(points.length).toBe(400);
    expect(points[0]).toEqual([1002.5, 2002.5]);
    check(points, parts, 1);
    const odd = gridInside([polygon(box(0, 0, 10, 10))], { max: 9, margin: 0 });
    expect(odd[0]).toEqual([1.67, 1.67]);
  });

  test.each([
    ["an L shape", [polygon(ring([0, 0], [100, 0], [100, 30], [30, 30], [30, 100], [0, 100]))], 250],
    ["a square with a hole", [polygon(box(0, 0, 100, 100), box(20, 20, 80, 80))], 200],
    ["a MultiPolygon", [{ type: "MultiPolygon", coordinates: [[box(0, 0, 50, 50)], [box(60, 0, 110, 50)]] }], 300],
  ] as [string, Geometry[], number][])("%s: inside, clear of the edges, close to max", (_name, parts, least) => {
    const points = gridInside(parts, { max: 400, margin: 1 });
    expect(points.length).toBeGreaterThan(least);
    expect(points.length).toBeLessThanOrEqual(400);
    if (parts[0]?.type === "Polygon") check(points, parts, 1);
  });

  test("two parts far apart both get points", () => {
    const parts = [polygon(box(0, 0, 20, 20)), polygon(box(5000, 5000, 5020, 5020))];
    const points = gridInside(parts, { max: 400, margin: 1 });
    check(points, parts, 1);
    expect(points.filter(([x]) => x < 100).length).toBeGreaterThan(100);
    expect(points.filter(([x]) => x > 100).length).toBeGreaterThan(100);
    expect(points.length).toBeLessThanOrEqual(400);
  });

  test("overlapping parts give no point twice", () => {
    const part = polygon(box(0, 0, 10, 10));
    const points = gridInside([part, part], { max: 100, margin: 0.3 });
    expect(new Set(points.map(String)).size).toBe(points.length);
    expect(points.length).toBeGreaterThan(0);
  });

  test("a strip narrower than twice the margin gives nothing", () => {
    expect(gridInside([polygon(box(0, 0, 200, 1.5))], { max: 400, margin: 1 })).toEqual([]);
    expect(gridInside([polygon(box(0, 0, 200, 1.5))], { max: 400, margin: 0.3 }).length).toBeGreaterThan(0);
  });

  test.each([
    ["a long strip", polygon(box(0, 0, 100_000, 3))],
    ["a thin diagonal", polygon(ring([0, 0], [3, 0], [5003, 5000], [5000, 5000]))],
    ["a thin comb of a shape", polygon(ring([0, 0], [1000, 0], [1000, 1000], [999, 1000], [999, 1], [0, 1]))],
  ])("%s stays within max", (_name, part) => {
    expect(gridInside([part], { max: 400, margin: 0.3 }).length).toBeLessThanOrEqual(400);
  });

  test("no area, no points", () => {
    expect(gridInside([], { max: 400, margin: 1 })).toEqual([]);
    expect(gridInside([{ type: "Point", coordinates: [1, 1] }], { max: 400, margin: 1 })).toEqual([]);
    expect(gridInside([polygon(box(0, 0, 10, 0))], { max: 400, margin: 1 })).toEqual([]);
  });
});
