import { describe, expect, test } from "bun:test";
import { entrancePoints, shapeKey, shapesOf } from "../../../src/sources/rdw/parking-geo.ts";
import { inPoly, parseWktParts } from "../../../src/lib/geo.ts";
import { ancestors } from "../../../src/sources/rdw/parking-rows.ts";
import type { Obj } from "./support.ts";

const square = (lon: number, lat: number, d: number): string => `POLYGON ((${lon} ${lat}, ${lon + d} ${lat}, ${lon + d} ${lat + d}, ${lon} ${lat + d}, ${lon} ${lat}))`;
const shape = (areaid: string, areageometryastext?: string): Obj => ({ areamanagerid: "34", areaid, ...(areageometryastext ? { areageometryastext } : {}) });

describe("shapesOf", () => {
  test("the current rows of an area are one shape, the point inside its largest polygon; the id matches in any case", () => {
    const s = shapesOf([shape("a_1", square(5, 52, 0.25)), shape("a_1", square(6, 52, 0.5)), shape("a_1", square(6, 52, 0.5))], true);
    expect(s[shapeKey("34", "A_1")]).toEqual({ areaId: "a_1", lat: 52.25, lon: 6.25, vlak: true, wkt: "MULTIPOLYGON (((5 52, 5.25 52, 5.25 52.25, 5 52.25, 5 52)), ((6 52, 6.5 52, 6.5 52.5, 6 52.5, 6 52)))" });
  });

  test("a point shape, and no WKT when shapes were not asked", () => {
    expect(shapesOf([shape("P", "POINT (5 52)")], false)[shapeKey("34", "P")]).toEqual({ areaId: "P", lat: 52, lon: 5, vlak: false, wkt: null });
  });

  test("the point of a zone a few centimetres wide stays inside it", () => {
    const s = shapesOf([shape("S", "POLYGON ((5 52, 5.0000009 52, 5.0000019 52.001, 5.0000011 52.001, 5 52))")], false)[shapeKey("34", "S")];
    expect(inPoly(s?.lon ?? 0, s?.lat ?? 0, parseWktParts("POLYGON ((5 52, 5.0000009 52, 5.0000019 52.001, 5.0000011 52.001, 5 52))")[0])).toBe(true);
  });

  test("no geometry, unreadable geometry or a point outside the Netherlands: no shape", () => {
    expect(shapesOf([shape("A"), shape("B", "nonsense"), shape("C", "POINT (0 0)"), shape("D", "POINT (52 5)")], true)).toEqual({});
  });
});

test.each([
  ["A_B_C", ["A_B", "A"]],
  ["344_P2", ["344"]],
  ["CENTRUM", []],
  ["_X", []],
])("ancestors of %s", (id, want) => {
  expect(ancestors(id)).toEqual(want);
});

describe("entrancePoints", () => {
  const entrance = (entranceexitid: string, vehicleentrance = "1", extra: Obj = {}): Obj => ({ areamanagerid: "34", areaid: "g", entranceexitid, vehicleentrance, ...extra });
  const at = (locationreference: string, latitude: string, extra: Obj = {}): Obj => ({ locationreference, latitude, longitude: "5", ...extra });
  const pick = (entrances: Obj[], points: Obj[]) => entrancePoints(entrances, points, "20261224").get(shapeKey("34", "G"));

  test("a vehicle entrance before a pedestrian one, then the lowest number", () => {
    expect(pick([entrance("2", "0"), entrance("10"), entrance("9")], [at("2", "52.2"), at("10", "52.1"), at("9", "52.9")])).toEqual({ lat: 52.9, lon: 5 });
  });

  test("only current entrances and current points count; the newest point of an entrance", () => {
    const entrances = [entrance("1", "1", { enddateentranceorexit: "20261224000000" }), entrance("2", "1", { startdateentranceorexit: "20270101000000" }), entrance("3", "1", { startdateentranceorexit: "20261224000000" })];
    const points = [at("1", "52.1"), at("2", "52.2"), at("3", "52.3", { startdatelocation: "20200101000000" }), at("3", "52.4", { startdatelocation: "20250101000000" }), at("3", "52.5", { startdatelocation: "20260101000000", enddatelocation: "20260201000000" })];
    expect(pick(entrances, points)).toEqual({ lat: 52.4, lon: 5 });
  });

  test("a point outside the Netherlands is skipped for the next entrance", () => {
    expect(pick([entrance("1"), entrance("2", "0")], [at("1", "0"), at("2", "52")])).toEqual({ lat: 52, lon: 5 });
    expect(pick([entrance("1")], [at("1", "0")])).toBeUndefined();
    // some 45 entrances in Zuid-Limburg have minutes for decimals (50°56.4' as 50.564, not 50.94), which is in Belgium
    expect(pick([entrance("1")], [at("1", "50.56374")])).toBeUndefined();
  });
});
