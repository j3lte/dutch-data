/**
 * Table metadata (dimensions, measures) and code lists (codes + hierarchy groups), normalized over v4 and v3.
 * Cached per table until the catalog reports a newer `Modified` (30-day TTL as an upper bound).
 */
import { cached } from "../../../cache.ts";
import { ToolInputError } from "../../../errors.ts";
import { findTable } from "./catalog.ts";
import { getJson, qs, type ODataPage, type RawRow } from "../../../lib/odata.ts";
import { v3Fetch } from "./v3.ts";
import { slug } from "../../../lib/text.ts";
import { CBS, SOURCE_ID, V3_DERDEN, V4, v4All } from "./http.ts";
import type { CatEntry, Code, CodeList, Dim, Group, Measure, Meta } from "../types.ts";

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

/**
 * Normalized metadata for a table: v4 unless the table isn't there, `forceV3`, or v4 lags v3 (then v3 with a
 * `note`; `forceV4` keeps v4). Cached until the catalog shows a newer Modified.
 */
export async function getMeta(id: string, forceV3 = false, forceV4 = false): Promise<Meta> {
  const e = await findTable(id);
  const backend = (e.v4 || (forceV4 && e.v4Behind)) && !forceV3 ? "v4" : "v3";
  const meta = await cached<Meta>(SOURCE_ID, `meta:${backend}:${e.id}`, META_TTL_S, () => (backend === "v4" ? metaV4(e) : metaV3(e)), {
    valid: (m) => m.modified === e.modified,
  });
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
}

interface V4Group {
  Id: string;
  Title: string;
  ParentId?: string | null;
}

async function metaV4(e: CatEntry): Promise<Meta> {
  const b = v4Base({ id: e.id, catalog: e.catalog });
  const [props, dims, mcodes, mgroups] = await Promise.all([
    getJson<V4Properties>(`${b}/Properties`, CBS),
    getJson<ODataPage<V4Dimension>>(`${b}/Dimensions`, CBS),
    getJson<ODataPage<V4MeasureCode>>(`${b}/MeasureCodes${qs({ $select: "Identifier,Title,Unit,Decimals,DataType,MeasureGroupId" })}`, CBS),
    getJson<ODataPage<V4Group>>(`${b}/MeasureGroups${qs({ $select: "Id,Title,ParentId" })}`, CBS).catch((): ODataPage<V4Group> => ({ value: [] })),
  ]);
  const g = new Map<string, { title: string; parent: string | null }>();
  for (const x of mgroups.value) g.set(x.Id, { title: x.Title, parent: x.ParentId ?? null });
  const meta: Meta = {
    id: e.id,
    backend: "v4",
    host: e.host,
    catalog: e.catalog,
    title: props.Title?.trim() ?? e.title,
    modified: e.modified,
    status: props.Status ?? e.status,
    dims: dims.value.map((d) => ({ id: d.Identifier, title: d.Title, kind: d.Kind, groups: !!d.ContainsGroups, mapYear: d.MapYear || null })),
    measures: measureKeys(
      mcodes.value.map((m) =>
        measureOf({ id: m.Identifier, title: m.Title, group: groupPath(g, m.MeasureGroupId), unit: m.Unit, decimals: m.Decimals, type: m.DataType }),
      ),
    ),
    bron: bronOf(e),
  };
  setCoverage(meta, { summary: props.Summary?.trim(), period: props.TemporalCoverage ?? e.period, freq: props.Frequency ?? e.freq });
  return meta;
}

/** A measure (without its column key) from either backend's fields; absent fields stay absent. */
interface MeasureFields {
  id: string;
  title: string;
  group: string | undefined;
  unit: string | null | undefined;
  decimals: number | null | undefined;
  type: string | null | undefined;
}

export function measureOf(f: MeasureFields): Omit<Measure, "key"> {
  const out: Omit<Measure, "key"> = { id: f.id, title: f.title.trim() };
  if (f.group) out.group = f.group;
  if (f.unit != null) out.unit = f.unit;
  if (f.decimals != null) out.decimals = f.decimals;
  if (f.type != null) out.type = f.type;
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

async function metaV3(e: CatEntry): Promise<Meta> {
  const p = `${e.host}/ODataApi/OData/${e.id}`;
  const [info, props] = await Promise.all([
    getJson<ODataPage<V3TableInfo>>(`${p}/TableInfos?$format=json`, CBS),
    getJson<ODataPage<V3DataProperty>>(`${p}/DataProperties?$format=json`, CBS),
  ]);
  const ti: V3TableInfo = info.value[0] ?? {};
  const { dims, topics } = v3Properties(props.value);
  const meta: Meta = {
    id: e.id,
    backend: "v3",
    host: e.host,
    catalog: e.catalog,
    title: ti.Title?.trim() ?? e.title,
    modified: e.modified,
    status: ti.OutputStatus ?? e.status,
    dims,
    measures: measureKeys(topics),
    defaults: parseDefaultSelection(ti.DefaultSelection ?? ""),
    bron: bronOf(e),
  };
  setCoverage(meta, { summary: ti.Summary?.trim(), period: ti.Period ?? e.period, freq: ti.Frequency ?? e.freq });
  return meta;
}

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
  modified: string;
}

/** Codes (+ hierarchy groups) of one dimension. Cached with the table's Modified. */
export async function getCodes(meta: Meta, dimId: string): Promise<CodeList> {
  const d = meta.dims.find((x) => x.id === dimId); // a handful of dimensions
  if (!d) throw new ToolInputError(`${meta.id} has no dimension ${dimId}`, `Dimensions: ${meta.dims.map((x) => x.id).join(", ")} (see cbs_table_info).`);
  const stored = await cached<StoredCodes>(
    SOURCE_ID,
    `codes2:${meta.backend}:${meta.id}:${dimId}`,
    META_TTL_S,
    () => (meta.backend === "v4" ? codesV4(meta, d) : codesV3(meta, d)),
    { valid: (v) => v.modified === meta.modified },
  );
  const out: CodeList = { codes: stored.codes, groups: stored.groups };
  if (stored.width !== undefined) out.width = stored.width;
  return out;
}

/** Abolished regions are marked in the code description; fetch just their ids (a few KB) next to the code list. */
const ABOLISHED_FILTER = "startswith(Description,'Opgeheven per')";

/** Ids of abolished codes of a GeoDimension (empty for other kinds, or when the server refuses the filter). */
async function abolished(d: Dim, fetchIds: () => Promise<RawRow[]>, key: string): Promise<Set<string>> {
  if (d.kind !== "GeoDimension") return new Set();
  try {
    const out = new Set<string>();
    for (const r of await fetchIds()) out.add(String(r[key]).trim());
    return out;
  } catch {
    return new Set(); // only a lookup preference: never fail the code list over it
  }
}

async function codesV4(meta: Meta, d: Dim): Promise<StoredCodes> {
  const b = v4Base(meta);
  const sel = d.kind === "TimeDimension" ? "Identifier,Title,DimensionGroupId,Status" : "Identifier,Title,DimensionGroupId";
  const [codes, groups, gone] = await Promise.all([
    v4All<RawRow>(`${b}/${d.id}Codes${qs({ $select: sel })}`),
    d.groups ? v4All<RawRow>(`${b}/${d.id}Groups${qs({ $select: "Id,Title,ParentId" })}`) : Promise.resolve<RawRow[]>([]),
    abolished(d, () => v4All<RawRow>(`${b}/${d.id}Codes${qs({ $filter: ABOLISHED_FILTER, $select: "Identifier" })}`), "Identifier"),
  ]);
  return {
    modified: meta.modified,
    codes: codes.map((c) => {
      const code: Code = { id: String(c.Identifier), title: String(c.Title ?? c.Identifier).trim(), group: c.DimensionGroupId == null ? null : String(c.DimensionGroupId) };
      if (c.Status) code.status = String(c.Status);
      if (gone.has(code.id)) code.opgeheven = true;
      return code;
    }),
    groups: groups.map((g): Group => ({ id: String(g.Id), title: String(g.Title ?? g.Id).trim(), parent: g.ParentId == null ? null : String(g.ParentId) })),
  };
}

async function codesV3(meta: Meta, d: Dim): Promise<StoredCodes> {
  const sel = d.kind === "TimeDimension" ? "Key,Title,Status" : d.kind === "GeoDetailDimension" ? "Key,Title" : "Key,Title,CategoryGroupID";
  const api = `${meta.host}/ODataApi/OData/${meta.id}`;
  const [codes, cg, gone] = await Promise.all([
    v3Fetch<RawRow>(`${api}/${d.id}${qs({ $select: sel, $format: "json" })}`, CBS),
    getJson<ODataPage<RawRow>>(`${api}/CategoryGroups?$format=json`, CBS).catch((): ODataPage<RawRow> => ({ value: [] })),
    abolished(d, async () => (await getJson<ODataPage<RawRow>>(`${api}/${d.id}${qs({ $filter: ABOLISHED_FILTER, $select: "Key", $format: "json" })}`, CBS)).value, "Key"),
  ]);
  const groups: Group[] = [];
  for (const g of cg.value)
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
  return { modified: meta.modified, width, codes: out, groups };
}

/** Long methodology text (HTML) of a table, cached with the table's Modified. */
export async function getDescription(meta: Meta): Promise<string> {
  const stored = await cached<{ modified: string; text: string }>(
    SOURCE_ID,
    `toelichting:${meta.backend}:${meta.id}`,
    META_TTL_S,
    async () => {
      const text =
        meta.backend === "v4"
          ? ((await getJson<V4Properties>(`${v4Base(meta)}/Properties`, CBS)).LongDescription ?? "")
          : ((await getJson<ODataPage<V3TableInfo>>(`${meta.host}/ODataApi/OData/${meta.id}/TableInfos?$format=json`, CBS)).value[0]?.Description ?? "");
      return { modified: meta.modified, text };
    },
    { valid: (v) => v.modified === meta.modified },
  );
  return stored.text;
}
