/**
 * PDOK's own list of its APIs (https://api.pdok.nl/index.json, 139 entries, 145 KB, measured 2026-12-25): the
 * nationwide sets as OGC APIs. An extra in an answer, never a reason for it to fail: it has its own cutoff key, one
 * attempt of 3 s, and a failed request is not repeated for 10 minutes while the stored copy (a day fresh, 30 days as
 * fallback) answers.
 */
import { Effect, Ref } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { StaleNotes, type StaleNote } from "../../core/cache/stale.ts";
import { UpstreamError, type SourceUnavailable } from "../../core/errors.ts";
import { Upstream } from "../../core/http/upstream.ts";
import { cachedFor, DAY, requestSpec, SOURCE } from "./http.ts";

export const PDOK_INDEX_URL = "https://api.pdok.nl/index.json";

export interface PdokApi {
  /** "owner/set", the path on api.pdok.nl. */
  pad: string;
  titel: string;
  endpoint: string;
  wat: string;
}

export interface PdokIndex {
  apis: PdokApi[];
  /** Why there is no list at all. */
  fout?: string;
  /** When the list is a stored copy that stood in for a failed request: when it was fetched (epoch ms). */
  verouderd?: number;
}

/** The other entries (downloads, Locatieserver, Location API) don't have this shape. */
const OGC_HREF = /^https:\/\/api\.pdok\.nl\/([^/]+\/[^/]+)\/ogc\/v\d+\/?$/;
const TRAILING_SLASH = /\/$/;
const OGC_SUFFIX = /\s*\(OGC API\)\s*$/;
const SPACES = /\s+/g;
/** Map tiles only, no /collections: never usable here. */
const TILES_ONLY = "kadaster/brt-achtergrondkaart";
/** 129 OGC APIs measured; far fewer means the body is not the index, and it must not be kept for a day. */
const MIN_APIS = 20;
const MAX_TEXT = 160;
/** The index is 145 KB (2026-12-25). */
const MAX_INDEX_BYTES = 2_000_000;

/** Collapsed whitespace, cut at a word with "…" to at most `MAX_TEXT` characters: for text shown in an answer. */
export function shorten(s: string): string {
  const flat = s.replace(SPACES, " ").trim();
  if (flat.length <= MAX_TEXT) return flat;
  const head = flat.slice(0, MAX_TEXT);
  const space = head.lastIndexOf(" ");
  return `${head.slice(0, space > 0 ? space : MAX_TEXT - 1)}…`;
}

interface Entry {
  title?: unknown;
  description?: unknown;
  links?: { rel?: unknown; href?: unknown }[];
}

function ogcApi(e: Entry | null): PdokApi | undefined {
  const root = Array.isArray(e?.links) ? e.links.find((l) => l?.rel === "root")?.href : undefined;
  if (typeof root !== "string" || typeof e?.title !== "string") return undefined;
  const pad = OGC_HREF.exec(root)?.[1];
  if (!pad) return undefined;
  const wat = typeof e.description === "string" ? shorten(e.description) : "";
  return { pad, titel: e.title.replace(OGC_SUFFIX, "").trim(), endpoint: root.replace(TRAILING_SLASH, ""), wat };
}

/** The index reduced to its usable OGC APIs; undefined when the body is not the index. */
export function reducePdok(body: unknown): PdokApi[] | undefined {
  const list = (body as { apis?: unknown } | null)?.apis;
  if (!Array.isArray(list)) return undefined;
  const apis = (list as (Entry | null)[]).map(ogcApi).filter((a) => a !== undefined);
  return apis.length < MIN_APIS ? undefined : apis.filter((a) => a.pad !== TILES_ONLY);
}

/**
 * Every failure of the index is an outage, whatever the status: the stored copy then stands in. Made outside the
 * exchange, so it does not count for the cutoff twice.
 */
function indexOutage(message: string): UpstreamError {
  return new UpstreamError({ source: SOURCE, status: 503, message, url: PDOK_INDEX_URL, reason: "status" });
}

const NOT_INDEX = "unexpected answer: not the PDOK API index";

const downloadIndex = Effect.fn("overheid.downloadPdokIndex")(function* (): Effect.fn.Return<PdokApi[], UpstreamError, Upstream> {
  const upstream = yield* Upstream;
  const spec = { ...requestSpec(PDOK_INDEX_URL, { trusted: true, retries: 0, timeoutMs: 3000 }), breakerKey: `${SOURCE}:pdok-index`, maxBytes: MAX_INDEX_BYTES };
  const body = yield* upstream.json<unknown>(spec).pipe(Effect.mapError((e: UpstreamError | SourceUnavailable) => indexOutage(e.message)));
  return reducePdok(body) ?? (yield* indexOutage(NOT_INDEX));
});

/** While this is stored the index is not asked again. */
const FAILED = { source: SOURCE, key: "pdok-index:failed", ttlSeconds: 600, staleSeconds: 600 };

const fetchIndex = Effect.fn("overheid.fetchPdokIndex")(function* (): Effect.fn.Return<PdokApi[], UpstreamError, Upstream | Cache> {
  const cache = yield* Cache;
  const failed = yield* cache.peek<string>(FAILED);
  // our own refusal, so not counted for the cutoff; the stored copy still answers
  if (failed !== undefined) return yield* new UpstreamError({ source: SOURCE, status: 0, message: `${failed} (in the last 10 minutes; not asked again yet)`, url: PDOK_INDEX_URL, reason: "overloaded" });
  return yield* downloadIndex().pipe(Effect.tapError((e) => cache.cached(FAILED, Effect.succeed(e.message))));
});

/**
 * The nationwide PDOK OGC APIs. Never fails: without an index and without a stored copy, `fout` says why. It keeps its
 * stale notes to itself: an old list must not mark the whole answer (catalog, sources) as stale.
 */
export const pdokApis = Effect.fn("overheid.pdokApis")(function* (): Effect.fn.Return<PdokIndex, never, Upstream | Cache> {
  const notes = yield* Ref.make<StaleNote[]>([]);
  const index = yield* cachedFor("pdok-index", PDOK_INDEX_URL, DAY, fetchIndex()).pipe(
    Effect.map((apis): PdokIndex => ({ apis })),
    Effect.catch((e) => Effect.succeed<PdokIndex>({ apis: [], fout: e.message })),
    Effect.provideService(StaleNotes, notes),
  );
  const [stale] = yield* Ref.get(notes);
  return stale ? { ...index, verouderd: stale.fetchedAt } : index;
});
