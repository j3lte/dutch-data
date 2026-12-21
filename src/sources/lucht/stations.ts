/**
 * The Luchtmeetnet station index: the committed seed (number, name, coordinates, type, municipality, stoffen; made by
 * scripts/lucht-stations.ts) joined with the live list (5 pages of number + name). Coordinates need one
 * `/stations/{n}` call per station, and 103 of them would blow the network limit of 100 requests per 5 minutes, so
 * only numbers the seed does not know are looked up (at most 5 per call; the rest stay without coordinates and are
 * reported). Seed numbers missing from the live list are decommissioned and dropped. When the live list fails the seed
 * alone answers, with a note.
 */
import { Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { inputError, ToolInputError, type SourceUnavailable, type UpstreamError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { Memo } from "../../core/memo.ts";
import { closest, fold } from "../../lib/closest.ts";
import { nearest } from "../../lib/geo.ts";
import { normFormula } from "./components.ts";
import { get, pages, SOURCE, type StationDetail, type StationListItem } from "./client.ts";
import seedJson from "./stations-seed.json" with { type: "json" };

const WEEK_S = 7 * 86_400;
const MONTH_S = 30 * 86_400;
/** Detail calls per invocation for stations the seed lacks; the network limit leaves little room beyond this. */
export const MAX_DETAIL_CALLS = 5;
const MEMO_TTL_MS = 3_600_000;
const MAX_CANDIDATES = 10;

export interface SeedStation {
  number: string;
  location: string;
  lat: number | null;
  lon: number | null;
  type: string | null;
  gemeente: string | null;
  organisatie: string | null;
  components: string[];
}

export interface Seed {
  checked: string;
  stations: SeedStation[];
}

export type StationType = "verkeer" | "stad" | "regionaal" | "industrie" | "overig";

export interface Station {
  nummer: string;
  naam: string;
  gemeente: string | null;
  type: StationType;
  organisatie: string | null;
  lat: number | null;
  lon: number | null;
  /** Formulas the station measures, without the index "LKI". */
  stoffen: string[];
}

export interface StationIndex {
  stations: Station[];
  byNumber: Map<string, Station>;
  /** Folded name and municipality per station number, built once for `findStations`. */
  keys: Map<string, { naam: string; gemeente: string }>;
  notes: string[];
}

export type StationServices = Upstream | Cache | Memo;
type StationErrors = UpstreamError | SourceUnavailable;

const SEED: Seed = seedJson;

/** The API's English station type (folded) → Dutch (seen: Traffic, Municipal, Regional, Industrial, Other). Anything else is "overig". */
const TYPES: Readonly<Record<string, StationType>> = {
  traffic: "verkeer",
  urban: "stad",
  city: "stad",
  municipal: "stad",
  backgroundurban: "stad",
  regional: "regionaal",
  backgroundregional: "regionaal",
  industrial: "industrie",
  industry: "industrie",
};

export function stationType(raw: string | null | undefined): StationType {
  return (raw ? TYPES[fold(raw)] : undefined) ?? "overig";
}

/** The seed spells formulas as the API does ("PM2.5", "BCwb", "UFP"); the tools use one spelling (PM25, BCWB, PS). */
function stoffenOf(components: readonly string[] | null | undefined): string[] {
  const out = new Set((components ?? []).map((c) => normFormula(c) ?? c));
  out.delete("LKI");
  return [...out];
}

function fromSeed(s: SeedStation): Station {
  return { nummer: s.number, naam: s.location, gemeente: s.gemeente, type: stationType(s.type), organisatie: s.organisatie, lat: s.lat, lon: s.lon, stoffen: stoffenOf(s.components) };
}

function fromDetail(item: StationListItem, d: StationDetail): Station {
  const [lon, lat] = d.geometry?.coordinates ?? [];
  return {
    nummer: item.number,
    naam: d.location ?? item.location,
    gemeente: d.municipality ?? null,
    type: stationType(d.type),
    organisatie: d.organisation ?? null,
    lat: lat ?? null,
    lon: lon ?? null,
    stoffen: stoffenOf(d.components),
  };
}

function bare(item: StationListItem): Station {
  return { nummer: item.number, naam: item.location, gemeente: null, type: "overig", organisatie: null, lat: null, lon: null, stoffen: [] };
}

function makeIndex(stations: Station[], notes: string[]): StationIndex {
  const sorted = [...stations].sort((a, b) => a.nummer.localeCompare(b.nummer));
  const keys = new Map(sorted.map((s) => [s.nummer, { naam: fold(s.naam), gemeente: fold(s.gemeente ?? "") }]));
  return { stations: sorted, byNumber: new Map(sorted.map((s) => [s.nummer, s])), keys, notes };
}

/** The seed alone: its checked date tells how old it is. */
function seedIndex(seed: Seed, why: string): StationIndex {
  return makeIndex(seed.stations.map(fromSeed), [`${why}; using the stations list of ${seed.checked}`]);
}

const detail = Effect.fn("lucht.stationDetail")(function* (item: StationListItem): Effect.fn.Return<Station, StationErrors, Upstream> {
  const d = yield* get<{ data: StationDetail }>(`/stations/${item.number}`, {}, { cache: { key: `station:${item.number}`, ttlSeconds: MONTH_S, valid: (v) => v.data !== undefined } });
  return fromDetail(item, d.data);
});

/** New numbers: the first MAX_DETAIL_CALLS get their detail, the others (and failed ones) stay bare, with a note. */
const addNew = Effect.fn("lucht.addNewStations")(function* (fresh: StationListItem[]): Effect.fn.Return<{ stations: Station[]; notes: string[] }, never, Upstream> {
  const look = fresh.slice(0, MAX_DETAIL_CALLS);
  const rest = fresh.slice(MAX_DETAIL_CALLS);
  const looked = yield* Effect.forEach(look, (item) => detail(item).pipe(Effect.catch(() => Effect.succeed(undefined))), { concurrency: 2 });
  const stations: Station[] = [];
  const bareNumbers = new Set(rest.map((r) => r.number));
  look.forEach((item, i) => {
    const s = looked[i];
    if (s) stations.push(s);
    else bareNumbers.add(item.number);
  });
  stations.push(...fresh.filter((f) => bareNumbers.has(f.number)).map(bare));
  const notes = bareNumbers.size === 0 ? [] : [`stations ${[...bareNumbers].join(", ")} are new and have no coordinates or stoffen yet (looked up in a later call)`];
  return { stations, notes };
});

const joinWithList = Effect.fn("lucht.joinStations")(function* (seed: Seed, list: StationListItem[]): Effect.fn.Return<StationIndex, never, Upstream> {
  const known = new Map(seed.stations.map((s) => [s.number, s]));
  const kept = list.flatMap((item) => {
    const s = known.get(item.number);
    return s ? [fromSeed(s)] : [];
  });
  const added = yield* addNew(list.filter((item) => !known.has(item.number)));
  return makeIndex([...kept, ...added.stations], added.notes);
});

const build = Effect.fn("lucht.buildStations")(function* (seed: Seed): Effect.fn.Return<StationIndex, never, Upstream | Cache> {
  const cache = yield* Cache;
  const list = yield* cache
    .cached({ source: SOURCE, key: "stations:list", ttlSeconds: WEEK_S, staleSeconds: 30 * 86_400, valid: (l: StationListItem[]) => l.length > 0 }, pages<StationListItem>("/stations"))
    .pipe(Effect.catch((e) => Effect.succeed(e)));
  if (!Array.isArray(list)) return seedIndex(seed, `the live station list is unavailable (${list._tag === "UpstreamError" ? list.message : "source unavailable"})`);
  // an empty list is no list (the cache refuses to store it too): never an empty index
  if (list.length === 0) return seedIndex(seed, "the live station list came back empty");
  return yield* joinWithList(seed, list);
});

/** The station index; kept in memory for an hour per process. `seed` is for tests. */
export const loadStations = Effect.fn("lucht.loadStations")(function* (seed: Seed = SEED): Effect.fn.Return<StationIndex, never, StationServices> {
  const memo = yield* Memo;
  return yield* memo.get("lucht:stations", MEMO_TTL_MS, build(seed));
});

/** An exact station number (any case), else every station whose name or municipality contains `query` (folded). */
export function findStations(index: StationIndex, query: string): Station[] {
  const q = query.trim();
  const exact = index.stations.find((s) => s.nummer.toLowerCase() === q.toLowerCase());
  if (exact) return [exact];
  const needle = fold(q);
  if (needle === "") return [];
  return index.stations.filter((s) => {
    const k = index.keys.get(s.nummer);
    return k !== undefined && (k.naam.includes(needle) || k.gemeente.includes(needle));
  });
}

export interface NearStation {
  station: Station;
  afstandKm: number;
}

/** The `n` stations nearest to `point` (those passing `filter`), nearest first; stations without coordinates are skipped. */
export function nearestStations(index: StationIndex, point: { lat: number; lon: number }, n: number, filter?: (s: Station) => boolean): NearStation[] {
  const rows = filter ? index.stations.filter(filter) : index.stations;
  return nearest(rows, point, Number.POSITIVE_INFINITY, (s) => s, (station, afstandKm) => ({ station, afstandKm })).slice(0, n);
}

export function stationLabel(s: Station): string {
  return `${s.nummer} ${s.naam}${s.gemeente ? ` (${s.gemeente})` : ""}`;
}

function candidateList(found: Station[]): string {
  const shown = found.slice(0, MAX_CANDIDATES).map(stationLabel).join("; ");
  return found.length > MAX_CANDIDATES ? `${shown}; and ${found.length - MAX_CANDIDATES} more` : shown;
}

function unknownStation(index: StationIndex, input: string): ToolInputError {
  const labels = new Map<string, Station>();
  for (const s of index.stations) {
    labels.set(s.naam, s);
    labels.set(s.nummer, s);
    // a typo is usually in one word of "Amsterdam-Vondelpark", which the whole name is too long to match
    for (const word of s.naam.split(/[^\p{L}\p{N}]+/u)) if (word.length >= 4 && !labels.has(word)) labels.set(word, s);
  }
  const near = [...new Set(closest(input, [...labels.keys()], { max: 3 }).flatMap((k) => (labels.has(k) ? [stationLabel(labels.get(k) as Station)] : [])))];
  const hint = near.length > 0 ? `Did you mean ${near.join(" or ")}?` : "Use lucht_stations to find a station by name, gemeente or place.";
  return inputError(`no station matches "${input}"`, hint);
}

/** One station for a number or name; throws a ToolInputError that lists the candidates when it is ambiguous or unknown. */
export function resolveStation(index: StationIndex, input: string): Station {
  const found = findStations(index, input);
  const [one] = found;
  if (found.length === 1 && one) return one;
  if (found.length === 0) throw unknownStation(index, input);
  throw inputError(`"${input}" matches ${found.length} stations`, `Pick one by number: ${candidateList(found)}.`);
}
