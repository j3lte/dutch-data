/**
 * lucht_now: the latest hourly NO2, PM10, PM2.5 and O3 and the LKI at named stations or the stations nearest to a
 * place. Two nationwide requests serve every call and every caller (the network limit is 100 per 5 minutes): the
 * measurements of the last 3 hours and the LKI of the last 2, each cached under one fixed key (not one per hour, so an
 * outage just after hh:00 is still answered from the previous hour's row, up to 3 hours old) and stored trimmed to what
 * this tool reads. An empty answer is returned but never stored, so it cannot replace the stale row. `valid` can only
 * test the value itself (it also runs on the stale row, whose stamps are old by then), so freshness is the TTL's job:
 * the window always ends at the fetch time.
 */
import { Clock, Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { fromPure, inputError, type SourceUnavailable, type ToolInputError, type UpstreamError } from "../../core/errors.ts";
import { amsterdamIso } from "../../lib/dates.ts";
import { nearest } from "../../lib/geo.ts";
import { locate, placeUsed } from "../shared/pdok.ts";
import { pages, SOURCE, utcParam, type LkiItem, type Measurement } from "./client.ts";
import { CORE } from "./components.ts";
import { lkiKlasse, LKI_NOTE, type LkiKlasse } from "./lki.ts";
import { loadStations, resolveStation, type Seed, type Station, type StationServices } from "./stations.ts";
import { ATTRIBUTION, PDOK_CALLER, TIME_END_NOTE, UNVALIDATED } from "./notes.ts";
import { STATION_URL } from "./stations-tool.ts";
import { HOUR_MS } from "./time.ts";

const MEASUREMENT_HOURS = 3;
const LKI_HOURS = 2;
const TTL_S = 600;
const STALE_S = 3 * 3600;

/** [station, formula, value, end of the hour (epoch ms)] */
export type MRow = [string, string, number, number];
/** [station, LKI, end of the hour (epoch ms)] */
export type LRow = [string, number, number];

export const EENHEID = "µg/m³ (lki: index 1–11)";

const CORE_SET: ReadonlySet<string> = new Set(CORE);

export interface NowInput {
  stations?: readonly string[] | undefined;
  bij?: string | undefined;
  aantal: number;
}

export interface NowRow {
  nummer: string;
  naam: string;
  afstandKm: number | null;
  tijd: string | null;
  lki: number | null;
  klasse: LkiKlasse | null;
  NO2: number | null;
  PM10: number | null;
  PM25: number | null;
  O3: number | null;
}

export interface NowResult {
  bij?: ReturnType<typeof placeUsed>;
  eenheid: string;
  tijdNotitie: string;
  lkiNotitie: string;
  ongevalideerd: string;
  achterstand?: string[];
  notities?: string[];
  stations: NowRow[];
  bron: string;
  bronvermelding: string;
}

function trimMeasurements(items: readonly Measurement[]): MRow[] {
  const out: MRow[] = [];
  for (const m of items) {
    const end = Date.parse(m.timestamp_measured);
    if (m.value === null || !Number.isFinite(m.value) || !Number.isFinite(end) || !CORE_SET.has(m.formula)) continue;
    out.push([m.station_number, m.formula, m.value, end]);
  }
  return out;
}

function trimLki(items: readonly LkiItem[]): LRow[] {
  const out: LRow[] = [];
  for (const m of items) {
    const end = Date.parse(m.timestamp_measured);
    if (m.station_number === undefined || m.value === null || !Number.isFinite(m.value) || !Number.isFinite(end)) continue;
    out.push([m.station_number, m.value, end]);
  }
  return out;
}

type Fetched = Effect.Effect<{ m: MRow[]; l: LRow[] }, UpstreamError | SourceUnavailable, Cache | StationServices>;

/** The two nationwide windows for the hour of `nowMs`. */
function windows(nowMs: number): Fetched {
  const hour = Math.floor(nowMs / HOUR_MS) * HOUR_MS;
  return Effect.gen(function* () {
    const cache = yield* Cache;
    const measurements = cache.cached(
      { source: SOURCE, key: "now:measurements", ttlSeconds: TTL_S, staleSeconds: STALE_S, valid: (v: MRow[]) => v.length > 0 },
      pages<Measurement>("/measurements", { start: utcParam(hour - MEASUREMENT_HOURS * HOUR_MS), end: utcParam(nowMs) }).pipe(Effect.map(trimMeasurements)),
    );
    const lki = cache.cached(
      { source: SOURCE, key: "now:lki", ttlSeconds: TTL_S, staleSeconds: STALE_S, valid: (v: LRow[]) => v.length > 0 },
      pages<LkiItem>("/lki", { start: utcParam(hour - LKI_HOURS * HOUR_MS), end: utcParam(nowMs) }).pipe(Effect.map(trimLki)),
    );
    const [m, l] = yield* Effect.all([measurements, lki], { concurrency: 2 });
    return { m, l };
  });
}

function groupBy<T>(rows: readonly T[], key: (r: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const r of rows) {
    const k = key(r);
    const list = out.get(k);
    if (list) list.push(r);
    else out.set(k, [r]);
  }
  return out;
}

interface Built {
  row: NowRow;
  lag: string[];
}

function buildRow(s: Station, afstandKm: number | null, mine: readonly MRow[], lki: readonly LRow[]): Built {
  const empty: NowRow = { nummer: s.nummer, naam: s.naam, afstandKm, tijd: null, lki: null, klasse: null, NO2: null, PM10: null, PM25: null, O3: null };
  if (mine.length === 0) return { row: empty, lag: [] };
  const tijd = Math.max(...mine.map((r) => r[3]));
  const row: NowRow = { ...empty, tijd: amsterdamIso(tijd) };
  const lag: string[] = [];
  for (const f of CORE) {
    const own = mine.filter((r) => r[1] === f);
    const at = own.find((r) => r[3] === tijd);
    if (at) row[f] = at[2];
    else if (own.length > 0 || s.stoffen.includes(f)) {
      const last = own.length > 0 ? Math.max(...own.map((r) => r[3])) : undefined;
      lag.push(`${s.nummer} ${f}: ${last === undefined ? "no value in the window" : `last ${amsterdamIso(last)}`}`);
    }
  }
  const sameHour = lki.find((r) => r[2] === tijd);
  const newest = lki.reduce<LRow | undefined>((best, r) => (best === undefined || r[2] > best[2] ? r : best), undefined);
  const used = sameHour ?? newest;
  if (used !== undefined) {
    // the LKI rule rounds up (the API's values are whole numbers anyway)
    row.lki = Math.ceil(used[1]);
    row.klasse = lkiKlasse(row.lki);
    if (used[2] !== tijd) lag.push(`${s.nummer} LKI: last ${amsterdamIso(used[2])}`);
  }
  return { row, lag };
}

type Pick = { s: Station; afstandKm: number | null };

/** The `n` nearest stations that have a value in the window (nearest first); none has: the nearest `n` anyway, with a note. */
function nearWithData(stations: readonly Station[], place: { lat: number; lon: number }, withData: ReadonlyMap<string, unknown>, n: number, notes: string[]): Pick[] {
  const all = nearest(stations, place, Number.POSITIVE_INFINITY, (s) => s, (s, afstandKm) => ({ s, afstandKm }));
  const have = all.filter((c) => withData.has(c.s.nummer));
  if (have.length === 0) notes.push("no station has a value in the last 3 hours; the nearest are listed without values");
  return (have.length > 0 ? have : all).slice(0, n);
}

const NEED_ONE = "Give stations (numbers or names, up to 5) or bij (a place or address), not both and not neither.";

export const nowLookup = Effect.fn("lucht.now")(function* (input: NowInput, seed?: Seed): Effect.fn.Return<NowResult, ToolInputError | UpstreamError | SourceUnavailable, StationServices> {
  const named = input.stations !== undefined && input.stations.length > 0 ? input.stations : undefined;
  if ((named === undefined) === (input.bij === undefined)) return yield* inputError(named === undefined ? "give stations or bij" : "give either stations or bij, not both", NEED_ONE);
  const index = yield* loadStations(seed);
  // resolve before the window requests: a wrong name must cost no upstream call
  const picked: Pick[] | undefined = named
    ? (yield* fromPure(() => [...new Map(named.map((n) => resolveStation(index, n)).map((s) => [s.nummer, s])).values()])).map((s) => ({ s, afstandKm: null as number | null }))
    : undefined;
  const place = input.bij === undefined ? undefined : yield* locate(PDOK_CALLER, input.bij);
  const nowMs = yield* Clock.currentTimeMillis;
  const { m, l } = yield* windows(nowMs);
  const byStation = groupBy(m, (r) => r[0]);
  const lkiByStation = groupBy(l, (r) => r[0]);

  const notities = [...index.notes];
  const chosen = picked ?? (place === undefined ? [] : nearWithData(index.stations, place, byStation, input.aantal, notities));
  const built = chosen.map(({ s, afstandKm }) => buildRow(s, afstandKm, byStation.get(s.nummer) ?? [], lkiByStation.get(s.nummer) ?? []));
  for (const b of built) if (b.row.tijd === null) notities.push(`${b.row.nummer} ${b.row.naam}: no value in the last 3 hours (station offline or not yet reported)`);
  const lag = built.flatMap((b) => b.lag);
  return {
    ...(place ? { bij: placeUsed(place) } : {}),
    eenheid: EENHEID,
    tijdNotitie: TIME_END_NOTE,
    lkiNotitie: LKI_NOTE,
    ongevalideerd: UNVALIDATED,
    ...(lag.length > 0 ? { achterstand: lag } : {}),
    ...(notities.length > 0 ? { notities } : {}),
    stations: built.map((b) => b.row),
    bron: STATION_URL,
    bronvermelding: ATTRIBUTION,
  };
});
