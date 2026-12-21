import { describe, expect, test } from "bun:test";
import { inNetherlands, parsePoint, rdToWgs84, wgs84ToRd } from "../../src/lib/rd.ts";

// Rough metres between two points; good enough for sub-metre checks.
function metres(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLat = (lat2 - lat1) * 111_200;
  const dLon = (lon2 - lon1) * 111_200 * Math.cos((lat1 * Math.PI) / 180);
  return Math.hypot(dLat, dLon);
}

describe("rdToWgs84 / wgs84ToRd", () => {
  test("Amersfoort reference point", () => {
    const w = rdToWgs84(155000, 463000);
    expect(Math.abs(w.lat - 52.1551744)).toBeLessThan(1e-6);
    expect(Math.abs(w.lon - 5.38720621)).toBeLessThan(1e-6);
    const r = wgs84ToRd(52.1551744, 5.38720621);
    expect(Math.abs(r.x - 155000)).toBeLessThan(0.1);
    expect(Math.abs(r.y - 463000)).toBeLessThan(0.1);
  });

  test("Dam Amsterdam within 1 m", () => {
    const w = rdToWgs84(121394, 487383);
    expect(metres(w.lat, w.lon, 52.37329259, 4.8937175)).toBeLessThan(1);
    const r = wgs84ToRd(52.37329259, 4.8937175);
    expect(Math.hypot(r.x - 121394, r.y - 487383)).toBeLessThan(1);
  });

  test.each([
    ["Groningen", 233000, 582000],
    ["Maastricht", 176000, 317000],
    ["Vlissingen", 30000, 385000],
    ["Amersfoort", 155000, 463000],
  ])("round trip %s within 0.5 m", (_name, x, y) => {
    const w = rdToWgs84(x, y);
    const r = wgs84ToRd(w.lat, w.lon);
    expect(Math.hypot(r.x - x, r.y - y)).toBeLessThan(0.5);
  });
});

describe("parsePoint", () => {
  test.each([
    ["52.3731,4.8926", { kind: "wgs84", lat: 52.3731, lon: 4.8926, swapped: false }],
    ["52.3731, 4.8926", { kind: "wgs84", lat: 52.3731, lon: 4.8926, swapped: false }],
    ["52.3731 4.8926", { kind: "wgs84", lat: 52.3731, lon: 4.8926, swapped: false }],
    ["4.8926,52.3731", { kind: "wgs84", lat: 52.3731, lon: 4.8926, swapped: true }],
    ["121394 487383", { kind: "rd", x: 121394, y: 487383 }],
    ["121394.5,487383.2", { kind: "rd", x: 121394.5, y: 487383.2 }],
    ["  121394 ,  487383 ", { kind: "rd", x: 121394, y: 487383 }],
    ["-1.5,-2.5", { kind: "wgs84", lat: -1.5, lon: -2.5, swapped: false }],
  ])("%p", (input, expected) => {
    expect(parsePoint(input)).toEqual(expected as never);
  });

  test.each([["Dam 1"], ["1,2,3"], [""], ["52.3731"], ["a,b"]])("junk %p", (input) => {
    expect(parsePoint(input)).toBeUndefined();
  });
});

describe("inNetherlands", () => {
  test.each([
    [{ kind: "wgs84", lat: 52.37, lon: 4.89, swapped: false }, true],
    [{ kind: "wgs84", lat: 48.85, lon: 2.35, swapped: false }, false],
    [{ kind: "rd", x: 121394, y: 487383 }, true],
    [{ kind: "rd", x: 121394, y: 100 }, false],
  ])("%p → %p", (p, expected) => {
    expect(inNetherlands(p as never)).toBe(expected);
  });
});
