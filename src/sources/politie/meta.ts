/** Table metadata of the Politie catalog: tables, DataProperties (dimensions + topics), code lists, TableInfos. */
import { cached } from "../../cache.ts";
import { ToolInputError } from "../../errors.ts";
import { API, CATALOG, META_TTL, SOURCE, derdenCached, derdenJson, url } from "./client.ts";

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
export async function politieTables(): Promise<TableRow[]> {
  const j = await derdenCached<{ value: CatalogRow[] }>(
    url(CATALOG, { $filter: "Catalog eq 'Politie'", $select: "Identifier,ShortTitle,Summary,Frequency,Period,Modified,RecordCount" }),
    META_TTL,
  );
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
}

/** Normalise a table id and check it belongs to the Politie catalog (the catalog call is cached). */
export async function politieTable(id: string): Promise<string> {
  const t = id.trim().toUpperCase();
  if (!TABLE_ID.test(t)) throw new ToolInputError(`"${id}" is not a Politie table id`, "Table ids look like 47013NED; list them with politie_tables.");
  const known = await politieTables();
  for (const x of known) if (x.id.toUpperCase() === t) return x.id;
  throw new ToolInputError(`${t} is not in the Politie catalog`, `Tables: ${known.map((x) => x.id).join(", ")} (politie_tables).`);
}

/** Dimensions and topics of a table. */
export function props(t: string): Promise<Prop[]> {
  return cached(SOURCE, `props:${t}`, META_TTL, async () => {
    const j = await derdenJson<{ value: Prop[] }>(url(`${API}/${t}/DataProperties`));
    const out: Prop[] = [];
    for (const p of j.value) {
      if (!p.Key) continue;
      const x: Prop = { Key: p.Key, Type: p.Type, Title: p.Title.trim() };
      if (p.Unit) x.Unit = p.Unit;
      if (p.Datatype) x.Datatype = p.Datatype;
      out.push(x);
    }
    return out;
  });
}

/** Code list of a dimension (keys trimmed). WijkenEnBuurten is a GeoDetail: no full list, query it by key or title instead. */
export function dim(t: string, d: string): Promise<DimItem[]> {
  return cached(SOURCE, `dim:${t}:${d}`, META_TTL, async () => {
    const j = await derdenJson<{ value: DimItem[] }>(url(`${API}/${t}/${d}`, { $select: "Key,Title" }));
    return j.value.map((x) => ({ Key: x.Key.trim(), Title: x.Title.trim() }));
  });
}

export async function topics(t: string): Promise<Prop[]> {
  return (await props(t)).filter((p) => p.Type === "Topic");
}

/** 47015NED's Plaatsen is typed as a plain Dimension, not a GeoDimension. */
export function isGeoProp(p: Prop): boolean {
  return p.Type.startsWith("Geo") || p.Key === "Plaatsen";
}

export async function geoKey(t: string): Promise<string> {
  const p = (await props(t)).find(isGeoProp);
  if (!p) throw new ToolInputError(`${t} has no regional dimension`);
  return p.Key;
}

/** The category dimension (SoortMisdrijf, Overlast), if any. */
export async function catKey(t: string): Promise<string | undefined> {
  return (await props(t)).find((p) => p.Type === "Dimension" && !isGeoProp(p))?.Key;
}

export interface TableInfo {
  Title: string;
  Modified: string;
  Frequency?: string;
  Period?: string;
  Description: string;
}

export async function tableInfo(t: string): Promise<TableInfo> {
  const j = await derdenCached<{ value: TableInfo[] }>(url(`${API}/${t}/TableInfos`, { $select: "Title,Modified,Frequency,Period,Description" }), META_TTL);
  const ti = j.value[0];
  if (!ti) throw new ToolInputError(`no TableInfos for ${t}`);
  return ti;
}
