/**
 * lucht_stations: find measuring stations by name, gemeente or number, near a place, by stof or by type. Answers from
 * the station index only (seed + the cached live list): no measurement calls.
 */
import { Effect } from "effect";
import { inputError, type SourceUnavailable, type ToolInputError, type UpstreamError } from "../../core/errors.ts";
import { nearest } from "../../lib/geo.ts";
import { locate, placeUsed } from "../shared/pdok.ts";
import { allFormulas, normFormula } from "./components.ts";
import { BASE } from "./client.ts";
import { ATTRIBUTION, PDOK_CALLER } from "./notes.ts";
import { findStations, loadStations, type Seed, type Station, type StationServices, type StationType } from "./stations.ts";

export const TYPES = ["verkeer", "stad", "regionaal", "industrie", "overig"] as const;
export const STATION_URL = `${BASE}/stations/<nummer>`;

export interface StationsInput {
  zoek?: string | undefined;
  bij?: string | undefined;
  stof?: string | undefined;
  type?: StationType | undefined;
  limit: number;
}

export interface StationRow {
  nummer: string;
  naam: string;
  gemeente: string | null;
  type: StationType;
  organisatie: string | null;
  lat: number | null;
  lon: number | null;
  /** Space-separated formulas: a plain string keeps the rows tabular in TOON. */
  stoffen: string;
  afstandKm: number | null;
}

export interface StationsResult {
  bij?: ReturnType<typeof placeUsed>;
  totaal: number;
  stations: StationRow[];
  notities?: string[];
  bron: string;
  bronvermelding: string;
}

function rowOf(s: Station, afstandKm: number | null): StationRow {
  return { nummer: s.nummer, naam: s.naam, gemeente: s.gemeente, type: s.type, organisatie: s.organisatie, lat: s.lat, lon: s.lon, stoffen: s.stoffen.join(" "), afstandKm };
}

/** A stof as typed ("pm2.5", "ozon") → the formula; an unknown one lists the valid formulas. LKI is no stof of a station. */
function stofOf(input: string): ToolInputError | string {
  const f = normFormula(input);
  if (f !== undefined && f !== "LKI") return f;
  return inputError(`unknown stof "${input}"`, `Valid: ${allFormulas().filter((x) => x !== "LKI").join(", ")} (also names like ozon, fijnstof PM2.5).`);
}

export const stationsLookup = Effect.fn("lucht.stations")(function* (input: StationsInput, seed?: Seed): Effect.fn.Return<StationsResult, ToolInputError | UpstreamError | SourceUnavailable, StationServices> {
  const stof = input.stof === undefined ? undefined : stofOf(input.stof);
  if (stof !== undefined && typeof stof !== "string") return yield* stof;
  const index = yield* loadStations(seed);
  let pool: readonly Station[] = input.zoek === undefined ? index.stations : findStations(index, input.zoek);
  if (stof !== undefined) pool = pool.filter((s) => s.stoffen.includes(stof));
  if (input.type !== undefined) pool = pool.filter((s) => s.type === input.type);
  const notities = [...index.notes];
  let rows: StationRow[];
  let bij: ReturnType<typeof placeUsed> | undefined;
  if (input.bij === undefined) {
    rows = pool.map((s) => rowOf(s, null));
  } else {
    const place = yield* locate(PDOK_CALLER, input.bij);
    bij = placeUsed(place);
    rows = nearest(pool, place, Number.POSITIVE_INFINITY, (s) => s, (s, afstandKm) => rowOf(s, afstandKm));
    const without = pool.length - rows.length;
    if (without > 0) notities.push(`${without} station(s) without coordinates are left out of the distance order`);
  }
  return {
    ...(bij ? { bij } : {}),
    totaal: rows.length,
    stations: rows.slice(0, input.limit),
    ...(notities.length > 0 ? { notities } : {}),
    bron: STATION_URL,
    bronvermelding: ATTRIBUTION,
  };
});
