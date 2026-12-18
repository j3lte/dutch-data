/**
 * FIS dataservice 1.4 (vaarweginformatie.nl): fairways, bridges, locks, chambers, berths and operating times, for any
 * source (caller passes its source id and breaker key). Quirks (probe 2026-12-18): no server-side filter, bbox or
 * gzip, no ETag; every list sits under the current `GeoGeneration`, an old one answers 410; `count` is capped at 500
 * without a word, so page on `offset` until `TotalCount`. So each list is fetched once per generation, projected to the
 * fields we use, cached (a projected bridge list is ~1 MB instead of 3.4 MB) and filtered here.
 */
import { Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { type SourceUnavailable, UpstreamError } from "../../core/errors.ts";
import { Upstream } from "../../core/http/upstream.ts";
import { Memo } from "../../core/memo.ts";
import { parseWkt, representativePoint } from "../../lib/geo.ts";

export const FIS = "https://www.vaarweginformatie.nl/wfswms/dataservice/1.4";

export interface FisCaller {
  source: string;
  breakerKey: string;
}

export type FisType = "bridge" | "lock" | "chamber" | "berth";

export interface FisObject {
  id: number;
  naam: string;
  soort: FisType;
  vaarwegId: number | null;
  plaats: string | null;
  lat: number | null;
  lon: number | null;
  kanOpenen: boolean | null;
  afstandBediend: boolean | null;
  telefoon: string | null;
  bedieningstijdenId: number | null;
  parentId: number | null;
  routeKm: number | null;
}

/** Opening hours as "HH:MM-HH:MM"; "geen bediening" for FIS's `Recommendation: "GEEN"`. */
export interface Seizoen {
  vanaf: string;
  ma?: string[];
  di?: string[];
  wo?: string[];
  do?: string[];
  vr?: string[];
  za?: string[];
  zo?: string[];
  feestdag?: string[];
}

export interface Bediening {
  naam: string;
  seizoenen: Seizoen[];
  feestdagen: { dag: string; tijden: string[] }[];
  uitzonderingen: { datum: string; tijden: string[] }[];
}

type FisErr = UpstreamError | SourceUnavailable;
type Raw = Record<string, unknown>;
interface Page {
  TotalCount?: number;
  Result?: Raw[];
}

const PAGE = 500;
const MAX_PAGES = 40;
const GEN_MS = 10 * 60_000;
const LIST_MS = 60 * 60_000;
const WEEK_S = 7 * 86_400;

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

function bool(v: unknown): boolean | null {
  return typeof v === "boolean" ? v : null;
}

/** WKT is lon lat; a lock or chamber is a polygon, a fairway a line: take a point on it. */
function point(wkt: unknown): { lat: number | null; lon: number | null } {
  const g = typeof wkt === "string" ? parseWkt(wkt) : null;
  const p = g ? representativePoint(g) : null;
  return p ? { lon: p[0], lat: p[1] } : { lat: null, lon: null };
}

function project(r: Raw, soort: FisType): FisObject | null {
  const id = num(r.Id);
  if (id === null) return null;
  return {
    id,
    naam: str(r.Name) ?? "",
    soort,
    vaarwegId: num(r.FairwayId),
    plaats: str(r.City),
    ...point(r.Geometry),
    kanOpenen: bool(r.CanOpen),
    afstandBediend: bool(r.IsRemoteControlled),
    telefoon: str(r.PhoneNumber),
    bedieningstijdenId: num(r.OperatingTimesId),
    parentId: num(r.ParentId),
    routeKm: num(r.RouteKmBegin),
  };
}

const fetchGeneration = Effect.fn("shared.fis.fetchGeneration")(function* (c: FisCaller): Effect.fn.Return<number, FisErr, Upstream> {
  const url = `${FIS}/geogeneration`;
  const r = yield* (yield* Upstream).json<{ GeoGeneration?: unknown }>({ source: c.source, url, breakerKey: c.breakerKey, throttle: { key: c.breakerKey, perSecond: 2 } });
  const gen = num(r.GeoGeneration);
  if (gen === null) return yield* new UpstreamError({ source: c.source, status: 200, message: "FIS geogeneration: no GeoGeneration in the answer", url, reason: "status" });
  return gen;
});

const page = Effect.fn("shared.fis.page")(function* (c: FisCaller, gen: number, type: string, offset: number): Effect.fn.Return<Page, FisErr, Upstream> {
  const url = `${FIS}/${gen}/${type}?count=${PAGE}&offset=${offset}`;
  return yield* (yield* Upstream).json<Page>({ source: c.source, url, timeoutMs: 60_000, breakerKey: c.breakerKey, throttle: { key: c.breakerKey, perSecond: 2 } });
});

/** Every record of a type: first page says the total, the rest follow one at a time (FIS is slow, throttled). */
const allRecords = Effect.fn("shared.fis.all")(function* (c: FisCaller, gen: number, type: string): Effect.fn.Return<Raw[], FisErr, Upstream> {
  const first = yield* page(c, gen, type, 0);
  const out = [...(first.Result ?? [])];
  const total = Math.min(num(first.TotalCount) ?? out.length, MAX_PAGES * PAGE);
  for (let offset = PAGE; offset < total; offset += PAGE) {
    const p = yield* page(c, gen, type, offset);
    if (!p.Result?.length) break;
    out.push(...p.Result);
  }
  return out;
});

function isGone(e: FisErr): boolean {
  return e._tag === "UpstreamError" && e.status === 410;
}

/**
 * A projected list for the current generation, memoised per process and cached per generation. A 410 means the
 * generation moved on between our two requests: ask again and retry once.
 */
const generational = Effect.fn("shared.fis.generational")(function* <A>(c: FisCaller, name: string, build: (raw: Raw[]) => A, type: string) {
  const memo = yield* Memo;
  const cache = yield* Cache;
  const load = (gen: number) =>
    memo.get(`fis:${c.source}:${gen}:${name}`, LIST_MS, cache.cached({ source: c.source, key: `fis:${gen}:${name}`, ttlSeconds: WEEK_S }, Effect.map(allRecords(c, gen, type), build)));
  const gen = yield* memo.get(`fis:${c.source}:generation`, GEN_MS, fetchGeneration(c));
  return yield* load(gen).pipe(Effect.catchIf(isGone, () => Effect.flatMap(fetchGeneration(c), load)));
});

export const fisList = Effect.fn("shared.fis.list")(function* (c: FisCaller, type: FisType): Effect.fn.Return<FisObject[], FisErr, Upstream | Cache | Memo> {
  return yield* generational(c, type, (raw) => raw.flatMap((r) => project(r, type) ?? []), type);
});

export const fairwayNames = Effect.fn("shared.fis.fairways")(function* (c: FisCaller): Effect.fn.Return<Map<number, string>, FisErr, Upstream | Cache | Memo> {
  const pairs = yield* generational(c, "fairway-names", (raw) => raw.flatMap((r) => (num(r.Id) === null ? [] : [[num(r.Id), str(r.Name) ?? ""] as [number, string]])), "fairway");
  return new Map(pairs);
});

const DAYS: [string, keyof Seizoen][] = [
  ["Mon", "ma"],
  ["Tue", "di"],
  ["Wed", "wo"],
  ["Thu", "do"],
  ["Fri", "vr"],
  ["Sat", "za"],
  ["Sun", "zo"],
  ["Holiday", "feestdag"],
];

function times(v: unknown): string[] {
  const list = (v as { OperatingTimes?: Raw[] } | undefined)?.OperatingTimes;
  if (!Array.isArray(list)) return [];
  return list.map((t) => (t.Recommendation === "GEEN" ? "geen bediening" : `${str(t.FromTime) ?? "?"}-${str(t.ToTime) ?? "?"}`));
}

/** "--01-05" → "01-05" */
function monthDay(v: unknown): string {
  return (str(v) ?? "").replace(/^--/, "");
}

function season(s: Raw): Seizoen {
  const out: Seizoen = { vanaf: monthDay(s.From) };
  for (const [key, nl] of DAYS) if (s[key] !== undefined) (out as unknown as Record<string, string[]>)[nl] = times(s[key]);
  return out;
}

function list(v: unknown): Raw[] {
  return Array.isArray(v) ? (v as Raw[]) : [];
}

function bediening(r: Raw): [number, Bediening] | null {
  const id = num(r.Id);
  if (id === null) return null;
  return [
    id,
    {
      naam: str(r.Name) ?? "",
      seizoenen: list(r.NormalSchedules).map(season),
      feestdagen: list(r.HolidaySchedules).map((h) => ({ dag: str(h.Holiday) ?? "?", tijden: times(h) })),
      uitzonderingen: list(r.ExceptionSchedules).map((e) => ({ datum: monthDay(e.ValidOnDay), tijden: times(e) })),
    },
  ];
}

/** Operating times by id (the whole list is 2 pages, 7 MB raw; kept compact per generation). */
export const operatingTimes = Effect.fn("shared.fis.operatingTimes")(function* (c: FisCaller, ids: readonly number[]): Effect.fn.Return<Map<number, Bediening>, FisErr, Upstream | Cache | Memo> {
  if (ids.length === 0) return new Map();
  const all = yield* generational(c, "operatingtimes", (raw) => raw.flatMap((r) => {
    const b = bediening(r);
    return b ? [b] : [];
  }), "operatingtimes");
  const wanted = new Set(ids);
  return new Map(all.filter(([id]) => wanted.has(id)));
});
