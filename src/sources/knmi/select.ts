/**
 * Which stations a daily/hourly call reads and the one request that fetches them: named stations (`stations`) or the
 * nearest ones to a place (`bij`). With `bij` and a period inside the profile window the profile alone decides (one
 * request for the chosen station); otherwise the nearest candidates are fetched together and the nearest with at
 * least 90 % of the values for the main variable wins, else the one with the most.
 */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { fromPure, inputError, type SourceUnavailable, type ToolInputError, type UpstreamError } from "../../core/errors.ts";
import { fold } from "../../lib/closest.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { approximate } from "../shared/pdok.ts";
import type { Stns } from "./client.ts";
import type { KnmiCsv } from "./csv.ts";
import { inProfileWindow, type Period } from "./period.ts";
import {
  leftOutNote,
  nearbyStations,
  pickByCoverage,
  resolveStations,
  type Pick,
  type Ranked,
  unmeasuredNote,
  type Station,
} from "./stations.ts";
import { candidateGroups, requiredGroups, type Kind, type ProfileGroup } from "./vars.ts";

type Fail = ToolInputError | UpstreamError | SourceUnavailable;

export interface StationArgs {
  stations?: readonly string[];
  bij?: string;
}

/** The request of one call: how to build and fetch it for a station set. */
export interface Fetcher {
  url(s: Stns): string;
  get(s: Stns): Effect.Effect<KnmiCsv, UpstreamError | SourceUnavailable, Upstream | Cache>;
  /** Rows a complete series of one station would have (for `dekking`). */
  expected: number;
}

export interface StationOut {
  code: number;
  naam: string;
  afstandKm?: number;
  dekking?: number;
}

export interface Chosen {
  stations: StationOut[];
  csv: KnmiCsv | null;
  urls: string[];
  notes: string[];
  /** The resolved place of `bij`. */
  plaats?: string;
  /** The place may not be the one asked for. */
  benadering?: true;
}

/** How many stations a call reads: `bij` is one; named stations count once per distinct (trimmed, folded) input. */
export function stationCount(a: StationArgs): number {
  if (a.bij !== undefined) return 1;
  return new Set((a.stations ?? []).map((s) => fold(s.trim()))).size;
}

/** `variabelen` was given explicitly (a blank entry is not a name). */
export function variablesGiven(v: readonly string[] | undefined): boolean {
  return (v ?? []).some((x) => x.trim() !== "");
}

export function checkChoice(a: StationArgs): void {
  const named = a.stations !== undefined && a.stations.length > 0;
  if (named === (a.bij !== undefined)) throw inputError("give either stations or bij", "stations = codes or names, e.g. ['260', 'De Bilt']; bij = a place or address for the nearest station.");
}

function plain(s: Station): StationOut {
  return { code: s.code, naam: s.naam };
}

const byStations = Effect.fn("knmi.byStations")(function* (all: readonly Station[], names: readonly string[], groups: readonly ProfileGroup[], f: Fetcher | null): Effect.fn.Return<Chosen, Fail, Upstream | Cache> {
  const r = yield* fromPure(() => resolveStations(all, names));
  const codes = r.stations.map((s) => s.code);
  const csv = f ? yield* f.get(codes) : null;
  return { stations: r.stations.map(plain), csv, urls: f ? [f.url(codes)] : [], notes: [...r.notes, ...r.stations.flatMap((s) => unmeasuredNote(s, groups, true))] };
});

function placed(r: Ranked, dekking: number): StationOut {
  return { code: r.station.code, naam: r.station.naam, afstandKm: r.afstandKm, dekking };
}

/** A nearer station was skipped: say so with its coverage, so the caller can see why. */
export function skippedNote(pick: Pick): string[] {
  const near = pick.coverage.filter((c) => c.afstandKm < pick.chosen.afstandKm);
  if (!near.length) return [];
  const list = near.map((c) => `${c.code} ${c.naam} (${c.afstandKm} km, ${Math.round(c.dekking * 100)}% of days with data)`).join("; ");
  return [`nearer stations skipped for lack of data: ${list}`];
}

function noDataError(place: string, main: string, cands: readonly Ranked[]): ToolInputError {
  const list = cands.map((c) => `${c.station.code} ${c.station.naam} (${c.afstandKm} km)`).join("; ");
  return inputError(`none of the nearest KNMI stations has ${main} values for "${place}" in this period`, `Tried: ${list}. Try another period or variable, or name stations by code (knmi_stations).`);
}

const fetchedPick = Effect.fn("knmi.fetchedPick")(function* (cands: readonly Ranked[], f: Fetcher, main: string, place: string): Effect.fn.Return<{ pick: Pick; csv: KnmiCsv }, Fail, Upstream | Cache> {
  const csv = yield* f.get(cands.map((c) => c.station.code));
  const pick = pickByCoverage(cands, csv, main, f.expected);
  if (!pick) return yield* Effect.fail(noDataError(place, main, cands));
  return { pick, csv };
});

export interface PlaceCall {
  bij: string;
  main: string;
  kind: Kind;
  codes: readonly string[];
  /** `variabelen` was given: every group of it is required of a station, otherwise only the temperature. */
  explicit: boolean;
  /** The period as asked (stations must have existed in it). */
  period: Period;
  today: string;
}

/** With default variabelen the station was picked on temperature alone: note the default groups it does not measure. */
function lacking(c: PlaceCall, r: Ranked): string[] {
  return c.explicit ? [] : unmeasuredNote(r.station, requiredGroups(c.kind, c.codes));
}

/** Candidates are the stations that could have the data; the profile window needs no candidate fetch. */
const byPlace = Effect.fn("knmi.byPlace")(function* (all: readonly Station[], c: PlaceCall, f: Fetcher | null): Effect.fn.Return<Chosen, Fail, Upstream | Cache> {
  const near = yield* nearbyStations(all, c.bij, candidateGroups(c.kind, c.codes, c.explicit), c.period);
  const cands = near.candidates;
  const first = near.first;
  const base = { plaats: near.place.naam, ...approximate(near.place) };
  if (!f) return { ...base, stations: [placed(first, 0)], csv: null, urls: [], notes: [...leftOutNote(near.skipped, first.afstandKm), ...lacking(c, first)] };
  if (inProfileWindow(c.period, c.today)) {
    const csv = yield* f.get([first.station.code]);
    const cover = pickByCoverage([first], csv, c.main, f.expected)?.coverage[0]?.dekking ?? 0;
    return { ...base, stations: [placed(first, cover)], csv, urls: [f.url([first.station.code])], notes: [...leftOutNote(near.skipped, first.afstandKm), ...lacking(c, first)] };
  }
  const codes = cands.map((x) => x.station.code);
  const got = yield* fetchedPick(cands, f, c.main, c.bij);
  const cover = got.pick.coverage.find((x) => x.code === got.pick.chosen.station.code)?.dekking ?? 0;
  const notes = [...leftOutNote(near.skipped, got.pick.chosen.afstandKm), ...skippedNote(got.pick), ...lacking(c, got.pick.chosen)];
  return { ...base, stations: [placed(got.pick.chosen, cover)], csv: got.csv, urls: [f.url(codes)], notes };
});

/** Stations by name or by place, and their data in one request (none when the period lies after the latest data). */
export function chooseStations(all: readonly Station[], a: StationArgs, place: PlaceCall | null, f: Fetcher | null, groups: readonly ProfileGroup[]): Effect.Effect<Chosen, Fail, Upstream | Cache> {
  return place ? byPlace(all, place, f) : byStations(all, a.stations ?? [], groups, f);
}
