/**
 * KNMI's rain gauges (neerslagstations): ~310 open and ~350 closed ones, a network of its own with its own numbers
 * (De Bilt is 550 here, 260 as a weather station). The script service knows only number and name, so position and
 * period come from a committed seed (scripts/knmi-rain-stations.py): a position is the centre of a 1 km cell, the
 * latest one (of 333, 3 moved over 5 km since 1951). Every open
 * gauge has one; most closed ones have none (closed before 1951, or never on KNMI's grids).
 */
import { inputError, type ToolInputError } from "../../core/errors.ts";
import { daysInclusive } from "../../lib/dates.ts";
import { nearest } from "../../lib/geo.ts";
import type { Provincie } from "../../lib/provinces.ts";
import type { Period } from "./period.ts";
import seedJson from "./rain-stations.json" with { type: "json" };
import { describe, MAX_DISTANCE_KM, type Named } from "./stations.ts";

export interface RainStation extends Named {
  lat: number | null;
  lon: number | null;
  /** First and last day with data; `last` null while the gauge is open. */
  first: string;
  last: string | null;
  sinds: number;
}

type SeedRow = [code: number, naam: string, lat: number | null, lon: number | null, provincie: Provincie | null, van: string, tot: string | null];

function stationOf([code, naam, lat, lon, provincie, first, last]: SeedRow): RainStation {
  return { code, naam, lat, lon, provincie, first, last, sinds: Number(first.slice(0, 4)), actief: last === null, tot: last === null ? null : Number(last.slice(0, 4)) };
}

export const RAIN_STATIONS: readonly RainStation[] = (seedJson.stations as SeedRow[]).map(stationOf);

/** The first day any gauge has data for: earlier days need no request. */
export const FIRST_RAIN_DAY = RAIN_STATIONS.reduce((m, s) => (s.first < m ? s.first : m), "9999");

/** Share (0-1) of the period's days in which the gauge existed. */
export function spanShare(s: RainStation, p: Period): number {
  const van = s.first > p.van ? s.first : p.van;
  const tot = s.last !== null && s.last < p.tot ? s.last : p.tot;
  return van > tot ? 0 : daysInclusive(van, tot) / daysInclusive(p.van, p.tot);
}

/** From this share of days on, a gauge counts as having the period: a nearer one beats a slightly more complete one. */
export const ENOUGH = 0.9;
const MAX_CANDIDATES = 3;

export interface RankedGauge {
  station: RainStation;
  afstandKm: number;
}

export interface NearbyGauges {
  /** At most 3, nearest first, each with some of the period. */
  candidates: RankedGauge[];
  /** The other gauges within reach, nearest first. */
  skipped: RankedGauge[];
}

/**
 * Gauges near a point: first those that existed in (nearly) the whole period, nearest first, so that closed neighbours
 * cannot crowd out a complete one; free places go to the ones that existed longest in it.
 */
export function nearbyGauges(all: readonly RainStation[], point: { lat: number; lon: number }, p: Period): NearbyGauges {
  const ranked = nearest(all, point, MAX_DISTANCE_KM, (s) => s, (station, afstandKm) => ({ station, afstandKm, share: spanShare(station, p) }));
  const whole = ranked.filter((r) => r.share >= ENOUGH);
  const partly = ranked.filter((r) => r.share > 0 && r.share < ENOUGH).sort((a, b) => b.share - a.share);
  const candidates = [...whole, ...partly].slice(0, MAX_CANDIDATES).sort((a, b) => a.afstandKm - b.afstandKm);
  const chosen = new Set(candidates.map((r) => r.station.code));
  return { candidates, skipped: ranked.filter((r) => !chosen.has(r.station.code)) };
}

export const GAUGE_HINT = "Use knmi_stations with netwerk neerslag to list the gauges, or bij with a place name to get the nearest one.";

export function noGaugeError(place: string, p: Period): ToolInputError {
  return inputError(
    `no KNMI rain gauge within ${MAX_DISTANCE_KM} km of "${place}" with data in ${p.van}/${p.tot}`,
    "Try a later period, or name stations (knmi_stations with netwerk neerslag; most closed gauges have no known position).",
  );
}

/** The candidates that were fetched and had no value at all. */
export function emptyGaugesError(place: string, cands: readonly RankedGauge[]): ToolInputError {
  const list = cands.map((c) => `${describe(c.station)} (${c.afstandKm} km)`).join("; ");
  return inputError(`none of the nearest KNMI rain gauges has values for "${place}" in this period`, `Tried: ${list}. Try another period, or name stations (knmi_stations with netwerk neerslag).`);
}
