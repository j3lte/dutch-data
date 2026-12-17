/** Table metadata of the Politie catalog: tables, DataProperties (dimensions + topics), code lists, TableInfos. */
import { Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { inputError } from "../../core/errors.ts";
import { API, CATALOG, META_TTL, SOURCE, derdenCached, derdenJson, url, type Pol } from "./client.ts";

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

const TABLE_ID = /^\d{5}NED$/;

/** The tables of catalog Politie, newest change first. 1 call per 12 h. */
export function politieTables(): Pol<TableRow[]> {
  const u = url(CATALOG, { $filter: "Catalog eq 'Politie'", $select: "Identifier,ShortTitle,Summary,Frequency,Period,Modified,RecordCount" });
  return Effect.map(derdenCached<{ value: CatalogRow[] }>(u, META_TTL), (j) => {
    const out = j.value.map((x) => ({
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
export function politieTable(id: string): Pol<string> {
  return Effect.gen(function* () {
    const t = id.trim().toUpperCase();
    if (!TABLE_ID.test(t)) return yield* inputError(`"${id}" is not a Politie table id`, "Table ids look like 47013NED; list them with politie_tables.");
    const known = yield* politieTables();
    for (const x of known) if (x.id.toUpperCase() === t) return x.id;
    return yield* inputError(`${t} is not in the Politie catalog`, `Tables: ${known.map((x) => x.id).join(", ")} (politie_tables).`);
  });
}

/** `fetch` through the politie cache under `key` for the metadata TTL. */
function metaCached<A>(key: string, fetch: Pol<A>): Pol<A> {
  return Effect.flatMap(Cache, (cache) => cache.cached({ source: SOURCE, key, ttlSeconds: META_TTL }, fetch));
}

/** Dimensions and topics of a table. */
export function props(t: string): Pol<Prop[]> {
  return metaCached(
    `props:${t}`,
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

export function geoKey(t: string): Pol<string> {
  return Effect.gen(function* () {
    const p = (yield* props(t)).find(isGeoProp);
    if (!p) return yield* inputError(`${t} has no regional dimension`);
    return p.Key;
  });
}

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

export function tableInfo(t: string): Pol<TableInfo> {
  return Effect.gen(function* () {
    const j = yield* derdenCached<{ value: TableInfo[] }>(url(`${API}/${t}/TableInfos`, { $select: "Title,Modified,Frequency,Period,Description" }), META_TTL);
    const ti = j.value[0];
    if (!ti) return yield* inputError(`no TableInfos for ${t}`);
    return ti;
  });
}
