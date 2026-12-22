/**
 * Table metadata (dimensions, measures) and code lists (codes + hierarchy groups), normalized over v4 and v3.
 * Cached per table until the catalog reports a newer `Modified` (30-day TTL as an upper bound).
 */
import { Effect } from "effect";
import { Cache, type CacheRoute } from "../../core/cache/cache.ts";
import { inputError, UpstreamError, type ToolInputError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import type { Memo } from "../../core/memo.ts";
import { qs, type ODataPage, type RawRow } from "../../lib/odata.ts";
import { slug } from "../../lib/text.ts";
import { findTable } from "./catalog.ts";
import { CBS, cbsJson, SOURCE_ID, V3_DERDEN, V4, v4All, type CbsError } from "./http.ts";
import { v3Fetch } from "./v3.ts";
import type { CatEntry, Code, CodeList, Dim, Group, Loaded, Measure, Meta } from "./types.ts";

/** Metadata and code lists live until the table changes; this TTL only bounds unused entries. */
export const META_TTL_S = 30 * 86_400;
const DEFAULT_SELECTION = /(\w+) eq '([^']*)'/g;
const DIM_TYPE = /Dimension$|^GeoDetail$/;

/** Unique, readable column names: title slug; prefixed with the group when titles repeat. */
export function measureKeys(ms: Omit<Measure, "key">[]): Measure[] {
  const slugs = ms.map((m) => slug(m.title));
  const count = new Map<string, number>();
  for (const s of slugs) count.set(s, (count.get(s) ?? 0) + 1);
  const used = new Set<string>();
  const out: Measure[] = [];
  for (let i = 0; i < ms.length; i++) {
    const m = ms[i] as Omit<Measure, "key">;
    let k = slugs[i] || slug(m.id);
    if ((count.get(k) ?? 0) > 1 && m.group) k = `${slug(m.group.split(" › ").pop() ?? "")}_${k}`;
    let kk = k;
    for (let n = 2; used.has(kk); n++) kk = `${k}_${n}`;
    used.add(kk);
    out.push({ ...m, key: kk });
  }
  return out;
}

function groupPath(groups: Map<string, { title: string; parent: string | null }>, id?: string | null): string | undefined {
  const parts: string[] = [];
  let g = id ? groups.get(id) : undefined;
  for (let n = 0; g && n < 8; n++) {
    parts.push(g.title.trim());
    g = g.parent ? groups.get(g.parent) : undefined;
  }
  return parts.length ? parts.reverse().join(" › ") : undefined;
}

export function v4Base(m: { id: string; catalog?: string }): string {
  return `${V4}/${m.catalog ?? "CBS"}/${m.id}`;
}

function bronOf(e: CatEntry): string {
  return e.host === V3_DERDEN
    ? `https://dataderden.cbs.nl/ODataApi/OData/${e.id}`
    : `https://opendata.cbs.nl/statline/#/CBS/${e.lang}/dataset/${e.id}/table`;
}

/** Services of the metadata lookups: the catalog (memo, cache) and the fetches. */
export type MetaServices = Upstream | Cache | Memo;
export type MetaError = CbsError | ToolInputError;

/** `fetch` through the cbs cache under `key`, fresh for the metadata TTL while `valid` holds (the table's Modified). */
export const cachedMeta = Effect.fn("cbs.cachedMeta")(function* <A, E, R>(key: string, valid: (v: A) => boolean, fetch: Effect.Effect<A, E, R>): Effect.fn.Return<A, E | UpstreamError, R | Cache> {
  const cache = yield* Cache;
  const route: CacheRoute<A> = { source: SOURCE_ID, key, ttlSeconds: META_TTL_S, valid };
  return yield* cache.cached(route, fetch);
});

/**
 * Normalized metadata for a table: v4 unless the table isn't there, `forceV3`, or v4 lags v3 (then v3 with a
 * `note`; `forceV4` keeps v4). Cached until the catalog shows a newer Modified.
 */
export const getMeta = Effect.fn("cbs.getMeta")(function* (id: string, forceV3 = false, forceV4 = false): Effect.fn.Return<Meta, MetaError, MetaServices> {
  const e = yield* findTable(id);
  const backend = (e.v4 || (forceV4 && e.v4Behind)) && !forceV3 ? "v4" : "v3";
  // a value built from a failed optional part is answered but not stored (valid is checked before storing)
  // v4 metadata stored without `shape` 2 lacks PresentationType
  const fresh = (m: Meta): boolean => m.stamp === e.stamp && !m.partial && (m.backend !== "v4" || m.shape === 2);
  const meta = yield* cachedMeta<Meta, CbsError, Upstream>(`meta:${backend}:${e.id}`, fresh, backend === "v4" ? metaV4(e) : metaV3(e));
  const { partial: _partial, ...whole } = meta;
  return lagNote(e, backend, whole);
});

/** A table where v4 lags v3: the metadata with a note on which backend serves it and what that means. */
function lagNote(e: CatEntry, backend: "v4" | "v3", meta: Meta): Meta {
  if (!e.v4Behind) return meta;
  const lag = `datasets.cbs.nl (v4) lags opendata.cbs.nl (v3) for ${e.id} (v4 changed ${e.v4Behind}, v3 ${e.modified}) and can miss the newest periods`;
  const note =
    backend === "v3"
      ? `${lag}; served from v3, so measure ids are v3 keys`
      : `${lag}; served from v4 because the measures were v4 ids — use v3 keys (cbs_table_info ${e.id}) for the newest periods`;
  return { ...meta, note };
}

interface V4Properties {
  Title?: string;
  Summary?: string;
  Status?: string;
  TemporalCoverage?: string;
  Frequency?: string;
  LongDescription?: string;
}

interface V4Dimension {
  Identifier: string;
  Title: string;
  Kind: string;
  ContainsGroups?: boolean;
  MapYear?: string | null;
}

interface V4MeasureCode {
  Identifier: string;
  Title: string;
  Unit?: string | null;
  Decimals?: number | null;
  DataType?: string | null;
  MeasureGroupId?: string | null;
  PresentationType?: string | null;
}

interface V4Group {
  Id: string;
  Title: string;
  ParentId?: string | null;
}

/** Core's wording for a server that says it will not run the query (odata.ts `NOT_SUPPORTED`; src/core stays untouched). */
const NOT_SUPPORTED = /not (allowed|supported|valid)/i;
/** Core's refusal of a body that is not JSON (an HTML maintenance page): the server may be fine on the next try. */
const INVALID_JSON = /^invalid JSON from /;

/**
 * A definitive answer: the server says no (a 4xx other than 408/429, or a 500 that calls the query unsupported) or we
 * refused the request. Nothing a retry would change. A body that is not JSON is not definitive.
 */
function definitive(e: CbsError): boolean {
  if (!(e instanceof UpstreamError)) return false;
  if (e.reason === "refused") return !INVALID_JSON.test(e.message);
  if (e.reason !== "status") return false;
  if (e.status === 500) return NOT_SUPPORTED.test(e.message);
  return e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429;
}

/** An optional part: what it gave, empty when it failed; `partial` when the failure may pass (so the result must not be stored). */
interface Optional<T> {
  value: T;
  partial: boolean;
}

/** An optional metadata part: a failed fetch counts as empty (measure groups only label columns), partial unless definitive. */
function optional<T, R>(fetch: Effect.Effect<T, CbsError, R>, empty: T): Effect.Effect<Optional<T>, never, R> {
  return Effect.match(fetch, { onSuccess: (value): Optional<T> => ({ value, partial: false }), onFailure: (e): Optional<T> => ({ value: empty, partial: !definitive(e) }) });
}

/** The v4 Properties fields the metadata reads; LongDescription (large HTML) is left to cbs_methodology. */
const PROPERTIES_SELECT = "Title,Summary,Status,TemporalCoverage,Frequency";

const metaV4 = Effect.fn("cbs.metaV4")(function* (e: CatEntry): Effect.fn.Return<Meta, CbsError, Upstream> {
  const b = v4Base({ id: e.id, catalog: e.catalog });
  const [props, dims, mcodes, mgroups] = yield* Effect.all(
    [
      cbsJson<V4Properties>(`${b}/Properties${qs({ $select: PROPERTIES_SELECT })}`),
      cbsJson<ODataPage<V4Dimension>>(`${b}/Dimensions`),
      cbsJson<ODataPage<V4MeasureCode>>(`${b}/MeasureCodes${qs({ $select: "Identifier,Title,Unit,Decimals,DataType,MeasureGroupId,PresentationType" })}`),
      optional(cbsJson<ODataPage<V4Group>>(`${b}/MeasureGroups${qs({ $select: "Id,Title,ParentId" })}`), { value: [] }),
    ],
    { concurrency: 4 },
  );
  const meta = v4Meta(e, props, { dims: dims.value, mcodes: mcodes.value, mgroups: mgroups.value.value });
  if (mgroups.partial) meta.partial = true;
  return meta;
});

/** v4 Properties, Dimensions, MeasureCodes and MeasureGroups → the normalized metadata. */
function v4Meta(e: CatEntry, props: V4Properties, p: { dims: V4Dimension[]; mcodes: V4MeasureCode[]; mgroups: V4Group[] }): Meta {
  const g = new Map<string, { title: string; parent: string | null }>();
  for (const x of p.mgroups) g.set(x.Id, { title: x.Title, parent: x.ParentId ?? null });
  const meta: Meta = {
    id: e.id,
    backend: "v4",
    shape: 2,
    host: e.host,
    catalog: e.catalog,
    title: props.Title?.trim() ?? e.title,
    modified: e.modified,
    stamp: e.stamp,
    status: props.Status ?? e.status,
    dims: p.dims.map((d) => ({ id: d.Identifier, title: d.Title, kind: d.Kind, groups: !!d.ContainsGroups, mapYear: d.MapYear || null })),
    measures: measureKeys(
      p.mcodes.map((m) =>
        measureOf({ id: m.Identifier, title: m.Title, group: groupPath(g, m.MeasureGroupId), unit: m.Unit, decimals: m.Decimals, type: m.DataType, presentation: m.PresentationType }),
      ),
    ),
    bron: bronOf(e),
  };
  setCoverage(meta, { summary: props.Summary?.trim(), period: props.TemporalCoverage ?? e.period, freq: props.Frequency ?? e.freq });
  return meta;
}

const REAL_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** `{ gewijzigd }` for a catalog date, nothing when the row had none (`String(undefined).slice(0, 10)` is "undefined"). */
export function gewijzigdOf(modified: string | undefined): { gewijzigd?: string } {
  return modified !== undefined && REAL_DATE.test(modified) ? { gewijzigd: modified } : {};
}

/** A measure (without its column key) from either backend's fields; absent fields stay absent. */
interface MeasureFields {
  id: string;
  title: string;
  group: string | undefined;
  unit: string | null | undefined;
  decimals: number | null | undefined;
  type: string | null | undefined;
  /** v4 only. */
  presentation?: string | null | undefined;
}

export function measureOf(f: MeasureFields): Omit<Measure, "key"> {
  const out: Omit<Measure, "key"> = { id: f.id, title: f.title.trim() };
  if (f.group) out.group = f.group;
  if (f.unit != null) out.unit = f.unit;
  if (f.decimals != null) out.decimals = f.decimals;
  if (f.type != null) out.type = f.type;
  if (f.presentation === "Relative") out.relative = true;
  return out;
}

/** Summary, period coverage and frequency, when known. */
function setCoverage(meta: Meta, c: { summary: string | undefined; period: string | undefined; freq: string | undefined }): void {
  if (c.summary) meta.summary = c.summary;
  if (c.period) meta.period = c.period;
  if (c.freq) meta.freq = c.freq;
}

interface V3TableInfo {
  Title?: string;
  Summary?: string;
  OutputStatus?: string;
  Period?: string;
  Frequency?: string;
  DefaultSelection?: string;
  Description?: string;
}

export interface V3DataProperty {
  ID: number | string;
  ParentID?: number | string | null;
  Type: string;
  Key: string;
  Title: string;
  Unit?: string | null;
  Decimals?: number | null;
  Datatype?: string | null;
  MapYear?: string | null;
}

const metaV3 = Effect.fn("cbs.metaV3")(function* (e: CatEntry): Effect.fn.Return<Meta, CbsError, Upstream> {
  const p = `${e.host}/ODataApi/OData/${e.id}`;
  const [info, props] = yield* Effect.all(
    [cbsJson<ODataPage<V3TableInfo>>(`${p}/TableInfos?$format=json`), cbsJson<ODataPage<V3DataProperty>>(`${p}/DataProperties?$format=json`)],
    { concurrency: "unbounded" },
  );
  const ti: V3TableInfo = info.value[0] ?? {};
  const { dims, topics } = v3Properties(props.value);
  const meta: Meta = {
    id: e.id,
    backend: "v3",
    host: e.host,
    catalog: e.catalog,
    title: ti.Title?.trim() ?? e.title,
    modified: e.modified,
    stamp: e.stamp,
    status: ti.OutputStatus ?? e.status,
    dims,
    measures: measureKeys(topics),
    defaults: parseDefaultSelection(ti.DefaultSelection ?? ""),
    bron: bronOf(e),
  };
  setCoverage(meta, { summary: ti.Summary?.trim(), period: ti.Period ?? e.period, freq: ti.Frequency ?? e.freq });
  return meta;
});

function parentId(x: V3DataProperty): string | null {
  return x.ParentID == null ? null : String(x.ParentID);
}

/** v3 DataProperties → dimensions and topics (measures), topic groups resolved to " › " paths. */
export function v3Properties(props: readonly V3DataProperty[]): { dims: Dim[]; topics: Omit<Measure, "key">[] } {
  const groups = new Map<string, { title: string; parent: string | null }>();
  for (const x of props) if (x.Type === "TopicGroup") groups.set(String(x.ID), { title: x.Title, parent: parentId(x) });
  const dims: Dim[] = [];
  const topics: Omit<Measure, "key">[] = [];
  for (const x of props) {
    if (DIM_TYPE.test(x.Type)) dims.push({ id: x.Key, title: x.Title, kind: x.Type === "GeoDetail" ? "GeoDetailDimension" : x.Type, mapYear: x.MapYear ?? null });
    else if (x.Type === "Topic")
      topics.push(measureOf({ id: x.Key, title: x.Title, group: groupPath(groups, parentId(x)), unit: x.Unit, decimals: x.Decimals, type: x.Datatype }));
  }
  return { dims, topics };
}

/** v3 TableInfos.DefaultSelection "$filter=((Geslacht eq 'T001038')) and …" → codes per dimension. */
export function parseDefaultSelection(s: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const m of s.matchAll(DEFAULT_SELECTION)) {
    const dim = m[1] as string;
    (out[dim] ??= []).push((m[2] as string).trim());
  }
  return out;
}

interface StoredCodes extends CodeList {
  stamp: string;
  /** An optional part failed non-definitively: answered, never stored. */
  partial?: true;
}

/** Codes (+ hierarchy groups) of one dimension. Cached with the table's Modified. */
export const getCodes = Effect.fn("cbs.getCodes")(function* (meta: Meta, dimId: string): Effect.fn.Return<CodeList, CbsError | ToolInputError, Upstream | Cache> {
  const d = meta.dims.find((x) => x.id === dimId); // a handful of dimensions
  if (!d) return yield* inputError(`${meta.id} has no dimension ${dimId}`, `Dimensions: ${meta.dims.map((x) => x.id).join(", ")} (see cbs_table_info).`);
  const stored = yield* cachedMeta<StoredCodes, CbsError, Upstream | Cache>(
    `codes2:${meta.backend}:${meta.id}:${dimId}`,
    (v) => v.stamp === meta.stamp && !v.partial,
    meta.backend === "v4" ? codesV4(meta, d) : codesV3(meta, d),
  );
  const out: CodeList = { codes: stored.codes, groups: stored.groups };
  if (stored.width !== undefined) out.width = stored.width;
  return out;
});

/** The code list of a dimension from what the caller has loaded for this very Meta, else read (and remembered there). */
export const loadedCodes = Effect.fn("cbs.loadedCodes")(function* (loaded: Loaded | undefined, meta: Meta, dimId: string): Effect.fn.Return<CodeList, CbsError | ToolInputError, Upstream | Cache> {
  const have = loaded?.meta === meta ? loaded.cls[dimId] : undefined;
  if (have) return have;
  const cl = yield* getCodes(meta, dimId);
  if (loaded?.meta === meta) loaded.cls[dimId] = cl;
  return cl;
});

/** Abolished regions are marked in the code description; fetch just their ids (a few KB) next to the code list. */
const ABOLISHED_FILTER = "startswith(Description,'Opgeheven per')";

/** Ids of abolished codes of a GeoDimension (empty for other kinds, or when the server refuses the filter). */
function abolished(d: Dim, fetchIds: Effect.Effect<RawRow[], CbsError, Upstream>, key: string): Effect.Effect<Optional<Set<string>>, never, Upstream> {
  if (d.kind !== "GeoDimension") return Effect.succeed({ value: new Set(), partial: false });
  const ids = Effect.map(fetchIds, (rows) => {
    const out = new Set<string>();
    for (const r of rows) out.add(String(r[key]).trim());
    return out;
  });
  // only a lookup preference: never fail the code list over it
  return optional(ids, new Set<string>());
}

const codesV4 = Effect.fn("cbs.codesV4")(function* (meta: Meta, d: Dim): Effect.fn.Return<StoredCodes, CbsError, Upstream> {
  const b = v4Base(meta);
  const sel = d.kind === "TimeDimension" ? "Identifier,Title,DimensionGroupId,Status" : "Identifier,Title,DimensionGroupId";
  const [codes, groups, gone] = yield* Effect.all(
    [
      v4All<RawRow>(`${b}/${d.id}Codes${qs({ $select: sel })}`),
      d.groups ? v4All<RawRow>(`${b}/${d.id}Groups${qs({ $select: "Id,Title,ParentId" })}`) : Effect.succeed<RawRow[]>([]),
      abolished(d, v4All<RawRow>(`${b}/${d.id}Codes${qs({ $filter: ABOLISHED_FILTER, $select: "Identifier" })}`), "Identifier"),
    ],
    { concurrency: "unbounded" },
  );
  const out: StoredCodes = {
    stamp: meta.stamp,
    codes: codes.map((c) => v4Code(c, gone.value)),
    groups: groups.map((g): Group => ({ id: String(g.Id), title: String(g.Title ?? g.Id).trim(), parent: g.ParentId == null ? null : String(g.ParentId) })),
  };
  if (gone.partial) out.partial = true;
  return out;
});

function v4Code(c: RawRow, gone: ReadonlySet<string>): Code {
  const code: Code = { id: String(c.Identifier), title: String(c.Title ?? c.Identifier).trim(), group: c.DimensionGroupId == null ? null : String(c.DimensionGroupId) };
  if (c.Status) code.status = String(c.Status);
  if (gone.has(code.id)) code.opgeheven = true;
  return code;
}

function v3Select(d: Dim): string {
  if (d.kind === "TimeDimension") return "Key,Title,Status";
  return d.kind === "GeoDetailDimension" ? "Key,Title" : "Key,Title,CategoryGroupID";
}

/** The table's CategoryGroups (all dimensions), one cached entry: a table with five dimensions asks once, not five times. */
function groupsV3(meta: Meta): Effect.Effect<RawRow[], CbsError, Upstream | Cache> {
  const fetch = Effect.map(cbsJson<ODataPage<RawRow>>(`${meta.host}/ODataApi/OData/${meta.id}/CategoryGroups?$format=json`), (p) => ({ stamp: meta.stamp, rows: p.value }));
  // a failure propagates out of the cached effect: nothing is stored, the caller classifies it. So a definitive failure
  // (404) is not stored under groups:v3: either: each dimension's cold code-list load asks once more, and then the
  // code lists themselves are stored.
  return Effect.map(
    cachedMeta<{ stamp: string; rows: RawRow[] }, CbsError, Upstream>(`groups:v3:${meta.id}`, (v) => v.stamp === meta.stamp, fetch),
    (v) => v.rows,
  );
}

const codesV3 = Effect.fn("cbs.codesV3")(function* (meta: Meta, d: Dim): Effect.fn.Return<StoredCodes, CbsError, Upstream | Cache> {
  const api = `${meta.host}/ODataApi/OData/${meta.id}`;
  const [codes, cg, gone] = yield* Effect.all(
    [
      v3Fetch<RawRow>(`${api}/${d.id}${qs({ $select: v3Select(d), $format: "json" })}`, CBS),
      optional(groupsV3(meta), []),
      abolished(d, Effect.map(cbsJson<ODataPage<RawRow>>(`${api}/${d.id}${qs({ $filter: ABOLISHED_FILTER, $select: "Key", $format: "json" })}`), (p) => p.value), "Key"),
    ],
    { concurrency: "unbounded" },
  );
  const out = v3Codes(meta, d, codes, cg.value, gone.value);
  if (cg.partial || gone.partial) out.partial = true;
  return out;
});

/** v3 codes (space-padded keys: their width is kept) and the CategoryGroups of dimension `d`. */
function v3Codes(meta: Meta, d: Dim, codes: readonly RawRow[], cg: readonly RawRow[], gone: ReadonlySet<string>): StoredCodes {
  const groups: Group[] = [];
  for (const g of cg)
    if (g.DimensionKey === d.id) groups.push({ id: String(g.ID), title: String(g.Title ?? g.ID).trim(), parent: g.ParentID == null ? null : String(g.ParentID) });
  let width = 0;
  const out: Code[] = [];
  for (const c of codes) {
    const key = String(c.Key);
    if (key.length > width) width = key.length;
    const code: Code = { id: key.trim(), title: String(c.Title ?? key).trim(), group: c.CategoryGroupID == null ? null : String(c.CategoryGroupID) };
    if (c.Status) code.status = String(c.Status);
    if (gone.has(code.id)) code.opgeheven = true;
    out.push(code);
  }
  return { stamp: meta.stamp, width, codes: out, groups };
}

/**
 * Long methodology text (HTML) of a table, cached with the table's Modified. A request of its own (`$select=LongDescription`)
 * on purpose: the large HTML stays out of every metadata fetch and of the stored metadata, and only cbs_methodology pays for it.
 */
export function getDescription(meta: Meta): Effect.Effect<string, CbsError, Upstream | Cache> {
  const fetch: Effect.Effect<string, CbsError, Upstream> =
    meta.backend === "v4"
      ? Effect.map(cbsJson<V4Properties>(`${v4Base(meta)}/Properties${qs({ $select: "LongDescription" })}`), (p) => p.LongDescription ?? "")
      : Effect.map(cbsJson<ODataPage<V3TableInfo>>(`${meta.host}/ODataApi/OData/${meta.id}/TableInfos?$format=json`), (p) => p.value[0]?.Description ?? "");
  const stored = cachedMeta<{ stamp: string; text: string }, CbsError, Upstream>(
    `toelichting:${meta.backend}:${meta.id}`,
    (v) => v.stamp === meta.stamp,
    Effect.map(fetch, (text) => ({ stamp: meta.stamp, text })),
  );
  return Effect.map(stored, (v) => v.text);
}
