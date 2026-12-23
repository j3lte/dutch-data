/** Geometry helpers (src/lib/geo.ts): point in polygon, distance, simplification, WKT, bbox. */
import { describe, expect, test } from "bun:test";
import { bboxOf, boxAround, distanceToGeometry, inPoly, insidePoint, km, metres, nearest, parseWkt, parseWktParts, representativePoint, simplifyGeometry, simplifyRing, toWkt, wktPoint } from "../../src/lib/geo.ts";

/** Square 0..10 with a hole 4..6, plus a separate island 20..21. */
const WKT = "MULTIPOLYGON(((0 0,10 0,10 10,0 10,0 0),(4 4,6 4,6 6,4 6,4 4)),((20 20,21 20,21 21,20 21,20 20)))";

describe("geo", () => {
  test("inPoly on a square, a MultiPolygon and nothing", () => {
    const sq = { type: "Polygon", coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]] };
    expect(inPoly(0.5, 0.5, sq)).toBe(true);
    expect(inPoly(1.5, 0.5, sq)).toBe(false);
    expect(inPoly(5.5, 5.5, { type: "MultiPolygon", coordinates: [sq.coordinates, [[[5, 5], [6, 5], [6, 6], [5, 6], [5, 5]]]] })).toBe(true);
    expect(inPoly(0.5, 0.5, null)).toBe(false);
    expect(inPoly(0.5, 0.5, { type: "Point", coordinates: [0.5, 0.5] })).toBe(false);
  });

  test("km: Dam → Utrecht Centraal ≈ 35 km", () => {
    const d = km({ lat: 52.3731, lon: 4.8926 }, { lat: 52.0894, lon: 5.1101 });
    expect(d).toBeGreaterThan(33);
    expect(d).toBeLessThan(37);
  });

  test("simplifyRing rounds, drops near-duplicate vertices, keeps the closing vertex", () => {
    const ring = [
      [5.12341, 52.1],
      [5.12349, 52.10001],
      [5.125, 52.1],
      [5.125, 52.102],
      [5.12341, 52.1],
    ];
    expect(simplifyRing(ring, 3)).toEqual([
      [5.123, 52.1],
      [5.125, 52.1],
      [5.125, 52.102],
      [5.123, 52.1],
    ]);
  });

  test("simplifyGeometry drops collapsed rings and polygons", () => {
    const tiny = [
      [5, 52],
      [5.00001, 52],
      [5.00001, 52.00001],
      [5, 52],
    ];
    const big = [
      [5, 52],
      [5.1, 52],
      [5.1, 52.1],
      [5, 52.1],
      [5, 52],
    ];
    expect(simplifyGeometry({ type: "Polygon", coordinates: [tiny] }, 3)).toBeNull();
    const mp = simplifyGeometry({ type: "MultiPolygon", coordinates: [[tiny], [big]] }, 2);
    expect(mp).toEqual({ type: "MultiPolygon", coordinates: [[big]] });
    expect(simplifyGeometry({ type: "Point", coordinates: [5, 52] }, 3)).toBeNull();
  });

  test("parseWkt: point, lines, polygon with a hole, multipolygon, garbage", () => {
    expect(parseWkt("POINT(5.12 52.08)")).toEqual({ type: "Point", coordinates: [5.12, 52.08] });
    expect(parseWkt("LINESTRING(1 2,3 4)")).toEqual({ type: "LineString", coordinates: [[1, 2], [3, 4]] });
    expect(parseWkt("MULTILINESTRING((1 2,3 4),(5 6,7 8))")).toEqual({ type: "MultiLineString", coordinates: [[[1, 2], [3, 4]], [[5, 6], [7, 8]]] });
    expect(parseWkt("POLYGON((0 0,1 0,1 1,0 0))")).toEqual({ type: "Polygon", coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] });
    const mp = parseWkt(WKT);
    expect(mp?.type).toBe("MultiPolygon");
    expect((mp?.coordinates as number[][][][]).length).toBe(2);
    expect((mp?.coordinates as number[][][][])[0]?.[1]?.[0]).toEqual([4, 4]);
    expect(parseWkt("GEOMETRYCOLLECTION(POINT(1 2))")).toBeNull();
    expect(parseWkt("nonsense")).toBeNull();
    expect(parseWkt("POINT(a b)")).toBeNull();
  });

  test("inPoly respects holes and every part of a MultiPolygon", () => {
    const g = parseWkt(WKT);
    expect(inPoly(2, 2, g)).toBe(true);
    expect(inPoly(5, 5, g)).toBe(false);
    expect(inPoly(20.5, 20.5, g)).toBe(true);
    expect(inPoly(15, 15, g)).toBe(false);
  });

  test("bboxOf covers every part", () => {
    expect(bboxOf(parseWkt(WKT) as never)).toEqual([0, 0, 21, 21]);
    expect(bboxOf({ type: "Point", coordinates: [5, 52] })).toEqual([5, 52, 5, 52]);
    expect(bboxOf({ type: "Polygon", coordinates: [] })).toBeNull();
  });

  test("representativePoint per geometry type", () => {
    expect(representativePoint({ type: "Point", coordinates: [5, 52] })).toEqual([5, 52]);
    expect(representativePoint({ type: "MultiPoint", coordinates: [[5, 52], [6, 53]] })).toEqual([5, 52]);
    expect(representativePoint({ type: "LineString", coordinates: [[0, 0], [1, 1], [2, 2]] })).toEqual([1, 1]);
    expect(representativePoint({ type: "MultiLineString", coordinates: [[[0, 0], [4, 4], [8, 8]]] })).toEqual([4, 4]);
    expect(representativePoint({ type: "Polygon", coordinates: [[[0, 0], [2, 0], [2, 2], [0, 2], [0, 0]]] })).toEqual([1, 1]);
    // U-shape: the bbox centre falls outside; the widest inside stretch of the line through the centre is used
    const u = { type: "Polygon", coordinates: [[[0, 0], [3, 0], [3, 3], [2, 3], [2, 1], [1, 1], [1, 3], [0, 3], [0, 0]]] };
    expect(representativePoint(u)).toEqual([0.5, 1.5]);
    // ring: the bbox centre is in the hole, so the point must land on the ring itself
    const ring = {
      type: "Polygon",
      coordinates: [
        [[0, 0], [4, 0], [4, 4], [0, 4], [0, 0]],
        [[1, 1], [3, 1], [3, 3], [1, 3], [1, 1]],
      ],
    };
    const p = representativePoint(ring)!;
    expect(p).toEqual([0.5, 2]);
    expect(inPoly(p[0], p[1], ring)).toBe(true);
    expect(representativePoint({ type: "GeometryCollection", coordinates: [] })).toBeNull();
    expect(representativePoint({ type: "Point", coordinates: ["x"] })).toBeNull();
  });

  describe("nearest", () => {
    const dam = { lat: 52.3731, lon: 4.8926 };
    const row = (id: string, lat: number | null, lon: number | null) => ({ id, lat, lon });
    const keep = (r: { id: string }, afstandKm: number) => ({ ...r, afstandKm });
    const at = (r: { lat: number | null; lon: number | null }) => r;

    test("keeps rows inside the radius, nearest first, distance rounded to 0.1 km", () => {
      const rows = [row("utrecht", 52.0894, 5.1101), row("amstelveen", 52.3, 4.86), row("dam", 52.3731, 4.8926)];
      const out = nearest(rows, dam, 40, at, keep);
      expect(out.map((r) => r.id)).toEqual(["dam", "amstelveen", "utrecht"]);
      expect(out[0]?.afstandKm).toBe(0);
      expect(out[2]?.afstandKm).toBe(34.9);
      expect(nearest(rows, dam, 20, at, keep).map((r) => r.id)).toEqual(["dam", "amstelveen"]);
    });

    test("rows without a point are skipped, not placed at 0", () => {
      const rows = [row("a", null, 4.9), row("b", 52.37, null), row("c", 52.38, 4.9)];
      expect(nearest(rows, dam, 5, at, keep).map((r) => r.id)).toEqual(["c"]);
      expect(nearest(rows, dam, 5, () => undefined, keep)).toEqual([]);
    });

    test("equal distances keep input order", () => {
      const rows = [row("first", 52.3831, 4.8926), row("second", 52.3831, 4.8926), row("third", 52.3831, 4.8926)];
      expect(nearest(rows, dam, 5, at, keep).map((r) => r.id)).toEqual(["first", "second", "third"]);
    });

    test("the radius is inclusive, tested on the 2-decimal distance", () => {
      const rows = [row("on", 52.3731, 4.9)];
      const d = km(dam, { lat: 52.3731, lon: 4.9 });
      expect(nearest(rows, dam, d, at, keep)).toHaveLength(1);
      expect(nearest(rows, dam, d - 0.01, at, keep)).toHaveLength(0);
    });
  });
});

describe("distanceToGeometry", () => {
  const poly = parseWkt(WKT) as NonNullable<ReturnType<typeof parseWkt>>;
  test("inside a polygon is 0, whatever the size (the representative point may lie far away)", () => {
    expect(distanceToGeometry(poly, 1, 1)).toBe(0);
    expect(distanceToGeometry(poly, 9.9, 0.1)).toBe(0);
  });
  test("outside: the distance to the nearest edge, not to a vertex or the middle", () => {
    expect(distanceToGeometry(poly, 5, 12)).toBe(2);
    expect(distanceToGeometry(poly, 13, 5)).toBe(3);
    expect(distanceToGeometry(poly, 13, 14)).toBeCloseTo(5, 10);
  });
  test("in a hole: the distance to the hole's edge", () => {
    expect(distanceToGeometry(poly, 5, 5)).toBe(1);
  });
  test("a MultiPolygon: the nearest part counts", () => {
    expect(distanceToGeometry(poly, 22, 20.5)).toBe(1);
  });
  test("points and lines", () => {
    expect(distanceToGeometry({ type: "Point", coordinates: [3, 4] }, 0, 0)).toBe(5);
    expect(distanceToGeometry({ type: "LineString", coordinates: [[0, 0], [10, 0]] }, 5, 3)).toBe(3);
    expect(distanceToGeometry({ type: "MultiLineString", coordinates: [[[0, 0], [1, 0]], [[0, 5], [10, 5]]] }, 5, 3)).toBe(2);
  });
  test("a projection maps the positions first", () => {
    const double = (p: number[]): [number, number] => [(p[0] ?? 0) * 2, (p[1] ?? 0) * 2];
    expect(distanceToGeometry({ type: "Point", coordinates: [3, 4] }, 0, 0, double)).toBe(10);
    expect(distanceToGeometry({ type: "Polygon", coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]] }, 1, 1, double)).toBe(0);
  });
  test("an empty geometry is infinitely far", () => {
    expect(distanceToGeometry({ type: "Polygon", coordinates: [] }, 0, 0)).toBe(Infinity);
  });
});

describe("wktPoint", () => {
  test("two numbers, or undefined", () => {
    expect(wktPoint("POINT(4.8926 52.3731)")).toEqual([4.8926, 52.3731]);
    expect(wktPoint("POINT(-1 2)")).toEqual([-1, 2]);
    expect(wktPoint("LINESTRING(1 2,3 4)")).toBeUndefined();
    expect(wktPoint(undefined)).toBeUndefined();
  });
});

describe("boxAround", () => {
  test.each([
    [50.75, 100],
    [52.37, 2000],
    [53.55, 25_000],
  ])("is never too small at %p° for %p m, and hardly larger", (lat, radius) => {
    const c = { lat, lon: 5 };
    const [w, s, e, n] = boxAround(c, radius);
    for (const edge of [{ lat: s, lon: c.lon }, { lat: n, lon: c.lon }, { lat, lon: w }, { lat, lon: e }]) {
      expect(metres(c, edge)).toBeGreaterThanOrEqual(radius);
      expect(metres(c, edge)).toBeLessThan(radius * 1.01);
    }
  });
});

test("metres is km without the rounding", () => {
  const a = { lat: 52.372729, lon: 4.894385 };
  const b = { lat: 52.372855, lon: 4.894385 };
  expect(metres(a, b)).toBeCloseTo(14, 0);
  expect(km(a, b)).toBe(0.01);
});

describe("parseWktParts", () => {
  const square = "POLYGON ((0 0, 2 0, 2 2, 0 2, 0 0))";

  test("one geometry is one part", () => {
    expect(parseWktParts(square).map((g) => g.type)).toEqual(["Polygon"]);
    expect(parseWktParts("POINT (5 52)")).toEqual([{ type: "Point", coordinates: [5, 52] }]);
  });

  test("a GEOMETRYCOLLECTION is split into its parts, commas inside a part included", () => {
    const parts = parseWktParts(`GEOMETRYCOLLECTION (LINESTRING (0 0, 1 1), ${square}, MULTIPOLYGON (((5 5, 6 5, 6 6, 5 5))))`);
    expect(parts.map((g) => g.type)).toEqual(["LineString", "Polygon", "MultiPolygon"]);
  });

  test.each(["", "nonsense", "GEOMETRYCOLLECTION EMPTY", "GEOMETRYCOLLECTION ()", "GEOMETRYCOLLECTION (POINT (1 2), nonsense)", "GEOMETRYCOLLECTION (POINT (1 2)", "POLYGON ((0 0, x 1, 1 1, 0 0))"])("%j is nothing", (wkt) => {
    expect(parseWktParts(wkt)).toEqual([]);
  });
});

describe("insidePoint", () => {
  test("a point inside the largest polygon of all parts, not the first", () => {
    const parts = parseWktParts("GEOMETRYCOLLECTION (MULTIPOLYGON (((20 20, 21 20, 21 21, 20 21, 20 20))), LINESTRING (9 9, 8 8), POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0)))");
    expect(insidePoint(parts)).toEqual([5, 5]);
  });

  test("outside the holes", () => {
    const parts = parseWktParts("POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0), (4 4, 6 4, 6 6, 4 6, 4 4))");
    const p = insidePoint(parts) as [number, number];
    expect(inPoly(p[0], p[1], parts[0])).toBe(true);
  });

  test("without polygons: the first point or line; nothing: null", () => {
    expect(insidePoint(parseWktParts("POINT (5 52)"))).toEqual([5, 52]);
    expect(insidePoint(parseWktParts("LINESTRING (0 0, 1 1, 2 2)"))).toEqual([1, 1]);
    expect(insidePoint([])).toBeNull();
  });
});

describe("toWkt", () => {
  test("one polygon, rounded, holes kept", () => {
    const parts = parseWktParts("POLYGON ((0.000001 0, 10.123456 0, 10 10, 0 10, 0 0), (4 4, 6 4, 6 6, 4 4))");
    expect(toWkt(parts, 5)).toBe("POLYGON ((0 0, 10.12346 0, 10 10, 0 10, 0 0), (4 4, 6 4, 6 6, 4 4))");
  });

  test("the polygons of every part are one MULTIPOLYGON, lines are left out", () => {
    const parts = [...parseWktParts("GEOMETRYCOLLECTION (LINESTRING (0 0, 1 1), POLYGON ((0 0, 1 0, 1 1, 0 0)))"), ...parseWktParts("POLYGON ((2 2, 3 2, 3 3, 2 2))")];
    expect(toWkt(parts, 5)).toBe("MULTIPOLYGON (((0 0, 1 0, 1 1, 0 0)), ((2 2, 3 2, 3 3, 2 2)))");
  });

  test("a POINT when there is only a point; null when nothing is left", () => {
    expect(toWkt(parseWktParts("POINT (6.8635054 53.325557274)"), 5)).toBe("POINT (6.86351 53.32556)");
    expect(toWkt(parseWktParts("LINESTRING (0 0, 1 1)"), 5)).toBeNull();
    expect(toWkt([], 5)).toBeNull();
  });
});
