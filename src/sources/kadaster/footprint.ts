/**
 * What stands, or stood, on the footprint of a pand: the share of it that each other pand covers, measured on a grid of
 * points (RD metres).
 */
import { Effect } from "effect";
import { bboxOf, inPoly, polygonsOf, type Geometry, type Position } from "../../lib/geo.ts";
import { areaOf, gridInside } from "../../lib/grid.ts";
import { pandenIn } from "./client.ts";
import type { PandFacts, PandHit } from "./model.ts";
import type { Row } from "./timeline.ts";

const POINTS = 200;
/** Points this far from the edge first: a neighbour's wall is not a cover. */
const MARGINS = [0.5, 0];
export const MIN_PCT = 5;
const MAX_ROWS = 5;
/** The largest box the API takes. */
const MAX_BOX_M2 = 250_000;

const NEW_BUILD = new Set(["Bouwvergunning verleend", "Bouw gestart"]);

export interface Share {
  pand: PandHit;
  aandeelPct: number;
}

export interface FootprintRow {
  /** The pand whose footprint was searched. */
  pand: string;
  identificatie: string;
  bouwjaar: number | null;
  status: string;
  /** The first day of the newest version, which can be later than the day the state began. */
  versieVanaf: string;
  aandeelPct: number;
}

export interface Footprint {
  rows: FootprintRow[];
  /** False when the box holds more panden than one page. */
  compleet: boolean;
  overgeslagen?: "geen geometrie" | "te groot";
}

/** A history that starts with a permit or building work: the pand was built after the register was filled. */
export function builtSinceRegister(rows: readonly Row<PandFacts>[]): boolean {
  return NEW_BUILD.has(rows[0]?.facts.status ?? "");
}

export function isTooWide(geometry: Geometry): boolean {
  const box = bboxOf(geometry);
  return box !== null && (box[2] - box[0]) * (box[3] - box[1]) > MAX_BOX_M2;
}

/** About POINTS points inside the (Multi)Polygon, shared over its polygons by area. */
function pointsIn(geometry: Geometry): [number, number][] {
  const total = areaOf(geometry);
  return polygonsOf(geometry).flatMap((rings: Position[][]) => {
    const part = total > 0 ? areaOf({ type: "Polygon", coordinates: rings }) / total : 1;
    return gridInside(rings, { max: Math.max(1, Math.round(POINTS * part)), margins: MARGINS }).points;
  });
}

function covered(points: readonly [number, number][], geometry: Geometry | null): number {
  const box = geometry ? bboxOf(geometry) : null;
  if (!box) return 0;
  const [minX, minY, maxX, maxY] = box;
  return points.filter(([x, y]) => x >= minX && x <= maxX && y >= minY && y <= maxY && inPoly(x, y, geometry)).length;
}

/** The panden that cover part of `target`, the largest share first. */
export function shares(target: Geometry, others: readonly PandHit[]): Share[] {
  const points = pointsIn(target);
  if (!points.length) return [];
  return others
    .map((pand) => ({ pand, aandeelPct: Math.round((100 * covered(points, pand.geometrie)) / points.length) }))
    .filter((s) => s.aandeelPct >= MIN_PCT)
    .sort((a, b) => b.aandeelPct - a.aandeelPct)
    .slice(0, MAX_ROWS);
}

function rowOf(pandId: string, { pand, aandeelPct }: Share): FootprintRow {
  return { pand: pandId, identificatie: pand.id, bouwjaar: pand.bouwjaar, status: pand.status, versieVanaf: pand.sinds, aandeelPct };
}

/** What stands on the footprint of `pandId` now, or with `demolished` what was demolished there. */
export const standsOn = Effect.fn("kadaster.footprint")(function* (pandId: string, geometry: Geometry | null, demolished: boolean) {
  const box = geometry ? bboxOf(geometry) : null;
  if (!geometry || !box) return { rows: [], compleet: true, overgeslagen: "geen geometrie" } satisfies Footprint;
  if (isTooWide(geometry)) return { rows: [], compleet: true, overgeslagen: "te groot" } satisfies Footprint;
  const { panden, meer } = yield* pandenIn(box, demolished);
  const others = panden.filter((p) => p.id !== pandId);
  return { rows: shares(geometry, others).map((s) => rowOf(pandId, s)), compleet: !meer } satisfies Footprint;
});
