/**
 * kiesraad_polling_stations. The per-station votes are one ZIP per election on data.overheid.nl (publisher
 * Kiesraad, CC0): research data, not the official result. It is downloaded only for this tool, one election at a
 * time, reduced (station-file.ts) and kept 30 days; the CSV (10-41 MB) is never stored.
 */
import { Effect, Semaphore } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { inputError, UpstreamError, type ToolInputError, fromPure } from "../../core/errors.ts";
import { Upstream } from "../../core/http/upstream.ts";
import { Memo } from "../../core/memo.ts";
import { closest, fold } from "../../lib/closest.ts";
import { share } from "../../lib/numbers.ts";
import { csvPlaces, notInElection } from "./area.ts";
import { fetchCsv, request, SOURCE, STALE_S, type KiesraadError, type KiesraadFn, type KiesraadServices } from "./client.ts";
import { ELECTIONS, resolveElection, SOORT_NAMES, STATION_CODES, stationsAvailable, type Election, type Resolved, type Soort } from "./elections.ts";
import { matchLists } from "./parties.ts";
import { doubleNote, indexPlaces, pickGemeente } from "./regions.ts";
import { head, ran, type Head } from "./results.ts";
import { CREDIT, listNotes } from "./shape.ts";
import { readStationZip, type StationFile, type StationGemeente, type StationGroep, type Stembureau } from "./station-file.ts";

export interface StationsInput {
  verkiezing?: string | undefined;
  gemeente: string;
  partij?: string | undefined;
  zoek?: string | undefined;
  minStemmen: number;
  volgorde: "hoog" | "laag";
  top: number;
}

const CATALOG = "https://data.overheid.nl/data/api/3/action/package_search?fq=authority:*Kiesraad&rows=200";
const CKAN_KEY = `${SOURCE}-ckan`;
const MAX_ZIP = 8 * 1024 * 1024;
const FILE_TTL_S = 30 * 86_400;
/** Lists with a column of their own; the rest is added up as "overig". */
const COLUMNS = 8;
/** Below this a percentage swings on a handful of votes. */
const SMALL = 200;

interface Dataset {
  title: string;
  name: string;
  zips: string[];
}

interface CkanResult {
  success?: boolean;
  result?: { results?: { title?: string; name?: string; resources?: { name?: string; url?: string }[] }[] };
}

function dataset(raw: { title?: string; name?: string; resources?: { name?: string; url?: string }[] }): Dataset {
  const zips = (raw.resources ?? []).filter((r) => /csv/i.test(r.name ?? "") && /\.zip$/i.test(r.url ?? "")).map((r) => r.url as string);
  return { title: raw.title ?? "", name: raw.name ?? "", zips };
}

const catalog = Effect.fn("kiesraad.catalog")(function* () {
  const up = yield* Upstream;
  const cache = yield* Cache;
  const fetch = Effect.gen(function* () {
    const raw = yield* up.json<CkanResult>({ ...request(CATALOG), breakerKey: CKAN_KEY });
    const found = raw.result?.results;
    if (!found) return yield* new UpstreamError({ source: SOURCE, status: 0, message: "unexpected catalogue answer", url: CATALOG, reason: "refused" });
    return found.map(dataset);
  });
  return yield* cache.cached({ source: SOURCE, key: CATALOG, ttlSeconds: 86_400, staleSeconds: STALE_S }, fetch);
});

/** "Verkiezingsuitslagen Waterschappen 2023", "Verkiezingsuitslag Tweede Kamer 2025". */
function datasetOf(all: readonly Dataset[], election: Election): Dataset | undefined {
  const soort = fold(SOORT_NAMES[election.soort]);
  const year = election.datum.slice(0, 4);
  return all.find((d) => d.zips.length > 0 && fold(d.title).startsWith("verkiezingsuitslag") && fold(d.title).includes(soort) && d.title.includes(year));
}

function unreadable(url: string, message: string): UpstreamError {
  return new UpstreamError({ source: SOURCE, status: 0, message, url, reason: "refused" });
}

const download = Effect.fn("kiesraad.stationFile")(function* (url: string, election: Election): KiesraadFn<StationFile> {
  const up = yield* Upstream;
  const zip = yield* up.bytes({ ...request(url), breakerKey: CKAN_KEY, maxBytes: MAX_ZIP, timeoutMs: 60_000 });
  return yield* readStationZip(zip).pipe(
    // a ZIP with other formats only (OSV XML)
    Effect.mapError((e) => ("reason" in e && e.reason === "not-found" ? noFile(election) : unreadable(url, e.message))),
  );
});

/** One station file at a time per process: unpacking and reducing one costs tens of MB. */
const oneAtATime = Effect.fn("kiesraad.stationLock")(function* <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.fn.Return<A, E, R | Memo> {
  const memo = yield* Memo;
  const lock = yield* memo.get(`${SOURCE}:station-lock`, Number.POSITIVE_INFINITY, Semaphore.make(1));
  return yield* Semaphore.withPermit(lock)(effect);
});

function noFile(election: Election): ToolInputError {
  return inputError(`no polling-station file for ${election.code}`, `Elections with one: ${STATION_CODES.join(", ")}.`);
}

/** A general election of the same soort that year: the dataset of that year is its file, not this code's. */
function taken(election: Election): boolean {
  return ELECTIONS.some((e) => e.soort === election.soort && e.subtype === null && e.datum.slice(0, 4) === election.datum.slice(0, 4));
}

/** An election with a file, of the soort asked for; one newer than the list is tried. */
function stationElection(input: string | undefined): Resolved {
  const r = resolveElection(input ?? STATION_CODES.find((c) => c.startsWith("TK")));
  if (stationsAvailable(r.election.code)) return r;
  // a soort without a year means the newest one that has a file
  const soortOnly = input !== undefined && !/\d/.test(input);
  const newest = STATION_CODES.find((c) => c.startsWith(r.election.soort));
  if (soortOnly && newest !== undefined) return { election: ELECTIONS.find((e) => e.code === newest) as Election, andere: [], live: false };
  if (!r.live || newest === undefined || taken(r.election)) throw noFile(r.election);
  return r;
}

const fileOf = Effect.fn("kiesraad.fileOf")(function* (election: Election): Effect.fn.Return<{ file: StationFile; url: string }, KiesraadError, KiesraadServices | Memo> {
  const cache = yield* Cache;
  const found = datasetOf(yield* catalog(), election);
  if (!found) return yield* noFile(election);
  const url = found.zips[0] as string;
  if (!url.startsWith("https://data.overheid.nl/")) return yield* unreadable(url, "the catalogue points outside data.overheid.nl");
  const file = yield* cache.cached({ source: SOURCE, key: `stations:${election.code}`, ttlSeconds: FILE_TTL_S, staleSeconds: STALE_S }, oneAtATime(download(url, election)));
  return { file, url: `https://data.overheid.nl/dataset/${found.name}` };
});

interface Found {
  code: string;
  naam: string;
}

type FileFn<A> = Effect.fn.Return<A, KiesraadError, KiesraadServices | Memo>;

/** Bonaire, Saba and Sint Eustatius are in the station files, not in the per-gemeente export. */
const inFile = Effect.fn("kiesraad.stationBody")(function* (election: Election, input: string): FileFn<Found> {
  const { file } = yield* fileOf(election);
  const places = indexPlaces(Object.entries(file).map(([code, g]) => ({ code: `GM${code}`, naam: g.naam })));
  const hit = yield* fromPure(() => pickGemeente(input, places));
  return hit ?? (yield* inputError(`"${input}" is not in the station file of ${election.code}`, "kiesraad_results with openbaarLichaam has its result."));
});

/** The gemeente by the election's own names and codes, which the small export has: asked before the big file. */
const gemeenteOf = Effect.fn("kiesraad.stationGemeente")(function* (election: Election, input: string): FileFn<Found> {
  if (/bonaire|saba|eustatius|^(?:gm)?900\d$/i.test(input)) return yield* inFile(election, input);
  const csv = yield* fetchCsv(election);
  const hit = yield* fromPure(() => pickGemeente(input, csvPlaces(csv)));
  if (hit) return { code: hit.code, naam: hit.naam };
  return yield* notInElection(input, election, csv.map((g) => g.naam));
});

/** Several files leave gemeenten out (TK2017 even Amsterdam and Rotterdam), though they voted. */
function fileEntry(file: StationFile, found: Found, election: Election): StationGemeente {
  const entry = file[found.code.slice(2)];
  if (entry) return entry;
  throw inputError(
    `the station file of ${election.code} does not contain ${found.naam} (${found.code})`,
    "The gemeente took part; the Kiesraad's file leaves it out. kiesraad_results has its total.",
  );
}

/** As the file writes them ("HunzeenAas") → as people do. */
const WATERSCHAPPEN = new Map(
  [
    "Aa en Maas", "Amstel, Gooi en Vecht", "Brabantse Delta", "De Dommel", "De Stichtse Rijnlanden", "Delfland", "Drents Overijsselse Delta",
    "Fryslân", "Hollands Noorderkwartier", "Hollandse Delta", "Hunze en Aa's", "Limburg", "Noorderzijlvest", "Rijn en IJssel", "Rijnland",
    "Rivierenland", "Scheldestromen", "Schieland en de Krimpenerwaard", "Vallei en Veluwe", "Vechtstromen", "Zuiderzeeland",
  ].map((n) => [fold(n), n]),
);

function waterschapName(raw: string): string {
  const name = raw.replace(/^AB\d{4}_/, "");
  return WATERSCHAPPEN.get(fold(name)) ?? name;
}

interface Station {
  groep: StationGroep;
  station: Stembureau;
  geldig: number;
}

function stationsOf(g: StationGemeente): Station[] {
  return g.groepen.flatMap((groep) => groep.stembureaus.map((station) => ({ groep, station, geldig: station.stemmen.reduce((a, b) => a + b, 0) })));
}

function searched(all: Station[], zoek: string | undefined): Station[] {
  if (zoek === undefined) return all;
  const needle = fold(zoek);
  return all.filter(({ station }) => fold(station.naam).includes(needle) || fold(station.postcode ?? "").includes(needle));
}

type Row = Record<string, string | number | null>;

function base({ groep, station, geldig }: Station): Row {
  return {
    stembureau: station.code,
    naam: station.naam,
    postcode: station.postcode,
    ...(groep.waterschap === null ? {} : { waterschap: waterschapName(groep.waterschap) }),
    stemmen: geldig,
  };
}

/** Votes per list over the gemeente, biggest first. */
function totals(g: StationGemeente): [string, number][] {
  const out = new Map<string, number>();
  for (const groep of g.groepen) {
    for (const s of groep.stembureaus) {
      groep.lijsten.forEach((naam, i) => out.set(naam, (out.get(naam) ?? 0) + (s.stemmen[i] ?? 0)));
    }
  }
  return [...out].sort((a, b) => b[1] - a[1]);
}

/** Each station with a column per big list. */
function voteRows(stations: Station[], lists: readonly string[], top: number): Row[] {
  const shown = new Set(lists);
  const indexes = new Map<StationGroep, Map<string, number>>();
  function indexOf(groep: StationGroep): Map<string, number> {
    let map = indexes.get(groep);
    if (!map) indexes.set(groep, (map = new Map(groep.lijsten.map((n, i) => [n, i]))));
    return map;
  }
  return stations
    .sort((a, b) => b.geldig - a.geldig)
    .slice(0, top)
    .map((s) => {
      const row = base(s);
      const index = indexOf(s.groep);
      for (const list of lists) row[list] = s.station.stemmen[index.get(list) ?? -1] ?? 0;
      row.overig = s.groep.lijsten.reduce((sum, name, i) => (shown.has(name) ? sum : sum + (s.station.stemmen[i] ?? 0)), 0);
      return row;
    });
}

/** Stations by the share of one party. */
function partyRows(stations: Station[], names: ReadonlySet<string>, input: StationsInput): Row[] {
  const sign = input.volgorde === "hoog" ? -1 : 1;
  return stations
    .filter((s) => s.geldig >= input.minStemmen && s.geldig > 0)
    .flatMap((s) =>
      s.groep.lijsten.flatMap((lijst, i) => {
        if (!names.has(lijst)) return [];
        const votes = s.station.stemmen[i] ?? 0;
        return [{ ...base(s), lijst, lijstStemmen: votes, procent: share(votes, s.geldig, 2) }];
      }),
    )
    .sort((a, b) => sign * ((a.procent ?? 0) - (b.procent ?? 0)))
    .slice(0, input.top);
}

export interface StationsOutput extends Head {
  gemeente: { naam: string; code: string };
  aantalStembureaus: number;
  gevonden?: number;
  lijsten?: string[];
  stembureaus: Row[];
  toelichting: string[];
  url: string;
  bron: string;
}

const RESEARCH = "Research data per polling station from data.overheid.nl, not the official result; stemmen = votes for lists. A station code is not unique: cite it with the name.";

function output(r: Resolved, found: Found, all: Station[], rows: Row[], url: string, extra: Partial<StationsOutput>, notes: string[]): StationsOutput {
  if (rows.some((row) => Number(row.stemmen) < SMALL)) notes.push(`Stations with under ${SMALL} votes: percentages swing on a few votes.`);
  return {
    ...head(r),
    gemeente: { naam: found.naam, code: found.code },
    aantalStembureaus: all.length,
    ...extra,
    stembureaus: rows,
    toelichting: [RESEARCH, ...notes],
    url,
    bron: CREDIT,
  };
}

function shaped(r: Resolved, found: Found, gemeente: StationGemeente, url: string, input: StationsInput): StationsOutput {
  const all = stationsOf(gemeente);
  const stations = searched(all, input.zoek);
  if (stations.length === 0) throw inputError(`no polling station matches "${input.zoek}"`, `Some names: ${all.slice(0, 15).map((s) => s.station.naam).join("; ")}.`);
  const extra = input.zoek === undefined ? {} : { gevonden: stations.length };
  const lists = totals(gemeente).map(([naam]) => naam);
  if (input.partij === undefined) {
    const shown = lists.slice(0, COLUMNS);
    return output(r, found, all, voteRows(stations, shown, input.top), url, extra, [`Columns: the ${shown.length} biggest lists in the gemeente, the rest as overig.`, ...listNotes(r.election, shown, { national: false })]);
  }
  const names = matchLists(input.partij, lists);
  if (names.length === 0) throw inputError(`no list "${input.partij}" in ${found.naam}`, ran(input.partij, lists));
  const rows = partyRows(stations, new Set(names), input);
  return output(r, found, all, rows, url, { ...extra, lijsten: names }, [`Sorted on share; stations with fewer than ${input.minStemmen} votes left out.`, ...listNotes(r.election, names, { national: false, asked: true })]);
}

export const stations = Effect.fn("kiesraad.stations")(function* (input: StationsInput): Effect.fn.Return<StationsOutput, KiesraadError, KiesraadServices | Memo> {
  const r = yield* fromPure(() => stationElection(input.verkiezing));
  const found = yield* gemeenteOf(r.election, input.gemeente);
  const { file, url } = yield* fileOf(r.election);
  const out = yield* fromPure(() => shaped(r, found, fileEntry(file, found, r.election), url, input));
  out.toelichting.push(...doubleNote(input.gemeente, found.code, Number(r.election.datum.slice(0, 4))));
  return out;
});
