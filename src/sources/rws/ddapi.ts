/**
 * Rijkswaterstaat WaterWebservices, DD-API 2.0: query APIs that take their parameters as a POST JSON body (the one
 * kind of POST dutch-data sends). No documented rate limit: 2 requests a second.
 */
import { Effect } from "effect";
import { fromPure, inputError, type SourceUnavailable, type ToolInputError, UpstreamError } from "../../core/errors.ts";
import { type RequestSpec, Upstream } from "../../core/http/upstream.ts";
import { Cache } from "../../core/cache/cache.ts";
import { Memo } from "../../core/memo.ts";
import { type CatalogIndex, indexOf, parseLocations, type RwsLocation } from "./catalog.ts";

export const DDAPI = "https://ddapi20-waterwebservices.rijkswaterstaat.nl";
const DAY_S = 86_400;
/** Only what the index needs: 1.6 MB instead of the full 7.5 MB catalog. Stored as the location list. */
const CATALOG_BODY = { CatalogusFilter: { Grootheden: true, Compartimenten: true } };

export function ddapiSpec(path: string, body: unknown, timeoutMs = 30_000): RequestSpec {
  return {
    source: "rws",
    url: `${DDAPI}${path}`,
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
    timeoutMs,
    throttle: { key: "rws-ddapi", perSecond: 2 },
    breakerKey: "rws-ddapi",
  };
}

/** The locations, what can be measured, and which location measures what. */
const CATALOG_LISTS = ["LocatieLijst", "AquoMetadataLijst", "AquoMetadataLocatieLijst"] as const;
type RawLists = Partial<Record<(typeof CATALOG_LISTS)[number], unknown>>;

function isCatalog(c: RawLists | null): boolean {
  return CATALOG_LISTS.every((k) => {
    const list = c?.[k];
    return Array.isArray(list) && list.length > 0;
  });
}

function storedLocations(v: unknown): boolean {
  return Array.isArray(v) && v.length > 0;
}

/** The catalog as the tools use it: the location list, a few hundred KB instead of the raw 1.6 MB. */
const fetchLocations = Effect.fn("rws.fetchLocations")(function* (): Effect.fn.Return<RwsLocation[], UpstreamError | SourceUnavailable, Upstream> {
  const up = yield* Upstream;
  const spec = ddapiSpec("/METADATASERVICES/OphalenCatalogus", CATALOG_BODY, 60_000);
  const raw = yield* up.json<RawLists | null>(spec);
  // a refusal is no catalog: failing here keeps an empty list out of the store and the memo
  if (!isCatalog(raw)) return yield* new UpstreamError({ source: "rws", status: 200, message: "DD-API catalog without locations", url: spec.url, reason: "refused" });
  return parseLocations(raw);
});

const fetchCatalog = Effect.fn("rws.fetchCatalog")(function* (): Effect.fn.Return<CatalogIndex, UpstreamError | SourceUnavailable, Upstream | Cache> {
  const cache = yield* Cache;
  const locations = yield* cache.cached({ source: "rws", key: "catalog:v2", ttlSeconds: 7 * DAY_S, valid: storedLocations }, fetchLocations());
  return indexOf(locations);
});

/** The location index, parsed once an hour per process (the stored catalog is refreshed weekly). */
export const catalog = Effect.fn("rws.catalog")(function* (): Effect.fn.Return<CatalogIndex, UpstreamError | SourceUnavailable, Upstream | Cache | Memo> {
  const memo = yield* Memo;
  return yield* memo.get("rws.catalog", 3_600_000, fetchCatalog());
});

/** What the DD-API says when a combination or period has no data: HTTP 204 with an empty body. */
const NO_DATA = { Succesvol: false, Melding: "no data for this location, grootheid and period" };
/** A stored answer: empty (204) or a JSON answer with `Succesvol`; never a 400 explanation. */
function cacheable(b: string): boolean {
  return b === "" || b.includes('"Succesvol"');
}

/** The status a stored body had: only 204 ("") and 2xx JSON with `Succesvol` are stored, the rest was a 400. */
export function storedStatus(body: string): number {
  if (body === "") return 204;
  return cacheable(body) ? 200 : 400;
}

function refusal(body: string): string {
  try {
    const parsed = JSON.parse(body) as unknown;
    return Object.values((parsed ?? {}) as Record<string, unknown>).filter((v): v is string => typeof v === "string").join("; ");
  } catch {
    return body.slice(0, 300);
  }
}

/**
 * The DD-API's answer by status: 204 (empty) is "no data", a 400 carries its own explanation as `{field: message}`
 * (e.g. "Locatie 'x' niet gevonden …", "De startdatum mag niet na de einddatum zijn …"), which is about the input.
 */
export function ddapiAnswer(status: number, body: string, url: string): unknown {
  // before the empty body: the text of a refusal that broke off is "" too
  if (status === 400)
    throw inputError(`the DD-API refused the request: ${refusal(body) || "no reason given"}`, "Check the location code with rws_locations, the grootheid and the period (van before tot).");
  if (status === 204 || body === "") return NO_DATA;
  try {
    return JSON.parse(body) as unknown;
  } catch {
    throw new UpstreamError({ source: "rws", status, message: "DD-API: the answer is not JSON", url, reason: "refused" });
  }
}

/** One DD-API query (not the catalog), read as text so 204 and 400 answers become clear results; `cache` undefined: not stored. */
export const ddapiQuery = Effect.fn("rws.ddapiQuery")(function* (
  path: string,
  body: unknown,
  timeoutMs: number,
  cache: { key: string; ttlSeconds: number; staleSeconds?: number } | undefined,
): Effect.fn.Return<unknown, ToolInputError | UpstreamError | SourceUnavailable, Upstream> {
  const spec = { ...ddapiSpec(path, body, timeoutMs), allowStatus: [400] };
  const text = yield* (yield* Upstream).text(cache ? { ...spec, cache: { ...cache, valid: cacheable } } : spec);
  return yield* fromPure(() => ddapiAnswer(storedStatus(text), text, spec.url));
});
