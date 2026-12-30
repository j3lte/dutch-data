/**
 * Where to download the laser points of the AHN for a point: links to the official files of one square kilometre, never
 * the files themselves (up to about 500 MB each).
 *
 * The files are on basisdata.nl, the download server that https://www.ahn.nl/dataroom links to. Their names follow from
 * the south-west corner of the square, as in the AHN's own tile viewer
 * (https://basisdata.nl/hwh-ahn/AUX/bladwijzer/index.html), which finds what exists with HEAD requests too. That viewer
 * also gives the licences. The years of AHN5 are those of its strips (AUX/omhullen/AHN5_omhullen_clip.gpkg: 2022-12-13 to
 * 2024-04-23). All read 2026-12-30.
 */
import { Effect, Result } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { UpstreamError, type SourceUnavailable } from "../../core/errors.ts";
import { Upstream, type RequestSpec } from "../../core/http/upstream.ts";
import { round } from "../../lib/numbers.ts";
import type { Punt } from "../shared/point.ts";
import { AHN_FILES, AHN_FILES_BREAKER, DAY_S, placeIn, SOURCE } from "./client.ts";
import type { BodemFn } from "./types.ts";

const FILES = "https://basisdata.nl/hwh-ahn";
/** A file that exists (Rotterdam): the control for the answer "not there". */
const KNOWN = "AHN5_KM/01_LAZ/AHN5_C_092000_436000.COPC.LAZ";
const TILE_M = 1000;
/** Closer to the edge of the square than this, a building can continue in the next one. */
const NEAR_EDGE_M = 50;
const AT_ONCE = 4;
const CC0 = "CC0 1.0";
const CC_BY = "CC BY 4.0";

const BRON = "Actueel Hoogtebestand Nederland (AHN), files of the download server that ahn.nl links to (basisdata.nl)";
const NOTE_USE =
  "LAZ with the laser points of one square kilometre, in RD (EPSG:28992) with heights in m NAP. The files are COPC: a program that reads COPC, such as PDAL (readers.copc with bounds), can fetch only a small area from the link.";
const NOTE_AHN6 = "AHN6 comes out in parts (flown in 2025, 2026 and 2027), so it is not there yet for every place.";
const NONE = "No AHN laser points for this square kilometre: at sea, outside the Netherlands, or not published.";

/** South-west corner of a square kilometre in RD metres. */
interface Tile {
  x: number;
  y: number;
}

interface AhnFile {
  versie: string;
  /** Years of the flights, from ahn.nl and the AHN's files with the flown strips. */
  gevlogen: string;
  licentie: string;
  path: (t: Tile) => string;
}

const pad = (n: number) => String(n).padStart(6, "0");
/** The usual name of a square: both numbers in six digits. */
const padded = (t: Tile) => `${pad(t.x)}_${pad(t.y)}`;

function perKm(n: number, gevlogen: string, licentie: string): AhnFile {
  return { versie: `AHN${n}`, gevlogen, licentie, path: (t) => `AHN${n}_KM/01_LAZ/AHN${n}_C_${padded(t)}.COPC.LAZ` };
}

/** Newest first. */
const AHN: readonly AhnFile[] = [
  // the files of 2026 leave out the leading zero of x
  { versie: "AHN6", gevlogen: "2026", licentie: CC_BY, path: (t) => `AHN6/01_LAZ/AHN6_2026_C_${t.x}_${pad(t.y)}.COPC.LAZ` },
  { versie: "AHN6", gevlogen: "2025", licentie: CC_BY, path: (t) => `AHN6/01_LAZ/AHN6_2025_C_${padded(t)}.COPC.LAZ` },
  perKm(5, "2022-2024", CC_BY),
  perKm(4, "2020-2022", CC0),
  perKm(3, "2014-2019", CC0),
  perKm(2, "2007-2012", CC0),
];

type Failure = UpstreamError | SourceUnavailable;

interface Head {
  bestaat: boolean;
  bytes?: number;
}

const spec = (path: string, allowStatus: readonly number[] = []): RequestSpec => ({
  source: SOURCE,
  url: `${FILES}/${path}`,
  method: "HEAD",
  headers: { "accept-encoding": "identity" },
  allowStatus,
  breakerKey: AHN_FILES_BREAKER,
  ...AHN_FILES,
});

const REFUSES = "the AHN download server (basisdata.nl) refuses a file that exists, so it cannot say which files there are: try again later";

const MOVED = "the file that shows whether the AHN download server (basisdata.nl) answers for real is gone, so a file that was not found may still exist";

/** Marks that the server refused the file that exists: for a minute no process asks it anything. */
const REFUSED = { source: SOURCE, key: "ahn:refused", ttlSeconds: 60, staleSeconds: 60 };

// "overloaded": a stored answer may stand in, and the wait is ours
const refusal = (status: number) => new UpstreamError({ source: SOURCE, status, message: REFUSES, url: `${FILES}/${KNOWN}`, reason: "overloaded" });

/**
 * The server redirects to its object storage, which answers 403 for a file that does not exist. A block or a rate limit
 * can be a 403 too, so "not there" only counts when a file that does exist is not refused right after it. `fresh`: an
 * earlier good answer says nothing about a refusal that began since; calls at the same time share one request.
 */
const checkNotRefused = Effect.fn("bodem.ahnControl")(function* (): Effect.fn.Return<void, Failure, Upstream | Cache> {
  const up = yield* Upstream;
  const cache = yield* Cache;
  const ask = Effect.scoped(Effect.map(up.request(spec(KNOWN, [403, 404])), (res) => res.status));
  const status = yield* cache.cached({ source: SOURCE, key: "ahn:control", ttlSeconds: 60, staleSeconds: 0, fresh: true }, ask);
  if (status === 200) return;
  // renamed or removed: no refusal, so the other files can still be asked for
  if (status === 404) return yield* new UpstreamError({ source: SOURCE, status, message: MOVED, url: `${FILES}/${KNOWN}`, reason: "status" });
  yield* cache.cached(REFUSED, Effect.succeed(status));
  return yield* refusal(status);
});

const requestHead = Effect.fn("bodem.requestAhnHead")(function* (path: string) {
  const up = yield* Upstream;
  const cache = yield* Cache;
  const refused = yield* cache.peek<number>(REFUSED);
  if (refused !== undefined) return yield* refusal(refused);
  const res = yield* up.request(spec(path, [403, 404]));
  if (res.status === 403 || res.status === 404) {
    yield* checkNotRefused();
    return { bestaat: false } satisfies Head;
  }
  const bytes = Number(res.headers["content-length"]);
  return (Number.isFinite(bytes) && bytes > 0 ? { bestaat: true, bytes } : { bestaat: true }) satisfies Head;
});

/** Cached for a day, an absent file too; a failure is not. */
const head = Effect.fn("bodem.ahnHead")(function* (path: string): Effect.fn.Return<Head, Failure, Upstream | Cache> {
  const cache = yield* Cache;
  return yield* cache.cached({ source: SOURCE, key: `ahn:head:${path}`, ttlSeconds: DAY_S }, Effect.scoped(requestHead(path)));
});

export interface CloudFile {
  versie: string;
  gevlogen: string;
  /** null when the server did not say. */
  grootteMB: number | null;
  licentie: string;
  link: string;
}

export interface CloudResult {
  locatie: string;
  punt: Punt;
  tegel: { naam: string; xVan: number; xTot: number; yVan: number; yTot: number };
  bestanden: CloudFile[];
  /** Versions without a file here. */
  nietGevonden?: string[];
  /** Files that could not be checked: not the same as absent. */
  fout?: string[];
  melding?: string;
  bron: string;
  opmerkingen?: string[];
}

/** The squares next to this one that the point almost lies in. */
function neighbours(at: Punt, t: Tile): string[] {
  const step = (offset: number) => (offset < NEAR_EDGE_M ? -TILE_M : offset >= TILE_M - NEAR_EDGE_M ? TILE_M : 0);
  const dx = step(at.x - t.x);
  const dy = step(at.y - t.y);
  const near: Tile[] = [];
  if (dx) near.push({ x: t.x + dx, y: t.y });
  if (dy) near.push({ x: t.x, y: t.y + dy });
  if (dx && dy) near.push({ x: t.x + dx, y: t.y + dy });
  return near.map(padded);
}

interface Read {
  file: AhnFile;
  path: string;
  result: Result.Result<Head, Failure>;
}

function found(reads: readonly Read[]): CloudFile[] {
  return reads.flatMap(({ file, path, result }) => {
    if (Result.isFailure(result) || !result.success.bestaat) return [];
    const { bytes } = result.success;
    return [{ versie: file.versie, gevlogen: file.gevlogen, grootteMB: bytes === undefined ? null : round(bytes / 1e6, 1), licentie: file.licentie, link: `${FILES}/${path}` }];
  });
}

/** Versions of which every file was checked and none exists. */
function absent(reads: readonly Read[]): string[] {
  const versions = [...new Set(reads.map((r) => r.file.versie))];
  return versions.filter((v) => reads.every((r) => r.file.versie !== v || (Result.isSuccess(r.result) && !r.result.success.bestaat)));
}

function failures(reads: readonly Read[]): string[] {
  return reads.flatMap(({ file, result }) => (Result.isFailure(result) ? [`${file.versie} (${file.gevlogen}): could not be checked: ${result.failure.message}`] : []));
}

export const pointCloud = Effect.fn("bodem.pointCloud")(function* (input: { locatie: string }): BodemFn<CloudResult> {
  const place = yield* placeIn(input.locatie);
  const at = place.precise;
  const tile: Tile = { x: Math.floor(at.x / TILE_M) * TILE_M, y: Math.floor(at.y / TILE_M) * TILE_M };
  const reads = yield* Effect.forEach(
    AHN,
    (file) => {
      const path = file.path(tile);
      return Effect.result(head(path)).pipe(Effect.map((result): Read => ({ file, path, result })));
    },
    { concurrency: AT_ONCE },
  );
  const first = reads[0]?.result;
  if (first && Result.isFailure(first) && reads.every((r) => Result.isFailure(r.result))) return yield* first.failure;
  const bestanden = found(reads);
  const none = absent(reads);
  const fout = failures(reads);
  const near = neighbours(at, tile);
  const notes = [
    ...place.notes,
    ...(bestanden.length ? [NOTE_USE] : []),
    ...(bestanden.length && none.includes("AHN6") ? [NOTE_AHN6] : []),
    ...(bestanden.length && near.length ? [`The point is less than ${NEAR_EDGE_M} m from the edge of the square: a building can continue in ${near.join(", ")}.`] : []),
  ];
  return {
    locatie: place.naam,
    punt: place.punt,
    tegel: { naam: padded(tile), xVan: tile.x, xTot: tile.x + TILE_M, yVan: tile.y, yTot: tile.y + TILE_M },
    bestanden,
    ...(none.length ? { nietGevonden: none } : {}),
    ...(fout.length ? { fout } : {}),
    ...(!bestanden.length && !fout.length ? { melding: NONE } : {}),
    bron: BRON,
    ...(notes.length ? { opmerkingen: notes } : {}),
  };
});
