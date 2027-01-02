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
import { countIn } from "../../core/http/count.ts";
import { Upstream } from "../../core/http/upstream.ts";
import { Memo } from "../../core/memo.ts";
import { parseWkt, representativePoint } from "../../lib/geo.ts";
import { num } from "../../lib/numbers.ts";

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

function projected(r: Raw, soort: FisType): FisObject[] {
  const o = project(r, soort);
  return o ? [o] : [];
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

function drift(c: FisCaller, url: string, what: string): UpstreamError {
  return new UpstreamError({ source: c.source, status: 200, message: `FIS dataservice: ${what}`, url, reason: "status" });
}

/** One cached page: the server's total, how many records it held, and those records projected. */
interface Chunk<B> {
  total: number;
  items: B[];
}

/**
 * One page, projected. A page without a `Result` array, or shorter than the total says it must be, fails inside the
 * fetch, so a cut page is never stored: a retry fetches only the pages still missing.
 */
const fetchChunk = Effect.fn("shared.fis.chunk")(function* <B>(c: FisCaller, gen: number, type: string, index: number, project: (r: Raw) => B[]): Effect.fn.Return<Chunk<B>, FisErr, Upstream> {
  const url = `${FIS}/${gen}/${type}`;
  const p = yield* page(c, gen, type, index * PAGE);
  if (!Array.isArray(p.Result)) return yield* drift(c, url, `no Result list for ${type}`);
  const total = Math.min(yield* countIn(num(p.TotalCount), url, c.source), MAX_PAGES * PAGE);
  if (total === 0) return yield* drift(c, url, `empty ${type} list`);
  const expected = Math.min(PAGE, total - index * PAGE);
  if (p.Result.length < expected) return yield* drift(c, url, `${type} page ${index + 1} held ${p.Result.length} of ${expected} records`);
  return { total, items: p.Result.flatMap(project) };
});

/** The sources that read FIS lists, each into its own cache file. */
const FIS_SOURCES = ["ndw", "rws"] as const;

/** `load`, unless another FIS source has stored this page. A key names its generation, so a copy is never outdated. */
function copiedOr<B>(cache: Cache["Service"], c: FisCaller, key: string, load: Effect.Effect<Chunk<B>, FisErr, Upstream>): Effect.Effect<Chunk<B>, FisErr, Upstream> {
  const others = FIS_SOURCES.filter((s) => s !== c.source);
  return Effect.flatMap(
    Effect.forEach(others, (source) => cache.peek<Chunk<B>>({ source, key, ttlSeconds: WEEK_S })),
    (found) => {
      const copy = found.find((v) => v !== undefined);
      return copy ? Effect.succeed(copy) : load;
    },
  );
}

/**
 * Every record of a type, projected: the first page says the total, the rest follow two at a time (the throttle
 * allows 2 requests a second). Each page is cached on its own (`fis:<gen>:<name>:<page>`); one the other FIS source
 * already stored is copied from there instead of fetched again.
 */
const allPages = Effect.fn("shared.fis.all")(function* <B>(c: FisCaller, gen: number, name: string, type: string, project: (r: Raw) => B[]): Effect.fn.Return<B[], FisErr, Upstream | Cache> {
  const cache = yield* Cache;
  const chunk = (index: number) => {
    const key = `fis:${gen}:${name}:${index}`;
    return cache.cached({ source: c.source, key, ttlSeconds: WEEK_S }, copiedOr(cache, c, key, fetchChunk(c, gen, type, index, project)));
  };
  const first = yield* chunk(0);
  const more = yield* Effect.forEach(Array.from({ length: Math.ceil(first.total / PAGE) - 1 }, (_, i) => i + 1), chunk, { concurrency: 2 });
  return [first, ...more].flatMap((k) => k.items);
});

function isGone(e: FisErr): boolean {
  return e._tag === "UpstreamError" && e.status === 410;
}

const GEN_KEY = "fis:generation";

/** The current generation, cached 10 minutes; `fresh` asks FIS again and stores the answer (after a 410). */
const generation = Effect.fn("shared.fis.generation")(function* (c: FisCaller, fresh: boolean): Effect.fn.Return<number, FisErr, Upstream | Cache> {
  return yield* (yield* Cache).cached({ source: c.source, key: GEN_KEY, ttlSeconds: GEN_MS / 1000, fresh }, fetchGeneration(c));
});

/**
 * A projected list for the current generation, memoised per process and cached per page and generation. A 410 means
 * the generation moved on: ask again (stored, so the next list starts from it) and retry once.
 */
const generational = Effect.fn("shared.fis.generational")(function* <B>(c: FisCaller, name: string, project: (r: Raw) => B[], type: string) {
  const memo = yield* Memo;
  const load = (gen: number) => memo.get(`fis:${c.source}:${gen}:${name}`, LIST_MS, allPages(c, gen, name, type, project));
  const gen = yield* generation(c, false);
  return yield* load(gen).pipe(Effect.catchIf(isGone, () => Effect.flatMap(generation(c, true), load)));
});

export const fisList = Effect.fn("shared.fis.list")(function* (c: FisCaller, type: FisType): Effect.fn.Return<FisObject[], FisErr, Upstream | Cache | Memo> {
  return yield* generational(c, type, (r) => projected(r, type), type);
});

export const fairwayNames = Effect.fn("shared.fis.fairways")(function* (c: FisCaller): Effect.fn.Return<Map<number, string>, FisErr, Upstream | Cache | Memo> {
  const pairs = yield* generational(c, "fairway-names", (r) => (num(r.Id) === null ? [] : [[num(r.Id), str(r.Name) ?? ""] as [number, string]]), "fairway");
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
  const all = yield* generational(c, "operatingtimes", (r) => {
    const b = bediening(r);
    return b ? [b] : [];
  }, "operatingtimes");
  const wanted = new Set(ids);
  return new Map(all.filter(([id]) => wanted.has(id)));
});
