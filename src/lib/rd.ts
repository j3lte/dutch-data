import { round } from "./numbers.ts";

// RD New (EPSG:28992) <-> WGS84 (EPSG:4326) via the polynomial approximation of Schreutelkamp & Strang van Hees,
// "Benaderingsformules voor de transformatie tussen RD- en WGS84-kaartcoördinaten". Accurate to well under 1 m
// inside the Netherlands, which is all a point lookup needs; a full NTv2/RDNAPTRANS grid is not worth the weight.

const X0 = 155000;
const Y0 = 463000;
const LAT0 = 52.1551744;
const LON0 = 5.38720621;

// [p, q, coefficient]: term = coefficient * a^p * b^q.
type Term = readonly [number, number, number];

// dx, dy in units of 100 km; result in arc seconds.
const LAT_TERMS: readonly Term[] = [
  [0, 1, 3235.65389],
  [2, 0, -32.58297],
  [0, 2, -0.2475],
  [2, 1, -0.84978],
  [0, 3, -0.0655],
  [2, 2, -0.01709],
  [1, 0, -0.00738],
  [4, 0, 0.0053],
  [2, 4, -0.00039],
  [4, 1, 0.00033],
  [4, 3, -0.00012],
];
const LON_TERMS: readonly Term[] = [
  [1, 0, 5260.52916],
  [1, 1, 105.94684],
  [1, 2, 2.45656],
  [3, 0, -0.81885],
  [1, 3, 0.05594],
  [3, 1, -0.05607],
  [0, 1, 0.01199],
  [3, 2, -0.00256],
  [1, 4, 0.00128],
  [0, 2, 0.00022],
  [2, 0, -0.00022],
  [5, 0, 0.00026],
];

// dphi, dlambda are 0.36 * the offset in degrees; result in metres.
const X_TERMS: readonly Term[] = [
  [0, 1, 190094.945],
  [1, 1, -11832.228],
  [2, 1, -114.221],
  [0, 3, -32.391],
  [1, 0, -0.705],
  [3, 1, -2.34],
  [1, 3, -0.608],
  [0, 2, -0.008],
  [2, 3, 0.148],
];
const Y_TERMS: readonly Term[] = [
  [1, 0, 309056.544],
  [0, 2, 3638.893],
  [2, 0, 73.077],
  [1, 2, -157.984],
  [3, 0, 59.788],
  [0, 1, 0.433],
  [2, 2, -6.439],
  [1, 1, -0.032],
  [0, 4, 0.092],
  [1, 4, -0.054],
];

function polynomial(terms: readonly Term[], a: number, b: number): number {
  let sum = 0;
  for (const [p, q, c] of terms) sum += c * a ** p * b ** q;
  return sum;
}

// 7 decimals of a degree is ~1 cm; 2 decimals of a metre is 1 cm. Both are far below the formula's own error
// (centimetres to decimetres), so more digits would only suggest precision that is not there.

export function rdToWgs84(x: number, y: number): { lat: number; lon: number } {
  const dx = (x - X0) * 1e-5;
  const dy = (y - Y0) * 1e-5;
  return {
    lat: round(LAT0 + polynomial(LAT_TERMS, dx, dy) / 3600, 7),
    lon: round(LON0 + polynomial(LON_TERMS, dx, dy) / 3600, 7),
  };
}

export function wgs84ToRd(lat: number, lon: number): { x: number; y: number } {
  const dphi = 0.36 * (lat - LAT0);
  const dlam = 0.36 * (lon - LON0);
  return {
    x: round(X0 + polynomial(X_TERMS, dphi, dlam), 2),
    y: round(Y0 + polynomial(Y_TERMS, dphi, dlam), 2),
  };
}

export type ParsedPoint =
  | { kind: "wgs84"; lat: number; lon: number; swapped: boolean }
  | { kind: "rd"; x: number; y: number };

const NUM = String.raw`[+-]?\d+(?:\.\d+)?`;
// Two numbers split by a comma and/or whitespace; anything else (words, a third number) is not a point.
const POINT_RE = new RegExp(String.raw`^\s*(${NUM})\s*(?:,\s*|\s+)(${NUM})\s*$`);

// Degrees never reach 1000 while RD metres in the country are in the tens of thousands, so this cleanly separates
// the two.
const RD_MIN = 1000;

export function parsePoint(text: string): ParsedPoint | undefined {
  const m = POINT_RE.exec(text);
  if (!m) return undefined;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (a >= RD_MIN && b >= RD_MIN) return { kind: "rd", x: a, y: b };
  // Users often type lon,lat (the GeoJSON/x,y order). Lon 3-7.5 with lat 50-54 only fits the Netherlands that way
  // round, so swapping is safe and saves a confusing error.
  if (a >= 3 && a <= 7.5 && b >= 50 && b <= 54) return { kind: "wgs84", lat: b, lon: a, swapped: true };
  return { kind: "wgs84", lat: a, lon: b, swapped: false };
}

/** Loose envelope of European Netherlands; for sanity checks, not borders. */
export const NL_WGS84 = { minLat: 50.6, maxLat: 53.7, minLon: 3.2, maxLon: 7.3 };

export function inNetherlands(p: ParsedPoint): boolean {
  const { minLat, maxLat, minLon, maxLon } = NL_WGS84;
  if (p.kind === "wgs84") return p.lat >= minLat && p.lat <= maxLat && p.lon >= minLon && p.lon <= maxLon;
  return p.x >= 0 && p.x <= 300000 && p.y >= 289000 && p.y <= 629000;
}
