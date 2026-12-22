/**
 * overheid_query `gebied`: an area name (gemeente, woonplaats, wijk, buurt, provincie) → its boundary via the PDOK
 * Locatieserver. The envelope goes to the server as bbox; the features that come back are tested against the exact
 * boundary here (holes and separate parts included), so neighbouring areas inside the rectangle drop out. A count
 * therefore fetches the features (at most MAX_SCAN) rather than asking the server to count the rectangle.
 */
import { inputError } from "../../core/errors.ts";
import { inPoly, representativePoint, type Geometry } from "../../lib/geo.ts";
import type { Area } from "../shared/pdok.ts";
import { featureRow, MAX_SCAN } from "./features.ts";
import { SOURCE } from "./http.ts";
import { project, type Row, type Spec } from "./spec.ts";

/** The Locatieserver for overheid: its cache file, and the per-host breaker key overheid uses for api.pdok.nl. */
export const OVERHEID_PDOK = { source: SOURCE, breakerKey: `${SOURCE}:api.pdok.nl` };

/** Access types that take a bbox server-side and return geometry. */
const GEO_TYPES = new Set(["ogc-api", "wfs", "arcgis"]);
/** Upper bound of the over-fetch: the row limit of overheid_query. */
const MAX_FETCH = 1000;

/** What `gebied` can't be combined with, with the hint that gets the agent going again. */
interface GebiedInput {
  gebied?: string;
  bbox?: readonly number[];
  group?: readonly string[];
  agg?: string;
  offset?: number;
}

/** The refusals, as an input error with a hint; nothing to refuse → undefined. */
function refusal(i: GebiedInput, type: string): [string, string] | undefined {
  if (!GEO_TYPES.has(type))
    return [`gebied works on OGC API, ArcGIS and WFS, not on ${type}`, "This dataset has no server-side coordinates: filter on a gemeente or plaats column instead."];
  if (i.bbox) return ["gebied and bbox together", "Pass one of them: gebied for an area name, bbox for coordinates."];
  if (i.group?.length || i.agg) return ["gebied with group/agg", "Aggregates are computed on the server, before the boundary check: drop group/agg, or use bbox."];
  if (i.offset) return ["gebied with offset", "Rows are checked against the boundary here, so offsets would skip rows: narrow with filter instead."];
  return undefined;
}

/** Throws the input error when `gebied` can't be used with this input or access type. */
export function assertGebied(i: GebiedInput, type: string): void {
  const r = refusal(i, type);
  if (r) throw inputError(r[0], r[1]);
}

/** Features asked from the server for `limit` rows inside the boundary: 4 × limit, at least 100, at most 1 000. */
export function overfetch(limit: number): number {
  return Math.min(MAX_FETCH, Math.max(4 * limit, 100));
}

/** The query spec for an area: its envelope as bbox, geometry on, the over-fetch as limit. */
export function areaSpec(spec: Spec, area: Area): Spec {
  // a count needs every feature with its geometry; order and columns don't matter to it
  if (spec.count) {
    const { count: _count, order: _order, select: _select, ...rest } = spec;
    return { ...rest, bbox: area.bbox, geo: true, limit: MAX_SCAN };
  }
  return { ...spec, bbox: area.bbox, geo: true, limit: overfetch(spec.limit) };
}

/** Features whose representative point lies inside the area, and how many had no usable geometry. */
export function withinArea(features: readonly Row[], area: Area): { inside: Row[]; noGeometry: number } {
  const inside: Row[] = [];
  let noGeometry = 0;
  for (const f of features) {
    const g = f.geometry as Geometry | null | undefined;
    const p = g ? representativePoint(g) : null;
    if (!p) noGeometry++;
    else if (inPoly(p[0], p[1], area.geometry)) inside.push(f);
  }
  return { inside, noGeometry };
}

/** A feature as the row the non-geo answer gives: ArcGIS attributes, else id + properties; only `select` when given. */
export function plainRow(type: string, f: Row, select?: readonly string[]): Row {
  const row = type === "arcgis" ? { ...((f.properties as Row | undefined) ?? {}) } : featureRow(f);
  return select?.length ? project(row, select) : row;
}

/** "Gemeente Utrecht (gemeente)": which area was used, so an ambiguous name can be corrected. */
export function areaLabel(area: Area): string {
  return `${area.naam} (${area.type})`;
}

/** Notes for an area answer: rows without coordinates, a short over-fetch. */
export function areaNotes(o: { fetched: number; asked: number; kept: number; limit: number; noGeometry: number }): string[] {
  const notes: string[] = [];
  if (o.noGeometry) notes.push(`${o.noGeometry} rijen zonder coördinaten overgeslagen`);
  if (o.kept < o.limit && o.fetched >= o.asked)
    notes.push(`alleen ${o.fetched} features in de rechthoek bekeken; verhoog limit of verfijn met filter`);
  return notes;
}

/** Notes for a count inside an area. */
export function areaCountNotes(area: Area, noGeometry: number, partial: boolean): string[] {
  const notes: string[] = [];
  if (noGeometry) notes.push(`${noGeometry} rijen zonder coördinaten niet meegeteld`);
  if (partial)
    notes.push(
      `niet de hele rechthoek rond ${area.naam} doorzocht (hooguit de eerste ${MAX_SCAN} features): totaalMinimaal is een ondergrens; verfijn met filter of neem een kleiner gebied`,
    );
  return notes;
}
