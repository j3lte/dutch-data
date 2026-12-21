/**
 * Where a place is, for choosing a rain gauge. The gauges stand about 10 km apart, so the point matters: the
 * Locatieserver's centre of a woonplaats or gemeente includes its water (Vlissingen: 9 km out at sea, where another gauge
 * is nearest). For those the point is the middle of its postcodes: the median of 100, which moved 0 to 4 km with another
 * 100 in 18 places tried (2026-12-21), most in the largest cities.
 */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import type { SourceUnavailable, ToolInputError, UpstreamError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { wktPoint } from "../../lib/geo.ts";
import { locate, quote, searchFree, type Loc } from "../shared/pdok.ts";
import { PDOK_CALLER } from "./stations.ts";

const SAMPLE = 100;
const EXACT_HINT = "Give an address or postcode for the gauge nearest to one spot.";
export const AREA_NOTE = `bij is a town or gemeente: distances are from the middle of its postcodes, approximately. ${EXACT_HINT}`;
export const CENTRE_NOTE = `bij is a town or gemeente: distances are from its geometric centre, which can lie on water. ${EXACT_HINT}`;

/** The filter for the postcodes of a woonplaats or gemeente; null for a place that is a point already. */
function postcodesOf(l: Loc): string | null {
  if (!l.gemeente) return null;
  const inside = `type:postcode AND gemeentecode:${l.gemeente.slice(2)}`;
  if (l.type === "gemeente") return inside;
  // weergavenaam is "woonplaats, gemeente, provincie"
  return l.type === "woonplaats" ? `${inside} AND woonplaatsnaam:"${quote(l.naam.split(",")[0] ?? "")}"` : null;
}

/** The median (the upper one of two), so that a hamlet far out does not move the point; undefined without values. */
function middle(values: readonly number[]): number | undefined {
  return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
}

export interface GaugePlace extends Loc {
  notes: string[];
}

export const locateForGauge = Effect.fn("knmi.locateForGauge")(function* (bij: string): Effect.fn.Return<GaugePlace, ToolInputError | UpstreamError | SourceUnavailable, Upstream | Cache> {
  const place = yield* locate(PDOK_CALLER, bij);
  const fq = postcodesOf(place);
  if (!fq) return { ...place, notes: [] };
  const { docs } = yield* searchFree<{ centroide_ll?: string }>(PDOK_CALLER, { q: "*:*", fq, fl: "centroide_ll", rows: SAMPLE });
  const points = docs.flatMap((d) => {
    const p = wktPoint(d.centroide_ll);
    return p ? [p] : [];
  });
  const lon = middle(points.map((p) => p[0]));
  const lat = middle(points.map((p) => p[1]));
  return lon === undefined || lat === undefined ? { ...place, notes: [CENTRE_NOTE] } : { ...place, lon, lat, notes: [AREA_NOTE] };
});
