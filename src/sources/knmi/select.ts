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
import type { Expect, KnmiCsv } from "./csv.ts";
import { inProfileWindow, type Period } from "./period.ts";
import type { Due, Silent } from "./silent.ts";
import {
  leftOutNote,
  nearbyStations,
  pickByCoverage,
  profileNotes,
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
  /** `expect`: the stations that should have rows. */
  get(s: Stns, expect: Expect): Effect.Effect<KnmiCsv, UpstreamError | SourceUnavailable, Upstream | Cache>;
  /** Should this station have rows for the days requested? */
  due(s: Station): Due;
  /** The days asked, as named in messages. */
  span: string;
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
  /** Stations without rows that should, or might, have them. */
  silent: Silent[];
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

/** The stations of these whose rows the answer should have. */
function expected(f: Fetcher, stations: readonly Station[]): number[] {
  return stations.filter((s) => f.due(s) !== "no").map((s) => s.code);
}

/** Of the stations asked, those the answer has no row of although it should, or might, have. */
function silentOf(f: Fetcher, stations: readonly Station[], csv: KnmiCsv): Silent[] {
  const seen = new Set(csv.rows.map((r) => r.stn));
  return stations.flatMap((station) => {
    const due = seen.has(station.code) ? "no" : f.due(station);
    return due === "no" ? [] : [{ station, due, span: f.span }];
  });
}

const byStations = Effect.fn("knmi.byStations")(function* (all: readonly Station[], names: readonly string[], groups: readonly ProfileGroup[], f: Fetcher | null): Effect.fn.Return<Chosen, Fail, Upstream | Cache> {
  const r = yield* fromPure(() => resolveStations(all, names));
  const codes = r.stations.map((s) => s.code);
  const csv = f ? yield* f.get(codes, expected(f, r.stations)) : null;
  const silent = f && csv ? silentOf(f, r.stations, csv) : [];
  return { stations: r.stations.map(plain), csv, silent, urls: f ? [f.url(codes)] : [], notes: [...r.notes, ...r.stations.flatMap((s) => unmeasuredNote(s, groups, true))] };
});

function placed(r: Ranked, dekking: number): StationOut {
  return { code: r.station.code, naam: r.station.naam, afstandKm: r.afstandKm, dekking };
}

/** A nearer station was skipped: say so with its coverage, so the caller can see why. */
export function skippedNote(pick: Pick, silent: readonly Silent[]): string[] {
  // a silent station has its own note
  const own = new Set(silent.map((s) => s.station.code));
  const near = pick.coverage.filter((c) => c.afstandKm < pick.chosen.afstandKm && !own.has(c.code));
  if (!near.length) return [];
  const list = near.map((c) => `${c.code} ${c.naam} (${c.afstandKm} km, ${Math.round(c.dekking * 100)}% of days with data)`).join("; ");
  return [`nearer stations skipped for lack of data: ${list}`];
}

function noDataError(place: string, main: string, cands: readonly Ranked[]): ToolInputError {
  const list = cands.map((c) => `${c.station.code} ${c.station.naam} (${c.afstandKm} km)`).join("; ");
  return inputError(`none of the nearest KNMI stations has ${main} values for "${place}" in this period`, `Tried: ${list}. Try another period or variable, or name stations by code (knmi_stations).`);
}

interface Fetched {
  /** null when no candidate has a value and some are silent. */
  pick: Pick | null;
  csv: KnmiCsv;
  silent: Silent[];
}

/** The candidates in one request. Without any value, "try another period" is only said when KNMI answered for all. */
const fetchedPick = Effect.fn("knmi.fetchedPick")(function* (cands: readonly Ranked[], f: Fetcher, main: string, place: string): Effect.fn.Return<Fetched, Fail, Upstream | Cache> {
  const stations = cands.map((c) => c.station);
  const csv = yield* f.get(stations.map((s) => s.code), expected(f, stations));
  const pick = pickByCoverage(cands, csv, main, f.expected);
  // a nearer station without rows decided the choice; one further off did not
  const relevant = pick ? cands.filter((c) => c.afstandKm <= pick.chosen.afstandKm).map((c) => c.station) : stations;
  const silent = silentOf(f, relevant, csv);
  if (!pick && !silent.length) return yield* Effect.fail(noDataError(place, main, cands));
  return { pick, csv, silent };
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
  const notes = (chosen: Ranked, pick?: Pick, silent: readonly Silent[] = []) => [...profileNotes(all), ...leftOutNote(near.skipped, chosen.afstandKm), ...(pick ? skippedNote(pick, silent) : []), ...lacking(c, chosen)];
  if (!f) return { ...base, stations: [placed(first, 0)], csv: null, urls: [], silent: [], notes: notes(first) };
  if (inProfileWindow(c.period, c.today)) {
    const csv = yield* f.get([first.station.code], expected(f, [first.station]));
    const cover = pickByCoverage([first], csv, c.main, f.expected)?.coverage[0]?.dekking ?? 0;
    return { ...base, stations: [placed(first, cover)], csv, urls: [f.url([first.station.code])], silent: silentOf(f, [first.station], csv), notes: notes(first) };
  }
  const got = yield* fetchedPick(cands, f, c.main, c.bij);
  const chosen = got.pick?.chosen ?? first;
  const cover = got.pick?.coverage.find((x) => x.code === chosen.station.code)?.dekking ?? 0;
  const urls = [f.url(cands.map((x) => x.station.code))];
  return { ...base, stations: [placed(chosen, cover)], csv: got.csv, urls, silent: got.silent, notes: notes(chosen, got.pick ?? undefined, got.silent) };
});

/** Stations by name or by place, and their data in one request (none when the period lies after the latest data). */
export function chooseStations(all: readonly Station[], a: StationArgs, place: PlaceCall | null, f: Fetcher | null, groups: readonly ProfileGroup[]): Effect.Effect<Chosen, Fail, Upstream | Cache> {
  return place ? byPlace(all, place, f) : byStations(all, a.stations ?? [], groups, f);
}
