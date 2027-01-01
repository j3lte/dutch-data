/**
 * TNO's OPeNDAP server dinodata.nl, for the two models that bodem reads there (GeoTOP and REGIS II): the GET, one cell in
 * the cache, errors that name the server, and the citation that every answer carries.
 */
import { Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { SourceUnavailable, UpstreamError } from "../../core/errors.ts";
import { Upstream } from "../../core/http/upstream.ts";
import { DAY_S, DINODATA, SOURCE } from "./client.ts";
import { CELL_M, cellOf, type Grid } from "./tno-grid.ts";

const CACHE_DAYS = 7;
const USERS = "only bodem_geotop and bodem_regis use this server";

const VIEWER = "https://www.dinoloket.nl/ondergrondmodellen/kaart";

export interface Model {
  naam: "GeoTOP" | "REGIS II";
  /** Start of the cache keys. */
  key: string;
  /** The version TNO's citation form is known for, with its year. */
  cited: { versie: string; jaar: number };
}

/** A file we do not know: never counted and never answered from the cache, like a changed map service. */
export function changed(model: Model, url: string, problem: string): UpstreamError {
  return new UpstreamError({ source: SOURCE, status: 200, message: `the ${model.naam} file changed: ${problem}`, url, reason: "refused" });
}

/** An OPeNDAP reply starts with `start`; its error bodies and web pages do not. */
export const get = Effect.fn("bodem.dinodataGet")(function* (url: string, start: string, breakerKey: string): Effect.fn.Return<string, UpstreamError | SourceUnavailable, Upstream> {
  const up = yield* Upstream;
  return yield* up.text({
    source: SOURCE,
    url,
    breakerKey,
    ...DINODATA,
    acceptBody: (body) => body.startsWith(start),
    acceptBodyMessage: "not the OPeNDAP reply we know",
  });
});

/** An outage here must not read as "bodem is down": the failure names the server. */
function named(model: Model, e: UpstreamError | SourceUnavailable): UpstreamError | SourceUnavailable {
  const server = `${model.naam} server (dinodata.nl`;
  if (e._tag === "SourceUnavailable") return new SourceUnavailable({ source: `${server}; ${USERS})`, until: e.until });
  return new UpstreamError({ source: e.source, status: e.status, reason: e.reason, ...(e.url ? { url: e.url } : {}), message: `${server}): ${e.message}; ${USERS}` });
}

/** Corner of a cell. */
export interface Corner {
  xVan: number;
  yVan: number;
}

/** What one fetch leaves in the cache; no corner outside the grid, where no column is asked. */
export interface StoredCell {
  meta: Grid;
  cel?: Corner;
}

/** The point lies in the stored corner's cell, or outside the stored grid: checked on every read of the cache. */
function holds(stored: StoredCell, x: number, y: number): boolean {
  if (!stored.cel) return cellOf(stored.meta, x, y) === undefined;
  return stored.cel.xVan === Math.floor(x / CELL_M) * CELL_M && stored.cel.yVan === Math.floor(y / CELL_M) * CELL_M;
}

/** The cell of a point, from the cache or from `fetch`. */
export function cachedCell<S extends StoredCell, R>(model: Model, x: number, y: number, fetch: Effect.Effect<S, UpstreamError | SourceUnavailable, R>) {
  return Effect.gen(function* () {
    const cache = yield* Cache;
    const key = `${model.key}:${Math.floor(x / CELL_M)}:${Math.floor(y / CELL_M)}`;
    return yield* cache.cached({ source: SOURCE, key, ttlSeconds: CACHE_DAYS * DAY_S, valid: (s: S) => holds(s, x, y) }, fetch).pipe(Effect.mapError((e) => named(model, e)));
  });
}

export function citation(model: Model, versie: string): string {
  const year = versie === model.cited.versie ? ` (${model.cited.jaar})` : "";
  // a title we could not read a number from is given whole
  const version = /^\d/.test(versie) ? `v${versie}` : `(${versie})`;
  return `TNO - GDN${year} BRO ${model.naam} ${version}, ${VIEWER}`;
}

/** The cell as a square; nothing outside the grid. */
export function squareOf(cel: Corner | undefined): { cel?: { xVan: number; xTot: number; yVan: number; yTot: number } } {
  return cel ? { cel: { xVan: cel.xVan, xTot: cel.xVan + CELL_M, yVan: cel.yVan, yTot: cel.yVan + CELL_M } } : {};
}
