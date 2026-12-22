/** Table metadata of the Politie catalog: tables, DataProperties (dimensions + topics), code lists, TableInfos. */
import { Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { inputError } from "../../core/errors.ts";
import { Memo } from "../../core/memo.ts";
import { API, CATALOG, CATALOG_TTL, META_TTL, SOURCE, derdenCached, derdenJson, url, type Pol, type PolFn } from "./client.ts";

export interface Prop {
  Key: string;
  /** Dimension | GeoDimension | GeoDetail | TimeDimension | Topic | TopicGroup */
  Type: string;
  Title: string;
  Unit?: string;
  Datatype?: string;
}

/** A code of a dimension, key trimmed (the server pads keys; see text.ts pad). */
export interface DimItem {
  Key: string;
  Title: string;
}

export interface TableRow {
  id: string;
  titel: string;
  frequentie: string | null;
  periode: string | null;
  gewijzigd: string;
  rijen: number | null;
  samenvatting: string | null;
}

interface CatalogRow {
  Identifier: string;
  ShortTitle?: string | null;
  Summary?: string | null;
  Frequency?: string | null;
  Period?: string | null;
  Modified: string;
  RecordCount?: number | null;
}

const STAMP_FAILED_KEY = "politie.stamp-failed";
const TABLE_ID = /^\d{5}NED$/;

function catalogRows(): Pol<CatalogRow[]> {
  const u = url(CATALOG, { $filter: "Catalog eq 'Politie'", $select: "Identifier,ShortTitle,Summary,Frequency,Period,Modified,RecordCount" });
  return Effect.map(derdenCached<{ value: CatalogRow[] }>(u, CATALOG_TTL), (j) => j.value);
}

/** How long a failed catalog call is remembered: the rest of the call and the next calls use the sentinel at once. */
const STAMP_FAILED_MS = 60_000;

/**
 * The full catalog `Modified` stamp of a table (not the date: a same-day republish must count). Cache keys of the
 * table's metadata and data carry it, so they follow publication instead of a clock. A failed catalog call or a
 * table missing from it gives the sentinel "?": the catalog is no hard dependency of loading a table. A failure is
 * kept for a minute in `Memo` (the flipped load: only failures are stored), so the many stamp lookups of one call do
 * not each repeat a failing catalog request with its retries, nor feed the breaker. The match also swallows an
 * open-breaker `SourceUnavailable`: harmless, the data request then fails with it.
 */
export const NO_STAMP = "?";
export function tableStamp(t: string): Pol<string> {
  const stampOf = (rs: readonly CatalogRow[]): string => {
    const m = rs.find((x) => x.Identifier.toUpperCase() === t.toUpperCase())?.Modified;
    return m ? String(m) : NO_STAMP;
  };
  // flipped: a success is a failure worth remembering; a failure carries the rows, or a deadline's cut, which says
  // nothing about the catalog and so is not kept (and stays that error, so a shared load sees it and can run again)
  const failedCatalog = catalogRows().pipe(
    Effect.matchEffect({ onFailure: (e) => (e._tag === "UpstreamError" && e.reason === "deadline" ? Effect.fail(e) : Effect.succeed(e)), onSuccess: (rows) => Effect.fail(rows) }),
  );
  return Effect.flatMap(Memo, (memo) => memo.get(STAMP_FAILED_KEY, STAMP_FAILED_MS, failedCatalog)).pipe(
    Effect.match({ onFailure: (x) => (Array.isArray(x) ? stampOf(x) : NO_STAMP), onSuccess: () => NO_STAMP }),
  );
}

/** The tables of catalog Politie, newest change first. 1 call per 12 h. */
export function politieTables(): Pol<TableRow[]> {
  return Effect.map(catalogRows(), (value) => {
    const out = value.map((x) => ({
      id: x.Identifier,
      titel: (x.ShortTitle ?? x.Identifier).trim(),
      frequentie: x.Frequency ?? null,
      periode: x.Period ?? null,
      gewijzigd: String(x.Modified).slice(0, 10),
      rijen: x.RecordCount ?? null,
      samenvatting: x.Summary?.trim() || null,
    }));
    out.sort((a, b) => b.gewijzigd.localeCompare(a.gewijzigd));
    return out;
  });
}

/** Normalise a table id and check it belongs to the Politie catalog (the catalog call is cached). */
export const politieTable = Effect.fn("politie.politieTable")(function* (id: string): PolFn<string> {
  const t = id.trim().toUpperCase();
  if (!TABLE_ID.test(t)) return yield* inputError(`"${id}" is not a Politie table id`, "Table ids look like 47013NED; list them with politie_tables.");
  const known = yield* politieTables();
  for (const x of known) if (x.id.toUpperCase() === t) return x.id;
  return yield* inputError(`${t} is not in the Politie catalog`, `Tables: ${known.map((x) => x.id).join(", ")} (politie_tables).`);
});

/** `fetch` through the politie cache under `key` for the metadata TTL. */
function metaCached<A>(key: string, t: string, fetch: Pol<A>): Pol<A> {
  return Effect.flatMap(tableStamp(t), (stamp) => Effect.flatMap(Cache, (cache) => cache.cached({ source: SOURCE, key: `${key}@${stamp}`, ttlSeconds: META_TTL }, fetch)));
}

/** Dimensions and topics of a table. */
export function props(t: string): Pol<Prop[]> {
  return metaCached(
    `props:${t}`,
    t,
    Effect.map(derdenJson<{ value: Prop[] }>(url(`${API}/${t}/DataProperties`)), (j) => {
      const out: Prop[] = [];
      for (const p of j.value) {
        if (!p.Key) continue;
        const x: Prop = { Key: p.Key, Type: p.Type, Title: p.Title.trim() };
        if (p.Unit) x.Unit = p.Unit;
        if (p.Datatype) x.Datatype = p.Datatype;
        out.push(x);
      }
      return out;
    }),
  );
}

/** Code list of a dimension (keys trimmed). WijkenEnBuurten is a GeoDetail: no full list, query it by key or title instead. */
export function dim(t: string, d: string): Pol<DimItem[]> {
  return metaCached(
    `dim:${t}:${d}`,
    t,
    Effect.map(derdenJson<{ value: DimItem[] }>(url(`${API}/${t}/${d}`, { $select: "Key,Title" })), (j) =>
      j.value.map((x) => ({ Key: x.Key.trim(), Title: x.Title.trim() })),
    ),
  );
}

export function topics(t: string): Pol<Prop[]> {
  return Effect.map(props(t), (ps) => ps.filter((p) => p.Type === "Topic"));
}

/** 47015NED's Plaatsen is typed as a plain Dimension, not a GeoDimension. */
export function isGeoProp(p: Prop): boolean {
  return p.Type.startsWith("Geo") || p.Key === "Plaatsen";
}

export const geoKey = Effect.fn("politie.geoKey")(function* (t: string): PolFn<string> {
  const p = (yield* props(t)).find(isGeoProp);
  if (!p) return yield* inputError(`${t} has no regional dimension`);
  return p.Key;
});

/** The category dimension (SoortMisdrijf, Overlast), if any. */
export function catKey(t: string): Pol<string | undefined> {
  return Effect.map(props(t), (ps) => ps.find((p) => p.Type === "Dimension" && !isGeoProp(p))?.Key);
}

export interface TableInfo {
  Title: string;
  Modified: string;
  Frequency?: string;
  Period?: string;
  Description: string;
}

export const tableInfo = Effect.fn("politie.tableInfo")(function* (t: string): PolFn<TableInfo> {
  const j = yield* derdenCached<{ value: TableInfo[] }>(url(`${API}/${t}/TableInfos`, { $select: "Title,Modified,Frequency,Period,Description" }), CATALOG_TTL);
  const ti = j.value[0];
  if (!ti) return yield* inputError(`no TableInfos for ${t}`);
  return ti;
});
