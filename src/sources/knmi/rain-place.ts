/**
 * Where a place is, for choosing a rain gauge. The gauges stand about 10 km apart, so the point matters: the
 * Locatieserver's centre of a woonplaats or gemeente includes its water (Vlissingen: 8 km out at sea, where another gauge
 * is nearest). For those the point is the address of the place that is nearest to the centre.
 */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import type { SourceUnavailable, ToolInputError, UpstreamError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { wktPoint } from "../../lib/geo.ts";
import { locate, quote, searchFree, type Loc } from "../shared/pdok.ts";
import { PDOK_CALLER } from "./stations.ts";

export const AREA_NOTE = "bij is a town or gemeente: distances are from an address near its centre. Give an address or postcode for the gauge nearest to one spot.";

/** The filter for the addresses of a woonplaats or gemeente; null for a place that is a point already. */
function addressesOf(l: Loc): string | null {
  if (!l.gemeente) return null;
  const inside = `type:adres AND gemeentecode:${l.gemeente.slice(2)}`;
  if (l.type === "gemeente") return inside;
  // weergavenaam is "woonplaats, gemeente, provincie"
  return l.type === "woonplaats" ? `${inside} AND woonplaatsnaam:"${quote(l.naam.split(",")[0] ?? "")}"` : null;
}

export interface GaugePlace extends Loc {
  notes: string[];
}

export const locateForGauge = Effect.fn("knmi.locateForGauge")(function* (bij: string): Effect.fn.Return<GaugePlace, ToolInputError | UpstreamError | SourceUnavailable, Upstream | Cache> {
  const place = yield* locate(PDOK_CALLER, bij);
  const fq = addressesOf(place);
  if (!fq) return { ...place, notes: [] };
  // with lat and lon the Locatieserver answers the nearest first
  const { docs } = yield* searchFree<{ centroide_ll?: string }>(PDOK_CALLER, { q: "*:*", fq, lat: place.lat, lon: place.lon, fl: "centroide_ll", rows: 1 });
  const at = wktPoint(docs[0]?.centroide_ll ?? "");
  return { ...place, ...(at ? { lon: at[0], lat: at[1] } : {}), notes: [AREA_NOTE] };
});
