/** knmi_stations: the KNMI weather stations, what each measures, nearest to a place, inside an area. */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import type { SourceUnavailable, ToolInputError, UpstreamError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { fold } from "../../lib/closest.ts";
import { inPoly } from "../../lib/geo.ts";
import { locate, locateArea, type Area, type Loc } from "../shared/pdok.ts";
import { dailyUrl, knmiToday } from "./client.ts";
import { fetchStations, PDOK_CALLER, profilePeriod, rankStations, type Station } from "./stations.ts";
import { PROFILE_VARS } from "./vars.ts";

export interface StationsInput {
  bij?: string | undefined;
  gebied?: string | undefined;
  zoek?: string | undefined;
  limit?: number | undefined;
}

const DEFAULT_NEAR = 10;

function rowOf(s: Station, afstandKm?: number): Record<string, unknown> {
  return {
    code: s.code,
    naam: s.naam,
    lat: s.lat,
    lon: s.lon,
    hoogteM: s.hoogteM,
    provincie: s.provincie,
    sinds: s.sinds,
    tot: s.tot,
    actief: s.actief,
    // one string keeps the rows a flat table
    meet: s.meet.join(","),
    ...(afstandKm === undefined ? {} : { afstandKm }),
  };
}

/** `zoek` matches the folded name or the code. */
function matches(s: Station, zoek: string | undefined): boolean {
  if (!zoek) return true;
  return fold(s.naam).includes(fold(zoek)) || String(s.code) === zoek.trim();
}

export function filterStations(all: readonly Station[], zoek: string | undefined, area: Area | null): Station[] {
  return all.filter((s) => matches(s, zoek) && (!area || inPoly(s.lon, s.lat, area.geometry)));
}

function ordered(pool: readonly Station[], place: Loc | null): Record<string, unknown>[] {
  if (place) return rankStations(pool, place).map((r) => rowOf(r.station, r.afstandKm));
  return pool.map((s) => rowOf(s)).sort((a, b) => (a.code as number) - (b.code as number));
}

function notesFor(pool: readonly Station[], area: Area | null, total: number, shown: number): string[] {
  const out: string[] = [];
  if (area && !pool.length) out.push(`no KNMI station inside ${area.naam}; use bij with a place to get the nearest one`);
  if (shown < total) out.push(`${total - shown} more stations; raise limit`);
  return out;
}

type Fail = ToolInputError | UpstreamError | SourceUnavailable;

export const knmiStations = Effect.fn("knmi.stations")(function* (input: StationsInput): Effect.fn.Return<Record<string, unknown>, Fail, Upstream | Cache> {
  const [all, area, place] = yield* Effect.all(
    [fetchStations(), input.gebied ? locateArea(PDOK_CALLER, input.gebied) : Effect.succeed(null), input.bij ? locate(PDOK_CALLER, input.bij) : Effect.succeed(null)],
    { concurrency: 3 },
  );
  const pool = filterStations(all, input.zoek, area);
  const rows = ordered(pool, place);
  const limit = input.limit ?? (place ? DEFAULT_NEAR : rows.length);
  const shown = rows.slice(0, limit);
  const p = profilePeriod(yield* knmiToday());
  const notes = notesFor(pool, area, rows.length, shown.length);
  return {
    ...(place ? { plaats: place.naam } : {}),
    ...(area ? { gebied: area.naam } : {}),
    stations: shown,
    // today's profile window: a stale fallback (cache key "stations-profile") may hold an older day's window, and the
    // cached body does not carry its URL, so `bron` can then be a day or more ahead of the data shown
    bron: dailyUrl("ALL", PROFILE_VARS, p.van, p.tot),
    ...(notes.length ? { notities: notes } : {}),
  };
});
