/**
 * KNMI stations: the list with what each measures (one CSV request: the header carries name and place, a ten-day
 * profile of one variable per group tells what is measured now), merged with the static history; resolving codes and
 * names; and picking stations near a place (`bij`).
 */
import { Effect } from "effect";
import { inputError, UpstreamError, type SourceUnavailable, type ToolInputError } from "../../core/errors.ts";
import type { Cache } from "../../core/cache/cache.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { closest, fold } from "../../lib/closest.ts";
import { nearest } from "../../lib/geo.ts";
import { addDays } from "../../lib/dates.ts";
import type { Provincie } from "../../lib/provinces.ts";
import { locate, type Loc, type PdokCaller } from "../shared/pdok.ts";
import { dailyUrl, DAY_S, EMPTY_TTL_S, fetchDaily, knmiToday, SOURCE, type FetchOptions } from "./client.ts";
import type { KnmiCsv } from "./csv.ts";
import { historyOf } from "./history.ts";
import { latestDay, type Period } from "./period.ts";
import { PROFILE_GROUPS, PROFILE_VARS, type ProfileGroup } from "./vars.ts";

export const PDOK_CALLER: PdokCaller = { source: SOURCE, breakerKey: "knmi-pdok" };
/** The profile covers today-12 … today-2: long enough that a station with a gap still shows. */
const PROFILE_DAYS_BACK = 12;
export const MAX_DISTANCE_KM = 75;
const MAX_CANDIDATES = 3;

export interface Station {
  code: number;
  naam: string;
  lat: number;
  lon: number;
  hoogteM: number;
  /** At least one value in the profile window; with `profiel` leeg only what the history says (not closed). */
  actief: boolean;
  /** Groups with a value in the profile window; with `profiel` leeg unknown (empty). */
  meet: ProfileGroup[];
  /** First and last year with data (static history); tot null while active. */
  sinds: number | null;
  tot: number | null;
  provincie: Provincie | null;
  /** How far the profile answer can be trusted, the same for every station of one list. */
  profiel: Profiel;
}

/** actueel: a value in the profile window; oud: only older ones (a stale answer); leeg: none, so what is measured is unknown. */
export type Profiel = "actueel" | "oud" | "leeg";

function profielOf(csv: KnmiCsv, today: string): Profiel {
  let newest = "";
  for (const r of csv.rows) if (r.datum > newest && r.v.some((v) => v !== null)) newest = r.datum;
  if (newest === "") return "leeg";
  return newest < addDays(today, -PROFILE_DAYS_BACK) ? "oud" : "actueel";
}

/** Profile window: the request `knmi_stations` makes (and caches for a day). */
export function profilePeriod(today: string): Period {
  return { van: addDays(today, -PROFILE_DAYS_BACK), tot: latestDay(today) };
}

/** Stations from the header and the profile rows of a `stns=ALL` answer. */
export function buildStations(csv: KnmiCsv, today: string): Station[] {
  const profiel = profielOf(csv, today);
  // one pass over the rows: per station the columns that had a value
  const seen = new Map<number, boolean[]>();
  for (const r of csv.rows) {
    let flags = seen.get(r.stn);
    if (!flags) {
      flags = csv.columns.map(() => false);
      seen.set(r.stn, flags);
    }
    for (let i = 0; i < r.v.length; i++) if (r.v[i] !== null) flags[i] = true;
  }
  const order = new Map<string, number>(PROFILE_VARS.map((c, i) => [c, i]));
  return csv.stations.map((s) => {
    const flags = seen.get(s.code) ?? [];
    const groups = csv.columns
      .filter((c, i) => flags[i] && c in PROFILE_GROUPS)
      .sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0))
      .map((c) => PROFILE_GROUPS[c as keyof typeof PROFILE_GROUPS]);
    const h = historyOf(s.code);
    // without any value in the whole list, "active" can only come from the history
    const actief = profiel === "leeg" ? h !== undefined && h.tot === null : groups.length > 0;
    return { code: s.code, naam: s.naam, lat: s.lat, lon: s.lon, hoogteM: s.hoogteM, actief, meet: groups, sinds: h?.sinds ?? null, tot: h?.tot ?? null, provincie: h?.provincie ?? null, profiel };
  });
}

function noListError(url: string): UpstreamError {
  const message = `KNMI returned no station list: probably a temporary fault at KNMI. Try again after ${EMPTY_TTL_S / 60} minutes.`;
  return new UpstreamError({ source: SOURCE, status: 0, reason: "network", url, message });
}

/**
 * All stations with their profile: one cached request (1 day). The window moves every day, so the cache key is fixed:
 * with the URL as key a day-old answer would never be found as the stale fallback.
 */
export const fetchStations = Effect.fn("knmi.fetchStations")(function* (o: Partial<FetchOptions> = {}): Effect.fn.Return<Station[], UpstreamError | SourceUnavailable, Upstream | Cache> {
  const today = yield* knmiToday();
  const p = profilePeriod(today);
  const csv = yield* fetchDaily("ALL", PROFILE_VARS, p.van, p.tot, { ttlSeconds: DAY_S, key: "stations-profile", expect: "any", ...o });
  const stations = buildStations(csv, today);
  // without the header's station table every name or code would read as unknown
  if (!stations.length) return yield* Effect.fail(noListError(dailyUrl("ALL", PROFILE_VARS, p.van, p.tot)));
  return stations;
});

/** What a station needs to be found by code or name: the weather stations here, the gauges in rain-stations.ts. */
export interface Named {
  code: number;
  naam: string;
  actief: boolean;
  sinds: number | null;
  tot: number | null;
  provincie: Provincie | null;
}

export function describe(s: Named): string {
  const where = s.provincie ? `, ${s.provincie}` : "";
  const closed = s.actief ? "" : s.tot ? `, closed ${s.tot}` : ", no recent data";
  return `${s.code} ${s.naam}${where}${closed}`;
}

const USE_STATIONS = "Use knmi_stations to list stations, or bij with a place name to get the nearest one.";

export interface Resolved<S extends Named> {
  stations: S[];
  /** Short remarks for the result: a closed station and what to do. */
  notes: string[];
}

interface Index<S extends Named> {
  byCode: Map<number, S>;
  folded: [string, S][];
}

function indexOf<S extends Named>(stations: readonly S[]): Index<S> {
  return { byCode: new Map(stations.map((s) => [s.code, s])), folded: stations.map((s) => [fold(s.naam), s]) };
}

/** Exact fold, then prefix, then substring: the first tier with a hit decides. */
function matchName<S extends Named>(idx: Index<S>, input: string): S[] {
  const f = fold(input);
  if (!f) return [];
  const tiers: ((n: string) => boolean)[] = [(n) => n === f, (n) => n.startsWith(f), (n) => n.includes(f)];
  for (const test of tiers) {
    const hit = idx.folded.filter(([n]) => test(n)).map(([, s]) => s);
    if (hit.length) return hit;
  }
  return [];
}

function unknownCode(input: string, hint: string): ToolInputError {
  return inputError(`unknown station code "${input}"`, hint);
}

function unknownStation(input: string, stations: readonly Named[], hint: string): ToolInputError {
  const names = closest(input, stations.map((s) => s.naam));
  const byName = new Map(stations.map((s) => [s.naam, s]));
  const near = names.map((n) => byName.get(n)).filter((s): s is Named => s !== undefined);
  const did = near.length ? `Did you mean ${near.map(describe).join("; ")}? ` : "";
  return inputError(`unknown station "${input}"`, `${did}${hint}`);
}

function ambiguousStation(input: string, hit: readonly Named[]): ToolInputError {
  const list = hit.map((s) => `${describe(s)}${s.sinds === null ? "" : ` (data ${s.sinds}-${s.tot ?? "now"})`}`);
  return inputError(`station "${input}" is ambiguous`, `Matches: ${list.join("; ")}. Give the code. For a place, use bij.`);
}

export interface ResolveOptions<S extends Named> {
  /** Stations whose names are tried before all others (the gauges with data in the period). A code always finds its station. */
  first?: readonly S[];
  /** What to do when nothing matches. */
  hint?: string;
}

function findCode<S extends Named>(idx: Index<S>, code: string, hint: string): S {
  const s = idx.byCode.get(Number(code));
  if (!s) throw unknownCode(code, hint);
  return s;
}

/**
 * Codes ("260", 260) and names ("De Bilt", "bilt") to stations, de-duplicated in the order given. Unknown or ambiguous
 * input throws with candidates. A closed station resolves (its history is data) with a note that points to `bij`.
 */
export function resolveStations<S extends Named>(stations: readonly S[], inputs: readonly (string | number)[], o: ResolveOptions<S> = {}): Resolved<S> {
  const hint = o.hint ?? USE_STATIONS;
  const idx = indexOf(stations);
  const first = o.first ? indexOf(o.first) : null;
  const out = new Map<number, S>();
  // inputs is a handful (max 10) and each lookup is a scan of the ~50 stations or ~660 gauges
  for (const i of inputs) {
    const t = String(i).trim();
    if (/^\d+$/.test(t)) {
      const s = findCode(idx, t, hint);
      out.set(s.code, s);
      continue;
    }
    const preferred = first ? matchName(first, t) : [];
    const hit = preferred.length ? preferred : matchName(idx, t);
    if (hit.length > 1) throw ambiguousStation(t, hit);
    const s = hit[0];
    if (!s) throw unknownStation(t, stations, hint);
    out.set(s.code, s);
  }
  const picked = [...out.values()];
  const notes = picked.filter((s) => !s.actief).map((s) => `station ${describe(s)}; for a place use bij to get the nearest station that measures it`);
  return { stations: picked, notes };
}

export interface Ranked {
  station: Station;
  afstandKm: number;
}

/** Stations nearest first with their distance in km (1 decimal). */
export function rankStations(stations: readonly Station[], point: { lat: number; lon: number }, radiusKm = Number.POSITIVE_INFINITY): Ranked[] {
  return nearest(stations, point, radiusKm, (s) => s, (station, afstandKm) => ({ station, afstandKm }));
}

/** Years of the period, as numbers. */
function yearsOf(p: Period): [number, number] {
  return [Number(p.van.slice(0, 4)), Number(p.tot.slice(0, 4))];
}

/** Could this station have data in the period? Unknown history counts as yes. */
export function existedIn(s: Station, p: Period): boolean {
  const [a, b] = yearsOf(p);
  if (s.sinds === null) return true;
  return s.sinds <= b && (s.tot === null || s.tot >= a);
}

export const UNKNOWN_PROFILE_NOTE = "What the stations measure is unknown now: KNMI returned no recent values, probably temporarily. Try again later.";

export function profileNotes(stations: readonly Station[]): string[] {
  return stations[0]?.profiel === "leeg" ? [UNKNOWN_PROFILE_NOTE] : [];
}

/** The asked groups an active station has no value for; none for a closed one or an empty list (unknown, not lacking). */
export function lackingGroups(s: Station, groups: readonly ProfileGroup[]): ProfileGroup[] {
  if (!s.actief || s.profiel === "leeg") return [];
  const have = new Set(s.meet);
  return groups.filter((g) => !have.has(g));
}

/** `bij` with default variabelen picks on the temperature only: say which default groups the chosen station lacks (`named`: the caller named the station, so the hint is `bij`). */
export function unmeasuredNote(s: Station, groups: readonly ProfileGroup[], named = false): string[] {
  const lacking = lackingGroups(s, groups);
  if (!lacking.length) return [];
  const hint = named ? "use bij with variabelen" : "name variabelen";
  return [`${s.code} ${s.naam} measures no ${lacking.join(", ")}: those fields are empty; ${hint} to get the nearest station that measures them`];
}

/** Why a station cannot serve the request, or null when it can. Unknown history counts as yes. */
function whyNot(s: Station, groups: readonly ProfileGroup[], p: Period): string | null {
  if (!existedIn(s, p)) return s.sinds !== null && s.sinds > Number(p.tot.slice(0, 4)) ? `data from ${s.sinds}` : `data until ${s.tot ?? "?"}`;
  const lacking = lackingGroups(s, groups);
  return lacking.length ? `measures no ${lacking.join(", ")}` : null;
}

export interface Skipped extends Ranked {
  reason: string;
}

export interface Screened {
  candidates: Ranked[];
  /** Stations within the radius that were left out, nearest first, with why. */
  skipped: Skipped[];
}

/**
 * The (at most 3) nearest stations within 75 km that could have the data: active ones measuring every requested group,
 * or closed ones; all must have existed in the period. The stations left out come with their reason.
 */
export function screenStations(stations: readonly Station[], point: { lat: number; lon: number }, groups: readonly ProfileGroup[], p: Period): Screened {
  const candidates: Ranked[] = [];
  const skipped: Skipped[] = [];
  for (const r of rankStations(stations, point, MAX_DISTANCE_KM)) {
    const reason = whyNot(r.station, groups, p);
    if (reason !== null) skipped.push({ ...r, reason });
    else if (candidates.length < MAX_CANDIDATES) candidates.push(r);
  }
  return { candidates, skipped };
}

const MAX_SKIPPED_LISTED = 4;

/** Nearer stations that were left out of the choice, with why: one note, or none. */
export function leftOutNote(skipped: readonly Skipped[], chosenKm: number): string[] {
  const near = skipped.filter((s) => s.afstandKm < chosenKm).slice(0, MAX_SKIPPED_LISTED);
  if (!near.length) return [];
  return [`nearer stations not used: ${near.map((s) => `${s.station.code} ${s.station.naam} (${s.afstandKm} km, ${s.reason})`).join("; ")}`];
}

/** Nothing qualified: say which stations are nearest and what they measure. */
export function noCandidateError(stations: readonly Station[], point: { lat: number; lon: number }, place: string, groups: readonly ProfileGroup[]): ToolInputError {
  const near = rankStations(stations, point).slice(0, MAX_CANDIDATES);
  const list = near.map((r) => `${describe(r.station)} (${r.afstandKm} km, measures ${r.station.meet.join(", ") || "nothing recently"})`).join("; ");
  return inputError(`no KNMI station within ${MAX_DISTANCE_KM} km of "${place}" measures ${groups.join(", ") || "these variables"}`, `Nearest: ${list}. Ask for stations by code, or other variables.`);
}

export interface Coverage {
  code: number;
  naam: string;
  afstandKm: number;
  /** Rows with a value for the main code. */
  n: number;
  /** n / expected, 2 decimals. */
  dekking: number;
}

export interface Pick {
  chosen: Ranked;
  coverage: Coverage[];
}

/** From this share of the period on, a station or gauge counts as having it: a nearer one beats a slightly more complete one. */
export const ENOUGH = 0.9;

/** Share of the expected rows with a value, 2 decimals rounded down: 1 only when nothing is missing. */
export function coverageShare(n: number, expected: number): number {
  return expected > 0 ? Math.min(1, Math.floor((n * 100) / expected) / 100) : 0;
}

/**
 * Of candidates (nearest first) the first with at least ENOUGH of the period, else the one with the most (the nearest
 * on a tie); undefined when none has any.
 */
export function nearestEnough<T>(cands: readonly T[], shareOf: (c: T) => number): T | undefined {
  const good = cands.find((c) => shareOf(c) >= ENOUGH);
  if (good !== undefined) return good;
  let best: T | undefined;
  for (const c of cands) if (shareOf(c) > (best === undefined ? 0 : shareOf(best))) best = c;
  return best;
}

/**
 * The station `nearestEnough` takes by the non-null values for `mainCode`. `expected` = rows a complete series would
 * have (days, or hours). `dekking` is rounded down: 1 only when nothing is missing. null when no candidate has any value.
 */
export function pickByCoverage(cands: readonly Ranked[], csv: KnmiCsv, mainCode: string, expected: number): Pick | null {
  const col = csv.columns.indexOf(mainCode);
  const counts = new Map<number, number>();
  if (col >= 0) for (const r of csv.rows) if (r.v[col] !== null && r.v[col] !== undefined) counts.set(r.stn, (counts.get(r.stn) ?? 0) + 1);
  const coverage = cands.map((c) => {
    const n = counts.get(c.station.code) ?? 0;
    return { code: c.station.code, naam: c.station.naam, afstandKm: c.afstandKm, n, dekking: coverageShare(n, expected) };
  });
  const best = nearestEnough(coverage, (c) => c.n / Math.max(1, expected));
  const chosen = best && cands[coverage.indexOf(best)];
  return chosen ? { chosen, coverage } : null;
}

export interface Nearby {
  place: Loc;
  /** The nearest candidate. */
  first: Ranked;
  candidates: Ranked[];
  skipped: Skipped[];
}

/** `bij`: geocode through PDOK and select the candidates (the data request that picks among them is the caller's). */
export const nearbyStations = Effect.fn("knmi.nearbyStations")(function* (stations: readonly Station[], bij: string, groups: readonly ProfileGroup[], p: Period) {
  const place = yield* locate(PDOK_CALLER, bij);
  const { candidates, skipped } = screenStations(stations, place, groups, p);
  const first = candidates[0];
  if (!first) return yield* Effect.fail(noCandidateError(stations, place, bij, groups));
  return { place, first, candidates, skipped } satisfies Nearby;
});
