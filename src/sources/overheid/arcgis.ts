/**
 * ArcGIS REST FeatureServer/MapServer (municipal ArcGIS hubs): where, count (returnCountOnly), group
 * (outStatistics + groupByFieldsForStatistics), order and paging all server-side. `maxRecordCount` (often
 * 1000–2000) caps a page; `exceededTransferLimit` means there is more. Paging (resultOffset) needs ArcGIS Server 10.3+
 * (`advancedQueryCapabilities.supportsPagination`); older servers ignore the offset and answer the first page again.
 * Endpoints come from callers or catalog records, so every request is public-only.
 */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { inputError, type ToolInputError, UpstreamError } from "../../core/errors.ts";
import { countIn, holding, lacking } from "../../core/http/count.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import type { ToolFailure } from "../../core/tool.ts";
import { setKey } from "../../lib/keys.ts";
import { likeEscape, sqlString } from "../../lib/sql.ts";
import { cachedFor, DAY, getJson, SOURCE } from "./http.ts";
import { aggName, aggregateOnly, GROUPS_CUT, LIKE_WILDCARD, literal, notesOf, type Agg, type Cond, type Result, type Row, type Spec } from "./spec.ts";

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
  if (!LIKE_WILDCARD.test(v)) return `UPPER(${c.veld}) LIKE ${sqlString(`%${v}%`)}`;
  return `UPPER(${c.veld}) LIKE ${sqlString(`%${likeEscape(v)}%`)} ESCAPE '\\'`;
}

const NUMBER_FIELD = /^esriFieldType(SmallInteger|Integer|BigInteger|Single|Double|OID)$/;

/** Field name (lower case: ArcGIS ignores case) → whether it is a number column. */
function numberFields(fields: readonly ArcgisField[]): Map<string, boolean> {
  const out = new Map<string, boolean>();
  for (const f of fields) out.set(f.name.toLowerCase(), NUMBER_FIELD.test(f.type));
  return out;
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
/** Field types that take a `DATE '…'` literal: standardized queries refuse or misread a plain string. */
const DATE_TYPES: ReadonlySet<string> = new Set(["esriFieldTypeDate", "esriFieldTypeDateOnly"]);

export function arcgisWhere(s: Spec, fields: readonly ArcgisField[] = []): string {
  const numeric = numberFields(fields);
  const dates = new Set(fields.filter((f) => DATE_TYPES.has(f.type)).map((f) => f.name.toLowerCase()));
  const parts = s.filters.map((c) =>
    c.op === "~" ? contains(c) : `${c.veld} ${c.op === "!=" ? "<>" : c.op} ${dates.has(c.veld.toLowerCase()) && ISO_DAY.test(c.waarde) ? `DATE '${c.waarde}'` : literal(c.waarde, numeric.get(c.veld.toLowerCase()))}`,
  );
  if (s.where) parts.push(`(${s.where})`);
  return parts.join(" AND ") || "1=1";
}

/** ArcGIS answers errors with HTTP 200 and an `error` object. Code 400 = bad query (field names, SQL). */
function check<T extends ArcgisError>(j: T | null, url: string): Effect.Effect<T, ToolInputError | UpstreamError> {
  if (!j) return Effect.fail(lacking("no object", url, SOURCE));
  if (!j.error) return Effect.succeed(j);
  const msg = `ArcGIS: ${j.error.message ?? "error"} ${(j.error.details ?? []).join(" ")}`.trim();
  if (j.error.code === 400) return Effect.fail(inputError(msg, "Check field names and values with overheid_query schema: true."));
  // another code in a 200 answer is the server's own failure: a status error (5xx-like codes count as such)
  return Effect.fail(new UpstreamError({ source: SOURCE, status: j.error.code ?? 0, message: msg, url, reason: "status" }));
}

type ServiceDoc = ArcgisError & { layers?: { id: number; name?: string }[]; tables?: { id: number; name?: string }[] };
type LayerDoc = ArcgisError & {
  name?: string;
  geometryType?: string;
  maxRecordCount?: number;
  advancedQueryCapabilities?: { supportsPagination?: boolean };
  fields?: ArcgisField[] | null;
};

/** The layers and tables of a service. An answer without either list says nothing to choose from, and is not stored. */
function layersOf(svc: ServiceDoc, url: string): Effect.Effect<{ id: number; name: string }[], UpstreamError> {
  if (!svc.layers && !svc.tables) return Effect.fail(lacking("no layers", url, SOURCE));
  return Effect.succeed([...(svc.layers ?? []), ...(svc.tables ?? [])].map((x) => ({ id: x.id, name: x.name ?? "" })));
}

/** A FeatureServer/MapServer URL → its layer URL (by `layer` id or name, or the only one). */
const layerUrl = Effect.fn("overheid.layerUrl")(function* (url: string, laag: string | undefined): Effect.fn.Return<string, ToolFailure, Upstream | Cache> {
  const svcUrl = `${url}?f=json`;
  const fetch = getJson<ServiceDoc>(svcUrl).pipe(
    Effect.flatMap((j) => check(j, svcUrl)),
    Effect.flatMap((svc) => layersOf(svc, svcUrl)),
  );
  const layers = yield* cachedFor("arcgis-service", svcUrl, DAY, fetch);
  const want = laag?.toLowerCase();
  const l = want ? layers.find((x) => String(x.id) === laag || x.name.toLowerCase() === want) : layers.length === 1 ? layers[0] : undefined;
  if (!l) return yield* inputError("choose a layer with `layer`", `Layers: ${layers.map((x) => `${x.id}=${x.name}`).join(", ")}`);
  return `${url}/${l.id}`;
});

/**
 * What a layer says of itself. It always sends its `fields`: null for a group layer, null or empty for a raster layer
 * (2027-01-02). An answer without them is damaged, and is not stored.
 */
function described(j: LayerDoc, url: string): Effect.Effect<LayerInfo, UpstreamError> {
  return j.fields === null || Array.isArray(j.fields) ? Effect.succeed(layerInfo(j)) : Effect.fail(lacking("no fields", url, SOURCE));
}

function layerInfo(j: LayerDoc): LayerInfo {
  return {
    name: j.name ?? null,
    geometryType: j.geometryType ?? null,
    maxRecordCount: j.maxRecordCount ?? null,
    pagination: j.advancedQueryCapabilities?.supportsPagination ?? null,
    fields: (j.fields ?? []).map((f) => ({ name: f.name, type: f.type, ...(f.alias ? { alias: f.alias } : {}) })),
  };
}

const arcgisLayer = Effect.fn("overheid.arcgisLayer")(function* (endpoint: string, laag?: string): Effect.fn.Return<{ url: string; info: LayerInfo }, ToolFailure, Upstream | Cache> {
  const bare = endpoint.replace(TRAILING_QUERY, "");
  const url = SERVICE.test(bare) ? yield* layerUrl(bare, laag) : bare;
  const infoUrl = `${url}?f=json`;
  const fetch = getJson<LayerDoc>(infoUrl).pipe(
    Effect.flatMap((j) => check(j, infoUrl)),
    Effect.flatMap((j) => described(j, infoUrl)),
  );
  const info = yield* cachedFor("arcgis-layer", infoUrl, DAY, fetch);
  return { url, info };
});

type Features = NonNullable<ArcgisQuery["features"]>;

function attributes(features: Features): Row[] {
  const out: Row[] = [];
  for (const f of features as { attributes?: Row }[]) out.push(f.attributes ?? {});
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

function baseParams(s: Spec, fields: readonly ArcgisField[]): Record<string, string> {
  return {
    where: arcgisWhere(s, fields),
    f: "json",
    ...(s.bbox ? { geometry: s.bbox.join(","), geometryType: "esriGeometryEnvelope", inSR: "4326", spatialRel: "esriSpatialRelIntersects" } : {}),
  };
}

function laagOf(laag: string | undefined): { laag?: string } {
  return laag ? { laag } : {};
}

function arcgisQuery(u: string): Effect.Effect<ArcgisQuery, ToolFailure, Upstream> {
  return Effect.flatMap(getJson<ArcgisQuery>(u, { timeoutMs: TIMEOUT_MS }), (j) => check(j, u));
}

/** A query for rows, groups or statistics: a server without any sends an empty list. */
function arcgisFeatures(u: string): Effect.Effect<ArcgisQuery & { features: Features }, ToolFailure, Upstream> {
  return Effect.flatMap(arcgisQuery(u), (j) => holding(j, { rows: "features" }, u, SOURCE));
}

function arcgisCount(l: Layer): Effect.Effect<Result, ToolFailure, Upstream> {
  const u = `${l.url}/query?${new URLSearchParams({ ...l.base, returnCountOnly: "true" })}`;
  return Effect.flatMap(arcgisQuery(u), (j) => Effect.map(countIn(j.count, u, SOURCE), (totaal) => ({ request: u, totaal, rijen: [], ...laagOf(l.laag) })));
}

function statistics(l: Layer, agg: Agg): string {
  return JSON.stringify([{ statisticType: agg.fn, onStatisticField: agg.veld ?? l.oid ?? "OBJECTID", outStatisticFieldName: aggName(agg) }]);
}

/** An aggregate without group: one statistics row, and the row count beside it when asked. */
const arcgisAggregate = Effect.fn("overheid.arcgisAggregate")(function* (l: Layer, s: Spec, agg: Agg): Effect.fn.Return<Result, ToolFailure, Upstream> {
  const u = `${l.url}/query?${new URLSearchParams({ ...l.base, outStatistics: statistics(l, agg) })}`;
  const count = s.count ? Effect.map(arcgisCount(l), (r) => r.totaal) : Effect.succeed(undefined);
  const [j, totaal] = yield* Effect.all([arcgisFeatures(u), count], { concurrency: 2 });
  const rows = attributes(j.features);
  // over no features some servers answer no statistics row: the other backends answer one with null
  return { request: u, ...(totaal === undefined ? {} : { totaal }), rijen: rows.length ? rows : [{ [aggName(agg)]: null }], ...laagOf(l.laag) };
});

/** Which cut the groups ran into: our limit (limit or offset shows more) or the server's own cap (neither does). */
function groupsNote(n: number, to: number, serverCut: boolean): string | undefined {
  if (serverCut && n <= to) return `de server geeft niet meer dan ${n} groepen: verklein met filter of where`;
  return n > to ? GROUPS_CUT : undefined;
}

/** group: outStatistics + groupByFieldsForStatistics, ordered by the aggregate (largest first) unless asked otherwise. */
function arcgisGroup(l: Layer, s: Spec, group: readonly string[]): Effect.Effect<Result, ToolFailure, Upstream> {
  const agg = s.agg ?? { fn: "count" };
  const u = `${l.url}/query?${new URLSearchParams({
    ...l.base,
    outStatistics: statistics(l, agg),
    groupByFieldsForStatistics: group.join(","),
    orderByFields: `${s.order?.veld ?? aggName(agg)} ${s.order && !s.order.desc ? "ASC" : "DESC"}`,
  })}`;
  const from = s.offset ?? 0;
  return Effect.map(arcgisFeatures(u), (j) => {
    const all = attributes(j.features);
    const note = groupsNote(all.length, from + s.limit, Boolean(j.exceededTransferLimit));
    return { request: u, rijen: all.slice(from, from + s.limit), ...laagOf(l.laag), ...notesOf(note ? [note] : []) };
  });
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

/**
 * The server's own word, not the page size: a layer without maxRecordCount may page below the size asked for, so a
 * short page is not the last one.
 */
function hasMore(j: ArcgisQuery, got: number): boolean {
  return got > 0 && Boolean(j.exceededTransferLimit || j.properties?.exceededTransferLimit);
}

/**
 * A layer without maxRecordCount that sends no flag at all tells nothing about a short page: the count does.
 */
function silentShort(l: Layer, j: ArcgisQuery, got: number, asked: number): boolean {
  if (l.info.maxRecordCount !== null || got === 0 || got >= asked) return false;
  return j.exceededTransferLimit === undefined && j.properties?.exceededTransferLimit === undefined;
}

/** Why paging must stop early with only the first `n` rows, as a note for the answer. */
export function pagingNote(t: Taken, more: boolean, pages: boolean, n: number): string | undefined {
  // a whole page seen before: the server ignored resultOffset and sent the first page again
  if (t.dupes > 0 && t.fresh === 0) return `server negeert resultOffset (paging): alleen de eerste ${n} rijen; verfijn met filter, where of bbox`;
  if (more && !pages) return `laag ondersteunt geen paging: alleen de eerste ${n} rijen (maxRecordCount); verfijn met filter, where of bbox`;
  return undefined;
}

/** Most requests spent on a server with a low page cap. */
const MAX_PAGES = 100;

/** A first page so small that filling the limit would take more than MAX_PAGES requests. */
function capNote(firstOfMore: boolean, got: number, left: number, n: number): string | undefined {
  if (!firstOfMore || 1 + Math.ceil(left / got) <= MAX_PAGES) return undefined;
  return `server geeft maar ${got} rijen per keer: alleen de eerste ${n} rijen, resultaat onvolledig; verfijn met filter, where of bbox`;
}

/** The page as text when its rows carry no id: the same page twice then shows that resultOffset is ignored. */
function contentKey(got: readonly Row[], idOf: (r: Row) => unknown): string | undefined {
  return got.length && got.every((r) => (idOf(r) ?? undefined) === undefined) ? JSON.stringify(got) : undefined;
}

/** `take`, except that a page without ids equal to the one before counts as duplicates only. */
function takeNew(rows: Row[], seen: Set<unknown>, got: readonly Row[], idOf: (r: Row) => unknown, limit: number, repeated: boolean): Taken {
  return repeated ? { fresh: 0, dupes: got.length } : take(rows, seen, got, idOf, limit);
}

/** The count, or undefined when the server refuses it or leaves it out: the rows already read must not be lost for it. */
function countOrUnknown(l: Layer): Effect.Effect<number | undefined, never, Upstream> {
  return arcgisCount(l).pipe(
    Effect.map((r) => r.totaal),
    Effect.orElseSucceed(() => undefined),
  );
}

/** The layer's count, asked at most once per answer, for a server that sends no flag. */
interface LazyCount {
  total?: number;
}

/** Whether rows lie past `off`. A server that refuses the count leaves that unknown, with a note. */
const countSaysMore = Effect.fn("overheid.countSaysMore")(function* (l: Layer, c: LazyCount, off: number, n: number, notes: string[]): Effect.fn.Return<boolean, never, Upstream> {
  const total = (c.total ??= yield* countOrUnknown(l));
  if (total === undefined) notes.push(`de server meldt niet of er meer dan ${n} rijen zijn`);
  return off < (total ?? 0);
});

const fetchRows = Effect.fn("overheid.fetchRows")(function* (l: Layer, s: Spec, p: RowPlan): Effect.fn.Return<{ first: string; rows: Row[]; notes: string[] }, ToolFailure, Upstream> {
  const rows: Row[] = [];
  const seen = new Set<unknown>();
  const notes: string[] = [];
  const idOf = rowId(Boolean(s.geo), l.oid);
  let first = "";
  const count: LazyCount = {};
  let last: string | undefined;
  // sequential on purpose: each page depends on whether the previous one said there is more
  for (let off = s.offset ?? 0; rows.length < s.limit; ) {
    // without an object id a repeated page is only recognised when every page is asked at the same size
    const asked = l.oid ? Math.min(p.page, s.limit - rows.length) : p.page;
    const u = rowUrl(l, p, off, asked);
    first ||= u;
    const j = yield* arcgisFeatures(u);
    const got: Row[] = s.geo ? (j.features as Row[]) : attributes(j.features);
    const page = contentKey(got, idOf);
    const taken = takeNew(rows, seen, got, idOf, s.limit, page !== undefined && page === last);
    last = page;
    off += got.length;
    let more = hasMore(j, got.length);
    if (!more && silentShort(l, j, got.length, asked)) more = yield* countSaysMore(l, count, off, rows.length, notes);
    const note = pagingNote(taken, more, p.pages, rows.length) ?? capNote(more && u === first, got.length, s.limit - rows.length, rows.length);
    if (note) notes.push(note);
    if (note || !more) break;
  }
  return { first, rows, notes };
});

function withoutField(rows: Row[], field: string | undefined): Row[] {
  if (!field) return rows;
  return rows.map((r) => {
    const o: Row = {};
    for (const k in r) if (k !== field) setKey(o, k, r[k]);
    return o;
  });
}

const arcgisRows = Effect.fn("overheid.arcgisRows")(function* (l: Layer, s: Spec): Effect.fn.Return<Result, ToolFailure, Upstream> {
  const p = rowPlan(l, s);
  if (!p.pages && s.offset)
    return yield* inputError(`layer ${l.laag ?? l.url} does not support paging (no resultOffset)`, "Narrow with filter, where or bbox instead of offset.");
  const r = yield* fetchRows(l, s, p);
  const meer = r.notes.length > 0 || r.rows.length >= s.limit;
  return { request: r.first, rijen: withoutField(r.rows, p.extraOid), ...laagOf(l.laag), ...notesOf(r.notes), ...(meer ? { meer } : {}) };
});

export const arcgis = Effect.fn("overheid.arcgis")(function* (endpoint: string, s: Spec): Effect.fn.Return<Result, ToolFailure, Upstream | Cache> {
  const { url, info } = yield* arcgisLayer(endpoint, s.laag);
  const l: Layer = { url, info, laag: info.name ?? undefined, oid: oidField(info.fields), base: baseParams(s, info.fields) };
  if (s.agg && aggregateOnly(s)) return yield* arcgisAggregate(l, s, s.agg);
  if (s.count && !s.group) return yield* arcgisCount(l);
  if (s.group) return yield* arcgisGroup(l, s, s.group);
  return yield* arcgisRows(l, s);
});

export function arcgisSchema(endpoint: string, laag?: string): Effect.Effect<Row, ToolFailure, Upstream | Cache> {
  return Effect.map(arcgisLayer(endpoint, laag), ({ info }) => ({
    naam: info.name,
    geometrie: info.geometryType,
    maxRecordCount: info.maxRecordCount,
    velden: info.fields.map((f) => ({ veld: f.name, type: f.type.replace("esriFieldType", "").toLowerCase(), titel: f.alias ?? null })),
  }));
}
