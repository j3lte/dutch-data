/**
 * A small fake of the CBS OData APIs for offline tests: catalogs (v3 ODataCatalog, v4 Datasets), v4 metadata,
 * code lists, groups and Observations, v3 TableInfos/DataProperties/dimensions/TypedDataSet (space-padded keys,
 * row cap → HTTP 500, ODataFeed paging). Observations are generated from the tables' code lists and evaluated
 * against the $filter the client sends (eq, in, startswith, or-groups, and), so handlers are tested end to end.
 */
import { json } from "../../support/effect.ts";

export interface FakeCode {
  id: string;
  title: string;
  group?: string | null;
  status?: string;
  /** CBS code description; abolished regions start with "Opgeheven per …". */
  description?: string;
}

export interface FakeGroup {
  id: string;
  title: string;
  parent?: string | null;
}

export interface FakeDim {
  /** Codes only the descriptions request (`$filter` on `startswith(Identifier,…)`) returns: an abolished region without data. */
  ended?: FakeCode[];
  id: string;
  kind: "Dimension" | "GeoDimension" | "GeoDetailDimension" | "TimeDimension";
  title?: string;
  codes: FakeCode[];
  groups?: FakeGroup[];
}

export interface FakeMeasure {
  id: string;
  title: string;
  /** Measure group title (one level). */
  group?: string;
  unit?: string;
  type?: "Long" | "Double" | "String";
  /** v4 PresentationType: "Relative" for averages and medians. */
  presentation?: "Absolute" | "Relative";
}

export type Obs = Record<string, string>;

export interface FakeTable {
  id: string;
  title: string;
  /** "v4" (datasets.cbs.nl + v3 catalog), "v3" (opendata only), "derden" (dataderden.cbs.nl), "lag" (v4 older than v3: served from v3). */
  backend: "v4" | "v3" | "derden" | "lag";
  catalog?: string;
  lang?: string;
  status?: string;
  modified?: string;
  /** The catalog rows carry no Modified at all (some real rows lack it). */
  noModified?: true;
  /** Time of day of Modified (default 00:00:00): a second publication on the same day. */
  time?: string;
  period?: string;
  summary?: string;
  description?: string;
  dims: FakeDim[];
  measures: FakeMeasure[];
  /** Value of one observation (dimension id → code, plus Measure). Default: 1. */
  value?: (o: Obs) => number | string | null;
  /** v3 only: rows above this count make ODataApi answer HTTP 500 (default 10 000). */
  capAt?: number;
  /** v4: Observations answer this status (the real 2003-2012 "Gebieden in Nederland" give 404) while the metadata is fine. */
  observationsStatus?: number;
  /** v4: ObservationCount in the dataset list (default 100); null: the row carries none. */
  observations?: number | null;
}

const V4 = "datasets.cbs.nl";
const V3 = "opendata.cbs.nl";
const DERDEN = "dataderden.cbs.nl";

// ---------- filter evaluation ----------

type Pred = (o: Obs) => boolean;

/** Split at top level (outside quotes and parentheses) on a separator word. */
function splitTop(s: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "'") quoted = !quoted;
    else if (!quoted && ch === "(") depth++;
    else if (!quoted && ch === ")") depth--;
    else if (!quoted && depth === 0 && s.startsWith(sep, i)) {
      out.push(s.slice(start, i));
      start = i + sep.length;
      i += sep.length - 1;
    }
  }
  out.push(s.slice(start));
  return out.map((x) => x.trim());
}

function unquote(s: string): string {
  return s.replace(/''/g, "'");
}

function clause(c: string): Pred {
  let m = c.match(/^(\w+) eq '((?:[^']|'')*)'$/);
  if (m) {
    const [, k, v] = m as [string, string, string];
    return (o) => o[k] === unquote(v);
  }
  m = c.match(/^(\w+) (ge|le) '((?:[^']|'')*)'$/);
  if (m) {
    const [, k, op, v] = m as [string, string, string, string];
    return (o) => (op === "ge" ? (o[k] ?? "") >= unquote(v) : (o[k] ?? "") <= unquote(v));
  }
  m = c.match(/^(\w+) in \((.*)\)$/);
  if (m) {
    const [, k, list] = m as [string, string, string];
    const set = new Set([...list.matchAll(/'((?:[^']|'')*)'/g)].map((x) => unquote(x[1] as string)));
    return (o) => set.has(o[k] ?? "");
  }
  m = c.match(/^startswith\((\w+),'((?:[^']|'')*)'\)$/);
  if (m) {
    const [, k, p] = m as [string, string, string];
    return (o) => (o[k] ?? "").startsWith(unquote(p));
  }
  if (c.startsWith("(") && c.endsWith(")")) {
    const inner = c.slice(1, -1);
    const ors = splitTop(inner, " or ");
    if (ors.length > 1) {
      const ps = ors.map(clause);
      return (o) => ps.some((p) => p(o));
    }
    return expr(inner);
  }
  throw new Error(`fake CBS: unsupported filter clause "${c}"`);
}

/** Code list rows matching a `$filter` (string fields only; null fields compare as ""). */
function filterCodes<T extends Record<string, string | null>>(rows: T[], filter: string | null): T[] {
  if (!filter) return rows;
  const pred = expr(filter);
  return rows.filter((r) => {
    const o: Obs = {};
    for (const k in r) o[k] = r[k] ?? "";
    return pred(o);
  });
}

function expr(f: string): Pred {
  const ps = splitTop(f, " and ").map(clause);
  return (o) => ps.every((p) => p(o));
}

// ---------- observation generation ----------

function* product(dims: FakeDim[], i = 0, acc: Obs = {}): Generator<Obs> {
  if (i === dims.length) {
    yield { ...acc };
    return;
  }
  const d = dims[i] as FakeDim;
  for (const c of d.codes) {
    acc[d.id] = c.id;
    yield* product(dims, i + 1, acc);
  }
}

function widthOf(d: FakeDim): number {
  let w = 0;
  for (const c of d.codes) w = Math.max(w, c.id.length);
  return w;
}

function measureGroups(t: FakeTable): { id: string; title: string }[] {
  const seen = new Map<string, string>();
  for (const m of t.measures) if (m.group && !seen.has(m.group)) seen.set(m.group, `G${seen.size + 1}`);
  return [...seen].map(([title, id]) => ({ id, title }));
}

function pick(row: Record<string, unknown>, select: string | null): Record<string, unknown> {
  if (!select) return row;
  const out: Record<string, unknown> = {};
  for (const k of select.split(",")) out[k] = row[k];
  return out;
}

// ---------- routes ----------

function v3CatalogRow(t: FakeTable) {
  const row = {
    Identifier: t.id,
    Title: `${t.title} `,
    ShortTitle: t.title.slice(0, 30),
    Language: t.lang ?? "nl",
    Catalog: t.catalog ?? (t.backend === "derden" ? "Politie" : "CBS"),
    // a lagging table: the v3 catalog shows a later change than v4
    Modified: `${t.modified ?? "2026-06-01"}T${t.time ?? "00:00:00"}`,
    Frequency: "Perjaar",
    Period: t.period ?? "2020-2026",
    RecordCount: 100,
    OutputStatus: t.status ?? "Regulier",
  };
  if (t.noModified) delete (row as { Modified?: string }).Modified;
  return row;
}

function v4Route(t: FakeTable, entity: string, url: URL): Response {
  const p = url.searchParams;
  switch (entity) {
    case "Properties":
      return json({ Title: t.title, Summary: t.summary ?? "", Status: t.status ?? "Regulier", TemporalCoverage: t.period ?? "2020-2026", Frequency: "Perjaar", LongDescription: t.description ?? "" });
    case "Dimensions":
      return json({ value: t.dims.map((d) => ({ Identifier: d.id, Title: d.title ?? d.id, Kind: d.kind, ContainsGroups: !!d.groups?.length, MapYear: null })) });
    case "MeasureCodes": {
      const groups = new Map(measureGroups(t).map((g) => [g.title, g.id]));
      return json({
        value: t.measures.map((m) => ({ Identifier: m.id, Title: m.title, Unit: m.unit ?? "aantal", Decimals: 0, DataType: m.type ?? "Long", PresentationType: m.presentation ?? "Absolute", MeasureGroupId: m.group ? groups.get(m.group) : null })),
      });
    }
    case "MeasureGroups":
      return json({ value: measureGroups(t).map((g) => ({ Id: g.id, Title: g.title, ParentId: null })) });
    case "Observations":
      if (t.observationsStatus) return new Response(JSON.stringify({ error: { message: "Resource not found for the segment 'Observations'." } }), { status: t.observationsStatus });
      return observations(t, p);
  }
  for (const d of t.dims) {
    if (entity === `${d.id}Codes`) {
      const listed = d.ended && p.get("$filter")?.startsWith("startswith(Identifier,") ? [...d.codes, ...d.ended] : d.codes;
      const rows = listed.map((c) => ({ Identifier: c.id, Title: c.title, DimensionGroupId: c.group ?? null, Description: c.description ?? null, ...(c.status ? { Status: c.status } : {}) }));
      const top = p.get("$top");
      const hit = filterCodes(rows, p.get("$filter"));
      return json({ value: top ? hit.slice(0, Number(top)) : hit });
    }
    if (entity === `${d.id}Groups`) return json({ value: (d.groups ?? []).map((g) => ({ Id: g.id, Title: g.title, ParentId: g.parent ?? null })) });
  }
  return new Response(JSON.stringify({ error: { message: `Resource not found for the segment '${entity}'.` } }), { status: 404 });
}

function observations(t: FakeTable, p: URLSearchParams): Response {
  const filter = p.get("$filter");
  const pred = filter ? expr(filter) : () => true;
  const value = t.value ?? (() => 1);
  const rows: Record<string, unknown>[] = [];
  const string = new Set(t.measures.filter((m) => m.type === "String").map((m) => m.id));
  let id = 0;
  for (const o of product(t.dims))
    for (const m of t.measures) {
      const obs = { ...o, Measure: m.id };
      const v = value(obs);
      const row: Record<string, unknown> = { Id: id++, ...obs, ValueAttribute: v == null ? "Impossible" : "None", Value: string.has(m.id) ? null : v, StringValue: string.has(m.id) ? v : null };
      if (pred({ ...obs, ValueAttribute: String(row.ValueAttribute) })) rows.push(row);
    }
  const order = p.get("$orderby");
  // `Id` is the generation order already; only Value needs sorting
  if (order?.startsWith("Value")) {
    const desc = order.endsWith("desc");
    rows.sort((a, b) => (desc ? -1 : 1) * (Number(a.Value ?? -Infinity) - Number(b.Value ?? -Infinity)));
  }
  const skip = Number(p.get("$skip") ?? 0);
  const top = Number(p.get("$top") ?? 100_000);
  const page = rows.slice(skip, skip + top).map((r) => pick(r, p.get("$select")));
  return json({ value: page, ...(p.get("$count") === "true" ? { "@odata.count": rows.length } : {}) });
}

function v3Route(t: FakeTable, host: string, api: string, entity: string, url: URL): Response {
  const p = url.searchParams;
  const widths = new Map(t.dims.map((d) => [d.id, widthOf(d)]));
  if (entity === "TableInfos")
    return json({ value: [{ Title: t.title, Summary: t.summary ?? "", OutputStatus: t.status ?? "Regulier", Period: t.period ?? "2020-2026", Frequency: "Perjaar", DefaultSelection: "", Description: t.description ?? "" }] });
  if (entity === "DataProperties") {
    let id = 0;
    const props: Record<string, unknown>[] = [];
    for (const d of t.dims) props.push({ ID: id++, ParentID: null, Type: d.kind === "GeoDetailDimension" ? "GeoDetail" : d.kind, Key: d.id, Title: d.title ?? d.id });
    const groups = new Map<string, number>();
    for (const m of t.measures) {
      if (m.group && !groups.has(m.group)) {
        groups.set(m.group, id);
        props.push({ ID: id++, ParentID: null, Type: "TopicGroup", Key: "", Title: m.group });
      }
      props.push({ ID: id++, ParentID: m.group ? groups.get(m.group) : null, Type: "Topic", Key: m.id, Title: m.title, Unit: m.unit ?? "aantal", Decimals: 0, Datatype: m.type ?? "Long" });
    }
    return json({ value: props });
  }
  if (entity === "CategoryGroups") {
    const out: Record<string, unknown>[] = [];
    for (const d of t.dims) for (const g of d.groups ?? []) out.push({ ID: g.id, DimensionKey: d.id, Title: g.title, ParentID: g.parent ?? null });
    return json({ value: out });
  }
  for (const d of t.dims)
    if (entity === d.id) {
      const w = widths.get(d.id) ?? 0;
      const rows = d.codes.map((c) => ({ Key: c.id.padEnd(w), Title: c.title, CategoryGroupID: c.group ?? null, Description: c.description ?? null, ...(c.status ? { Status: c.status } : {}) }));
      return json({ value: filterCodes(rows, p.get("$filter")) });
    }
  if (entity === "TypedDataSet") {
    const filter = p.get("$filter");
    // v3 compares padded keys: an unpadded code matches nothing
    const pred = filter ? expr(filter) : () => true;
    const value = t.value ?? (() => 1);
    const rows: Record<string, unknown>[] = [];
    let id = 0;
    for (const o of product(t.dims)) {
      // the table's own row number, as the real ID: stable whatever the filter
      const rowId = id++;
      const padded: Obs = {};
      for (const k in o) padded[k] = (o[k] as string).padEnd(widths.get(k) ?? 0);
      if (!pred(padded)) continue;
      const row: Record<string, unknown> = { ID: rowId, ...padded };
      for (const m of t.measures) row[m.id] = value({ ...o, Measure: m.id });
      rows.push(pick(row, p.get("$select")));
    }
    // as CBS: $skip first, then at most $top rows, and a feed pages those with a next link
    const skip = Number(p.get("$skip") ?? 0);
    const top = p.has("$top") ? Number(p.get("$top")) : undefined;
    const wanted = rows.slice(skip, top === undefined ? undefined : skip + top);
    const cap = t.capAt ?? 10_000;
    if (api === "ODataApi" && wanted.length > cap)
      return new Response(JSON.stringify({ "odata.error": { code: "", message: { lang: "en-US", value: `The response exceeds the limit; select less than ${cap === 10_000 ? "10000" : cap} records … less than 10000 records` } } }), { status: 500 });
    if (api === "ODataFeed") {
      const next = wanted.length > cap ? (() => {
        const u = new URL(url);
        u.searchParams.set("$skip", String(skip + cap));
        if (top !== undefined) u.searchParams.set("$top", String(top - cap));
        return u.toString();
      })() : undefined;
      return json({ value: wanted.slice(0, cap), ...(next ? { "odata.nextLink": next } : {}) });
    }
    return json({ value: wanted });
  }
  return new Response(`no fake v3 entity ${entity} on ${host}`, { status: 404 });
}

const ONE_TABLE = /^Identifier eq '((?:[^']|'')*)'$/;

/** The tables a catalog request lists: all of them, or the one of an `Identifier eq` filter. */
function asked(tables: FakeTable[], url: URL): FakeTable[] {
  const id = ONE_TABLE.exec(url.searchParams.get("$filter") ?? "")?.[1]?.replaceAll("''", "'");
  return id === undefined ? tables : tables.filter((t) => t.id === id);
}

/** Route function for mockFetch serving the given tables. */
export function fakeCbs(tables: FakeTable[]): (url: URL) => Response | undefined {
  const byId = new Map(tables.map((t) => [t.id.toLowerCase(), t]));
  return (url: URL) => {
    const path = decodeURIComponent(url.pathname);
    if (url.hostname === V3 && path === "/ODataCatalog/Tables")
      return json({ value: asked(tables, url).filter((t) => t.backend !== "derden").map(v3CatalogRow) });
    if (url.hostname === DERDEN && path === "/ODataCatalog/Tables") return json({ value: asked(tables, url).filter((t) => t.backend === "derden").map(v3CatalogRow) });
    if (url.hostname === V4 && path === "/odata/v1/CBS/Datasets") {
      const filter = url.searchParams.get("$filter") ?? "";
      const words = [...filter.matchAll(/contains\(tolower\(Description\),'([^']*)'\)/g)].map((m) => m[1] as string);
      const active = filter.includes("Status eq 'Regulier'");
      const listed = asked(tables, url).filter((t) => (t.backend === "v4" || t.backend === "lag") && (!active || (t.status ?? "Regulier") === "Regulier"));
      const hits = words.length ? listed.filter((t) => words.every((w) => (t.description ?? "").toLowerCase().includes(w))) : listed;
      return json({
        value: hits.map((t) => ({
          Identifier: t.id,
          Title: t.title,
          // v4 lags: an older Modified than the v3 catalog
          ...(t.noModified ? {} : { Modified: `${t.backend === "lag" ? "2020-01-01" : (t.modified ?? "2026-06-01")}T${t.time ?? "00:00:00"}+01:00` }),
          Status: t.status ?? "Regulier",
          ...(t.observations === null ? {} : { ObservationCount: t.observations ?? 100 }),
        })),
      });
    }
    let m = path.match(/^\/odata\/v1\/CBS\/([^/]+)\/(\w+)$/);
    if (url.hostname === V4 && m) {
      const t = byId.get((m[1] as string).toLowerCase());
      if (t && (t.backend === "v4" || t.backend === "lag")) return v4Route(t, m[2] as string, url);
      return undefined;
    }
    m = path.match(/^\/(ODataApi|ODataFeed)\/OData\/([^/]+)\/(\w+)$/);
    if ((url.hostname === V3 || url.hostname === DERDEN) && m) {
      const t = byId.get((m[2] as string).toLowerCase());
      if (t) return v3Route(t, url.hostname, m[1] as string, m[3] as string, url);
    }
    return undefined;
  };
}
