/**
 * Rijkswaterstaat WaterWebservices, DD-API 2.0: query APIs that take their parameters as a POST JSON body (the one
 * kind of POST dutch-data sends). No documented rate limit: 2 requests a second.
 */
import { Effect } from "effect";
import type { SourceUnavailable, UpstreamError } from "../../core/errors.ts";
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
