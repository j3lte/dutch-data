/**
 * Rijkswaterstaat WaterWebservices, DD-API 2.0: query APIs that take their parameters as a POST JSON body (the one
 * kind of POST dutch-data sends). No documented rate limit: 2 requests a second.
 */
import { Effect } from "effect";
import { fromPure, inputError, type SourceUnavailable, type ToolInputError, UpstreamError } from "../../core/errors.ts";
import { type RequestSpec, Upstream } from "../../core/http/upstream.ts";
import { Memo } from "../../core/memo.ts";
import { buildIndex, type CatalogIndex } from "./catalog.ts";

export const DDAPI = "https://ddapi20-waterwebservices.rijkswaterstaat.nl";
const DAY_S = 86_400;
/** Only what the index needs: 1.6 MB instead of the full 7.5 MB catalog. */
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

const fetchCatalog = Effect.fn("rws.fetchCatalog")(function* (): Effect.fn.Return<CatalogIndex, UpstreamError | SourceUnavailable, Upstream> {
  const up = yield* Upstream;
  const raw = yield* up.json<unknown>({
    ...ddapiSpec("/METADATASERVICES/OphalenCatalogus", CATALOG_BODY, 60_000),
    cache: { key: "catalog:v1", ttlSeconds: 7 * DAY_S },
  });
  return buildIndex(raw);
});

/** The location index, parsed once an hour per process (the stored catalog is refreshed weekly). */
export const catalog = Effect.fn("rws.catalog")(function* (): Effect.fn.Return<CatalogIndex, UpstreamError | SourceUnavailable, Upstream | Memo> {
  const memo = yield* Memo;
  return yield* memo.get("rws.catalog", 3_600_000, fetchCatalog());
});

/** What the DD-API says when a combination or period has no data: HTTP 204 with an empty body. */
const NO_DATA = { Succesvol: false, Melding: "no data for this location, grootheid and period" };
/** A stored answer: empty (204) or a JSON answer with `Succesvol`; never a 400 explanation. */
function cacheable(b: string): boolean {
  return b === "" || b.includes('"Succesvol"');
}

/**
 * The DD-API's answer: 204 (empty) is "no data", a 400 carries its own explanation as `{field: message}` (e.g.
 * "Locatie 'x' niet gevonden …", "De startdatum mag niet na de einddatum zijn …"), which is about the input.
 */
export function ddapiAnswer(body: string, url: string): unknown {
  if (body === "") return NO_DATA;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new UpstreamError({ source: "rws", status: 200, message: "DD-API: the answer is not JSON", url, reason: "refused" });
  }
  if (cacheable(body)) return parsed;
  const msg = Object.values((parsed ?? {}) as Record<string, unknown>).filter((v): v is string => typeof v === "string").join("; ");
  throw inputError(`the DD-API refused the request: ${msg || "no reason given"}`, "Check the location code with rws_locations, the grootheid and the period (van before tot).");
}

/** One DD-API query (not the catalog), read as text so 204 and 400 answers become clear results. */
export const ddapiQuery = Effect.fn("rws.ddapiQuery")(function* (
  path: string,
  body: unknown,
  timeoutMs: number,
  cache: { key: string; ttlSeconds: number; staleSeconds?: number },
): Effect.fn.Return<unknown, ToolInputError | UpstreamError | SourceUnavailable, Upstream> {
  const spec = { ...ddapiSpec(path, body, timeoutMs), allowStatus: [400] };
  const text = yield* (yield* Upstream).text({ ...spec, cache: { ...cache, valid: cacheable } });
  return yield* fromPure(() => ddapiAnswer(text, spec.url));
});
