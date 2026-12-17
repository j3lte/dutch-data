/**
 * ArcGIS REST FeatureServer/MapServer (municipal ArcGIS hubs): where, count (returnCountOnly), group
 * (outStatistics + groupByFieldsForStatistics), order and paging all server-side. `maxRecordCount` (often
 * 1000–2000) caps a page; `exceededTransferLimit` means there is more. Paging (resultOffset) needs ArcGIS Server 10.3+
 * (`advancedQueryCapabilities.supportsPagination`); older servers ignore the offset and answer the first page again.
 * Endpoints come from callers or catalog records, so every request is public-only.
 */
import { ToolInputError, UpstreamError } from "../../errors.ts";
import { cachedFor, DAY, getJson, SOURCE } from "./http.ts";
import { aggName, isNum, LIKE_WILDCARD, likeEscape, notesOf, sqlLit, type Cond, type Result, type Row, type Spec } from "./spec.ts";

const TIMEOUT_MS = 60_000;
const SERVICE = /(FeatureServer|MapServer)$/;
const TRAILING_QUERY = /\/(query)?\/?(\?.*)?$/;

interface ArcgisField {
  name: string;
  type: string;
  alias?: string;
}
interface LayerInfo {
  name: string | null;
  geometryType: string | null;
  maxRecordCount: number | null;
  /** advancedQueryCapabilities.supportsPagination; absent in entries cached before it was recorded. */
  pagination?: boolean | null;
  fields: ArcgisField[];
}
interface ArcgisError {
  error?: { code?: number; message?: string; details?: string[] };
}
interface ArcgisQuery extends ArcgisError {
  features?: { attributes?: Row }[] | Row[];
  exceededTransferLimit?: boolean;
  properties?: { exceededTransferLimit?: boolean };
  count?: number;
}

function contains(c: Cond): string {
  const v = c.waarde.toUpperCase();
  // ESCAPE only when needed: most values have no wildcard, and then the request stays the plain, widely supported form
  if (!LIKE_WILDCARD.test(v)) return `UPPER(${c.veld}) LIKE ${sqlLit(`%${v}%`)}`;
  return `UPPER(${c.veld}) LIKE ${sqlLit(`%${likeEscape(v)}%`)} ESCAPE '\\'`;
}

export function arcgisWhere(s: Spec): string {
  const parts = s.filters.map((c) =>
    c.op === "~" ? contains(c) : `${c.veld} ${c.op === "!=" ? "<>" : c.op} ${isNum(c.waarde) ? c.waarde : sqlLit(c.waarde)}`,
  );
  if (s.where) parts.push(`(${s.where})`);
  return parts.join(" AND ") || "1=1";
}

/** ArcGIS answers errors with HTTP 200 and an `error` object. Code 400 = bad query (field names, SQL). */
function check<T extends ArcgisError>(j: T, url: string): T {
  if (!j.error) return j;
  const msg = `ArcGIS: ${j.error.message ?? "error"} ${(j.error.details ?? []).join(" ")}`.trim();
  if (j.error.code === 400) throw new ToolInputError(msg, "Check field names and values with overheid_query schema: true.");
  throw new UpstreamError(SOURCE, j.error.code ?? 0, msg, url);
}

async function arcgisLayer(endpoint: string, laag?: string): Promise<{ url: string; info: LayerInfo }> {
  let url = endpoint.replace(TRAILING_QUERY, "");
  if (SERVICE.test(url)) {
    const svcUrl = `${url}?f=json`;
    const layers = await cachedFor("arcgis-service", svcUrl, DAY, async () => {
      const svc = check(await getJson<ArcgisError & { layers?: { id: number; name?: string }[]; tables?: { id: number; name?: string }[] }>(svcUrl), svcUrl);
      return [...(svc.layers ?? []), ...(svc.tables ?? [])].map((x) => ({ id: x.id, name: x.name ?? "" }));
    });
    const want = laag?.toLowerCase();
    const l = want ? layers.find((x) => String(x.id) === laag || x.name.toLowerCase() === want) : layers.length === 1 ? layers[0] : undefined;
    if (!l) throw new ToolInputError("choose a layer with `layer`", `Layers: ${layers.map((x) => `${x.id}=${x.name}`).join(", ")}`);
    url = `${url}/${l.id}`;
  }
  const infoUrl = `${url}?f=json`;
  const info = await cachedFor("arcgis-layer", infoUrl, DAY, async () => {
    const j = check(
      await getJson<
        ArcgisError & {
          name?: string;
          geometryType?: string;
          maxRecordCount?: number;
          advancedQueryCapabilities?: { supportsPagination?: boolean };
          fields?: ArcgisField[];
        }
      >(infoUrl),
      infoUrl,
    );
    return {
      name: j.name ?? null,
      geometryType: j.geometryType ?? null,
      maxRecordCount: j.maxRecordCount ?? null,
      pagination: j.advancedQueryCapabilities?.supportsPagination ?? null,
      fields: (j.fields ?? []).map((f) => ({ name: f.name, type: f.type, ...(f.alias ? { alias: f.alias } : {}) })),
    };
  });
  return { url, info };
}

function attributes(features: ArcgisQuery["features"]): Row[] {
  const out: Row[] = [];
  for (const f of (features ?? []) as { attributes?: Row }[]) out.push(f.attributes ?? {});
  return out;
}

function oidField(fields: readonly ArcgisField[]): string | undefined {
  for (const f of fields) if (f.type === "esriFieldTypeOID") return f.name;
  return undefined;
}

/** A resolved layer and the parameters every query on it shares. */
interface Layer {
  url: string;
  info: LayerInfo;
  laag: string | undefined;
  oid: string | undefined;
  /** where, f and the spatial filter: they belong to every request (count and group too, not only row pages). */
  base: Record<string, string>;
}

/** How row pages are asked for. */
interface RowPlan {
  outFields: string;
  /** The object id field, added to `outFields` only to detect repeated pages: dropped from the answer. */
  extraOid: string | undefined;
  /** Rows per page (maxRecordCount, at most limit). */
  page: number;
  /** advancedQueryCapabilities.supportsPagination (unknown counts as yes). */
  pages: boolean;
  /** Fixed parameters after the paging ones. */
  tail: Record<string, string>;
}

/** What one page added. */
export interface Taken {
  fresh: number;
  dupes: number;
}

function baseParams(s: Spec): Record<string, string> {
  return {
    where: arcgisWhere(s),
    f: "json",
    ...(s.bbox ? { geometry: s.bbox.join(","), geometryType: "esriGeometryEnvelope", inSR: "4326", spatialRel: "esriSpatialRelIntersects" } : {}),
  };
}

function laagOf(laag: string | undefined): { laag?: string } {
  return laag ? { laag } : {};
}

async function arcgisQuery(u: string): Promise<ArcgisQuery> {
  return check(await getJson<ArcgisQuery>(u, { timeoutMs: TIMEOUT_MS }), u);
}

async function arcgisCount(l: Layer): Promise<Result> {
  const u = `${l.url}/query?${new URLSearchParams({ ...l.base, returnCountOnly: "true" })}`;
  const j = await arcgisQuery(u);
  return { request: u, totaal: j.count ?? 0, rijen: [], ...laagOf(l.laag) };
}

/** group: outStatistics + groupByFieldsForStatistics, ordered by the aggregate (largest first) unless asked otherwise. */
async function arcgisGroup(l: Layer, s: Spec, group: readonly string[]): Promise<Result> {
  const agg = s.agg ?? { fn: "count" };
  const stat = [{ statisticType: agg.fn, onStatisticField: agg.veld ?? l.oid ?? "OBJECTID", outStatisticFieldName: aggName(agg) }];
  const u = `${l.url}/query?${new URLSearchParams({
    ...l.base,
    outStatistics: JSON.stringify(stat),
    groupByFieldsForStatistics: group.join(","),
    orderByFields: `${s.order?.veld ?? aggName(agg)} ${s.order && !s.order.desc ? "ASC" : "DESC"}`,
  })}`;
  const j = await arcgisQuery(u);
  return { request: u, rijen: attributes(j.features).slice(0, s.limit), ...laagOf(l.laag) };
}

/** Object ids detect a server that ignores resultOffset (it repeats the first page): with `select`, ask the id too. */
function rowPlan(l: Layer, s: Spec): RowPlan {
  const lower = l.oid?.toLowerCase();
  const extraOid = !s.geo && l.oid && s.select?.length && !s.select.some((f) => f.toLowerCase() === lower) ? l.oid : undefined;
  const fields = s.select?.join(",") || "*";
  return {
    outFields: extraOid ? `${fields},${extraOid}` : fields,
    extraOid,
    page: Math.min(l.info.maxRecordCount ?? 1000, s.limit),
    pages: l.info.pagination !== false,
    tail: rowTail(s),
  };
}

function rowTail(s: Spec): Record<string, string> {
  return {
    returnGeometry: String(Boolean(s.geo)),
    ...(s.geo ? { f: "geojson", outSR: "4326" } : {}),
    ...(s.order ? { orderByFields: `${s.order.veld} ${s.order.desc ? "DESC" : "ASC"}` } : {}),
  };
}

function rowUrl(l: Layer, p: RowPlan, off: number, count: number): string {
  // `tail` may override `f` (geojson): spread after the base, the key keeps its place and the URL stays the same
  return `${l.url}/query?${new URLSearchParams({ ...l.base, outFields: p.outFields, resultRecordCount: String(count), resultOffset: String(off), ...p.tail })}`;
}

/** Row identity for duplicate detection: the GeoJSON feature id, else the object id field (none: no detection). */
function rowId(geo: boolean, oid: string | undefined): (r: Row) => unknown {
  if (geo) return (r) => r.id;
  if (oid) return (r) => r[oid];
  return () => undefined;
}

/** Add a page's rows up to `limit`, skipping rows whose id was seen before. */
export function take(rows: Row[], seen: Set<unknown>, got: readonly Row[], idOf: (r: Row) => unknown, limit: number): Taken {
  let fresh = 0;
  let dupes = 0;
  for (const r of got) {
    if (rows.length >= limit) break; // some servers ignore resultRecordCount
    const id = idOf(r);
    if (id !== undefined && id !== null) {
      // an unstable sort can overlap two pages: drop the duplicates
      if (seen.has(id)) {
        dupes++;
        continue;
      }
      seen.add(id);
    }
    fresh++;
    rows.push(r);
  }
  return { fresh, dupes };
}

function hasMore(j: ArcgisQuery, got: number, page: number): boolean {
  return got > 0 && got >= page && Boolean(j.exceededTransferLimit || j.properties?.exceededTransferLimit);
}

/** Why paging must stop early with only the first `n` rows, as a note for the answer. */
export function pagingNote(t: Taken, more: boolean, pages: boolean, n: number): string | undefined {
  // a whole page seen before: the server ignored resultOffset and sent the first page again
  if (t.dupes > 0 && t.fresh === 0) return `server negeert resultOffset (paging): alleen de eerste ${n} rijen; verfijn met filter, where of bbox`;
  if (more && !pages) return `laag ondersteunt geen paging: alleen de eerste ${n} rijen (maxRecordCount); verfijn met filter, where of bbox`;
  return undefined;
}

async function fetchRows(l: Layer, s: Spec, p: RowPlan): Promise<{ first: string; rows: Row[]; notes: string[] }> {
  const rows: Row[] = [];
  const seen = new Set<unknown>();
  const notes: string[] = [];
  const idOf = rowId(Boolean(s.geo), l.oid);
  let first = "";
  for (let off = s.offset ?? 0; rows.length < s.limit; off += p.page) {
    const u = rowUrl(l, p, off, Math.min(p.page, s.limit - rows.length));
    first ||= u;
    const j = await arcgisQuery(u);
    const got: Row[] = s.geo ? ((j.features ?? []) as Row[]) : attributes(j.features);
    const taken = take(rows, seen, got, idOf, s.limit);
    const more = hasMore(j, got.length, p.page);
    const note = pagingNote(taken, more, p.pages, rows.length);
    if (note) notes.push(note);
    if (note || !more) break;
  }
  return { first, rows, notes };
}

function withoutField(rows: Row[], field: string | undefined): Row[] {
  if (!field) return rows;
  return rows.map((r) => {
    const o: Row = {};
    for (const k in r) if (k !== field) o[k] = r[k];
    return o;
  });
}

async function arcgisRows(l: Layer, s: Spec): Promise<Result> {
  const p = rowPlan(l, s);
  if (!p.pages && s.offset)
    throw new ToolInputError(`layer ${l.laag ?? l.url} does not support paging (no resultOffset)`, "Narrow with filter, where or bbox instead of offset.");
  const r = await fetchRows(l, s, p);
  return { request: r.first, rijen: withoutField(r.rows, p.extraOid), ...laagOf(l.laag), ...notesOf(r.notes) };
}

export async function arcgis(endpoint: string, s: Spec): Promise<Result> {
  const { url, info } = await arcgisLayer(endpoint, s.laag);
  const l: Layer = { url, info, laag: info.name ?? undefined, oid: oidField(info.fields), base: baseParams(s) };
  if (s.count && !s.group) return arcgisCount(l);
  if (s.group) return arcgisGroup(l, s, s.group);
  return arcgisRows(l, s);
}

export async function arcgisSchema(endpoint: string, laag?: string): Promise<Row> {
  const { info } = await arcgisLayer(endpoint, laag);
  return {
    naam: info.name,
    geometrie: info.geometryType,
    maxRecordCount: info.maxRecordCount,
    velden: info.fields.map((f) => ({ veld: f.name, type: f.type.replace("esriFieldType", "").toLowerCase(), titel: f.alias ?? null })),
  };
}
