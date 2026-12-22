/** rws_locations: DD-API location codes by name. */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import type { SourceUnavailable, UpstreamError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import type { Memo } from "../../core/memo.ts";
import { searchLocations } from "./catalog.ts";
import { catalog } from "./ddapi.ts";
import { WATER_URL } from "./water.ts";

export const findLocations = Effect.fn("rws.findLocations")(function* (i: {
  query: string;
  grootheid?: string;
  limit: number;
}): Effect.fn.Return<object, UpstreamError | SourceUnavailable, Upstream | Memo | Cache> {
  const ix = yield* catalog();
  const hits = searchLocations(ix, i.query, i.grootheid, ix.all.length);
  const locaties = hits.slice(0, i.limit).map((l) => ({ code: l.code, naam: l.naam, lat: l.lat, lon: l.lon, grootheden: l.grootheden }));
  if (locaties.length > 0) return { locaties, ...(hits.length > i.limit ? { totaal: hits.length } : {}), url: WATER_URL };
  return { locaties, let: ["Nothing matched: try a shorter part of the name (one word), or leave grootheid out."], url: WATER_URL };
});
