/** knmi_stations: the KNMI weather stations and what each measures, or the rain gauges; nearest to a place, inside an area. */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import type { SourceUnavailable, ToolInputError, UpstreamError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { fold } from "../../lib/closest.ts";
import { inPoly, nearest } from "../../lib/geo.ts";
import { approximate, locate, locateArea, type Area, type Loc } from "../shared/pdok.ts";
import { dailyUrl, knmiToday } from "./client.ts";
import { locateForGauge } from "./rain-place.ts";
import { RAIN_STATIONS, type RainStation } from "./rain-stations.ts";
import { fetchStations, PDOK_CALLER, profileNotes, profilePeriod, rankStations, type Station } from "./stations.ts";
import { PROFILE_VARS } from "./vars.ts";

export const NETWORKS = ["weer", "neerslag"] as const;
export type Network = (typeof NETWORKS)[number];

export interface StationsInput {
  bij?: string | undefined;
  gebied?: string | undefined;
  zoek?: string | undefined;
  netwerk?: Network | undefined;
  limit?: number | undefined;
}

const DEFAULT_NEAR = 10;
const DEFAULT_GAUGES = 100;
const GAUGE_PAGE = "https://www.knmi.nl/nederland-nu/klimatologie/monv/reeksen";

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
function matches(s: { code: number; naam: string }, zoek: string | undefined): boolean {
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

function notesFor(pool: readonly unknown[], area: Area | null, total: number, shown: number): string[] {
  const out: string[] = [];
  if (area && !pool.length) out.push(`no KNMI station inside ${area.naam}; use bij with a place to get the nearest one`);
  if (shown < total) out.push(`${total - shown} more stations; raise limit`);
  return out;
}

type Fail = ToolInputError | UpstreamError | SourceUnavailable;

function gaugeRow(s: RainStation, afstandKm?: number): Record<string, unknown> {
  return { code: s.code, naam: s.naam, lat: s.lat, lon: s.lon, provincie: s.provincie, sinds: s.sinds, tot: s.tot, actief: s.actief, ...(afstandKm === undefined ? {} : { afstandKm }) };
}

/** Nearest first, or the open gauges before the closed ones (more than half of the network), by code. */
function orderedGauges(pool: readonly RainStation[], place: Loc | null): Record<string, unknown>[] {
  if (place) return nearest(pool, place, Number.POSITIVE_INFINITY, (s) => s, gaugeRow);
  return [...pool].sort((a, b) => Number(b.actief) - Number(a.actief) || a.code - b.code).map((s) => gaugeRow(s));
}

function insideArea(s: RainStation, area: Area | null): boolean {
  return !area || (s.lat !== null && s.lon !== null && inPoly(s.lon, s.lat, area.geometry));
}

/** The rain gauges, from the committed list: no request to KNMI. */
const gaugeList = Effect.fn("knmi.gauges")(function* (input: StationsInput): Effect.fn.Return<Record<string, unknown>, Fail, Upstream | Cache> {
  const [area, place] = yield* Effect.all(
    [input.gebied ? locateArea(PDOK_CALLER, input.gebied) : Effect.succeed(null), input.bij ? locateForGauge(input.bij) : Effect.succeed(null)],
    { concurrency: 2 },
  );
  const named = RAIN_STATIONS.filter((s) => matches(s, input.zoek));
  const pool = named.filter((s) => insideArea(s, area));
  const unplaced = area || place ? named.filter((s) => s.lat === null).length : 0;
  const rows = orderedGauges(pool, place);
  const shown = rows.slice(0, input.limit ?? (place ? DEFAULT_NEAR : DEFAULT_GAUGES));
  return {
    ...(place ? { plaats: place.naam, ...approximate(place) } : {}),
    ...(area ? { gebied: area.naam } : {}),
    stations: shown,
    bron: GAUGE_PAGE,
    notities: [
      "Rain gauges (daily rain only), codes for knmi_rain, not for knmi_daily. Positions are 1 km cell centres.",
      ...(place?.notes ?? []),
      ...notesFor(pool, area, rows.length, shown.length),
      ...(unplaced ? [`${unplaced} closed gauges have no known position and are left out`] : []),
    ],
  };
});

const weatherList = Effect.fn("knmi.weatherStations")(function* (input: StationsInput): Effect.fn.Return<Record<string, unknown>, Fail, Upstream | Cache> {
  const [all, area, place] = yield* Effect.all(
    [fetchStations(), input.gebied ? locateArea(PDOK_CALLER, input.gebied) : Effect.succeed(null), input.bij ? locate(PDOK_CALLER, input.bij) : Effect.succeed(null)],
    { concurrency: 3 },
  );
  const pool = filterStations(all, input.zoek, area);
  const rows = ordered(pool, place);
  const limit = input.limit ?? (place ? DEFAULT_NEAR : rows.length);
  const shown = rows.slice(0, limit);
  const p = profilePeriod(yield* knmiToday());
  const notes = [...profileNotes(all), ...notesFor(pool, area, rows.length, shown.length)];
  return {
    ...(place ? { plaats: place.naam, ...approximate(place) } : {}),
    ...(area ? { gebied: area.naam } : {}),
    stations: shown,
    // today's profile window: a stale fallback (cache key "stations-profile") may hold an older day's window, and the
    // cached body does not carry its URL, so `bron` can then be a day or more ahead of the data shown
    bron: dailyUrl("ALL", PROFILE_VARS, p.van, p.tot),
    ...(notes.length ? { notities: notes } : {}),
  };
});

export function knmiStations(input: StationsInput): Effect.Effect<Record<string, unknown>, Fail, Upstream | Cache> {
  return input.netwerk === "neerslag" ? gaugeList(input) : weatherList(input);
}
