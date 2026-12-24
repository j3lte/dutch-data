import { describe, expect, test } from "bun:test";
import { distanceToGeometry, inPoly, type Geometry } from "../../src/lib/geo.ts";
import { gridInside, type Sampled } from "../../src/lib/grid.ts";

type Ring = [number, number][];

type Polygon = { type: "Polygon"; coordinates: Ring[] };

function gridOf(part: Polygon, max: number, ...margins: number[]): Sampled {
  return gridInside(part.coordinates, { max, margins: margins.length ? margins : [1] });
}

function ring(...ps: Ring): Ring {
  return [...ps, ps[0] as [number, number]];
}

function box(x0: number, y0: number, x1: number, y1: number): Ring {
  return ring([x0, y0], [x1, y0], [x1, y1], [x0, y1]);
}

function polygon(...rings: Ring[]): Polygon {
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

/** A strip of `n` vertices along its long sides. */
function strip(length: number, width: number, n: number): Polygon {
  const side = (y: number): Ring => Array.from({ length: n / 2 }, (_, i): [number, number] => [(i * length) / (n / 2 - 1), y]);
  return polygon(ring(...side(0), ...side(width).reverse()));
}

describe("gridInside", () => {
  test("a square gets a regular grid of max points, 2 decimals", () => {
    const part = polygon(box(1000, 2000, 1100, 2100));
    const got = gridOf(part, 400);
    expect(got.points.length).toBe(400);
    expect(got.points[0]).toEqual([1002.5, 2002.5]);
    expect(got.short).toBe(false);
    check(got.points, [part], 1);
    expect(gridOf(polygon(box(0, 0, 10, 10)), 9, 0).points[0]).toEqual([1.67, 1.67]);
  });

  test.each([
    ["an L shape", polygon(ring([0, 0], [100, 0], [100, 30], [30, 30], [30, 100], [0, 100])), 250],
    ["a square with a hole", polygon(box(0, 0, 100, 100), box(20, 20, 80, 80)), 200],
  ])("%s: inside, clear of the edges, close to max", (_name, part, least) => {
    const { points } = gridOf(part, 400);
    expect(points.length).toBeGreaterThan(least);
    expect(points.length).toBeLessThanOrEqual(400);
    check(points, [part], 1);
  });

  test("takes the next margin for a shape the first leaves empty", () => {
    const part = polygon(box(0, 0, 200, 1.5));
    expect(gridOf(part, 400, 1).points).toEqual([]);
    const got = gridOf(part, 400, 1, 0.3);
    expect(got.points.length).toBeGreaterThan(0);
    expect(got.short).toBe(false);
    check(got.points, [part], 0.3);
  });

  test("takes the next margin below 5 points", () => {
    // 2 x 2 points fit with 1 m from the edges
    const got = gridOf(polygon(box(0, 0, 3, 3)), 9, 1, 0.3);
    expect(got.points.length).toBe(9);
  });

  test.each([
    ["a long strip", polygon(box(0, 0, 100_000, 3))],
    ["a thin diagonal", polygon(ring([0, 0], [3, 0], [5003, 5000], [5000, 5000]))],
    ["a thin comb of a shape", polygon(ring([0, 0], [1000, 0], [1000, 1000], [999, 1000], [999, 1], [0, 1]))],
  ])("%s stays within max", (_name, part) => {
    expect(gridOf(part, 400, 0.3).points.length).toBeLessThanOrEqual(400);
  });

  // counted, not timed: halving without a limit measures over a million points against every edge
  test.each([
    ["one margin", [1]],
    ["two margins", [1, 0.3]],
    ["no margin that fits", [1, 1, 1]],
  ])("measures at most 20 x max points, %s", (_name, margins) => {
    const got = gridOf(strip(200, 1.9, 200), 400, ...margins);
    expect(got.tested).toBeGreaterThan(0);
    expect(got.tested).toBeLessThanOrEqual(8000);
  });

  // a field with a path of 200 m: a few percent of the area, and 200 m from the nearest point
  test("says when a narrow arm has no point", () => {
    const yard = polygon(ring([0, 0], [100, 0], [100, 100], [1.5, 100], [1.5, 300], [0, 300]));
    expect(gridOf(yard, 400, 1, 0.3).short).toBe(true);
    expect(gridOf(polygon(box(0, 0, 100, 100)), 400, 1, 0.3).short).toBe(false);
  });

  test("no area, no points", () => {
    expect(gridOf(polygon(box(0, 0, 10, 0)), 400)).toMatchObject({ points: [], step: 0, short: false });
    expect(gridInside([], { max: 400, margins: [1] })).toMatchObject({ points: [], step: 0 });
  });

  test("says that an area without room for a point is short", () => {
    expect(gridOf(polygon(box(0, 0, 10, 10)), 0)).toMatchObject({ points: [], short: true });
  });

  test("says how far apart the points are, in metres", () => {
    expect(gridOf(polygon(box(0, 0, 1000, 1000)), 400).step).toBe(50);
    expect(gridOf(polygon(box(0, 0, 10, 10)), 400).step).toBe(0.5);
  });

  // a road: it fills 0.1 % of its box, which must not make the grid coarse
  test("a thin diagonal with many vertices is sampled as finely as its area allows", () => {
    const n = 3000;
    const side = (dx: number): Ring => Array.from({ length: n }, (_, i): [number, number] => [(i * 5000) / n + dx, (i * 5000) / n]);
    const road = polygon(ring(...side(0), ...side(5.66).reverse()));
    const got = gridOf(road, 400, 0.3);
    expect(got.points.length).toBeGreaterThan(200);
    expect(got.points.length).toBeLessThanOrEqual(400);
    for (const [x, y] of got.points) expect(inPoly(x, y, road)).toBe(true);
  });

  test("a strip that the first grid steps over still gets points, no farther apart than it says", () => {
    const got = gridOf(polygon(box(0, 0, 500, 2)), 20, 0.3);
    expect(got.points.length).toBeGreaterThan(0);
    expect(got.points.length).toBeLessThanOrEqual(20);
    const gaps = got.points.slice(1).map(([x, y], i) => Math.hypot(x - (got.points[i]?.[0] ?? 0), y - (got.points[i]?.[1] ?? 0)));
    expect(gaps.length).toBeGreaterThan(0);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(got.step + 0.01);
  });

  // area 110 over a height of 10 km: without a bound on the rows the step would be 0.5 m
  test("a tall spike does not ask for more than 4000 rows", () => {
    const spiked = polygon(ring([0, 0], [10, 0], [10, 10], [5.001, 10], [5.001, 10_000], [5, 10_000], [5, 10], [0, 10]));
    expect(gridOf(spiked, 400, 0).step).toBeGreaterThanOrEqual(2.5);
  });

  // area / step² is 92, but 10 rows of 10 cells have their centre inside: the step must widen
  test("widens the step until the points fit, and says the wider step", () => {
    const got = gridOf(polygon(box(0, 0, 10, 10)), 92, 0);
    expect(got.points.length).toBe(81);
    expect(got.step).toBeGreaterThan(10 / Math.sqrt(92));
  });
});
