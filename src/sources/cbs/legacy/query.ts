/**
 * Queries: a spec (selection per dimension + measures) is compiled into the fewest requests — single-code
 * dimensions are filtered but not selected, measures are filtered server-side, results over one page are split
 * on the biggest listed dimension and fetched in parallel — then pivoted long → wide with labels from the cached
 * code lists.
 */
import { ToolInputError, UpstreamError } from "../../../errors.ts";
import { pool } from "../../../lib/concurrency.ts";
import { and, lit, qs, type RawRow } from "../../../lib/odata.ts";
import { V3_CAP, v3Fetch } from "./v3.ts";
import { CBS, SOURCE_ID, V4_PAGE, v4All, v4Parallel } from "./http.ts";
import { getCodes, getMeta, v4Base } from "./meta.ts";
import { defaultCode, isTime, pad, resolveMeasures, resolveSel } from "./select.ts";
import type { Cell, CodeList, Column, Dim, Measure, Query, Result, Row, Sel } from "../types.ts";

const PROVISIONAL = /voorlopig|nader voorlopig|provisional/i;

/** Codes a selection can produce (size estimates, labels); prefixes resolved against the code list. */
export function selCodes(sel: Sel, cl: CodeList): string[] {
  if (!sel.codes && !sel.prefix) return cl.codes.map((c) => c.id);
  const out = new Set(sel.codes ?? []);
  // prefixes are few (one or two): prefixes × codes is linear in the code list
  for (const p of sel.prefix ?? []) for (const c of cl.codes) if (c.id.startsWith(p)) out.add(c.id);
  return [...out];
}

/** OData $filter clause for one dimension. v4: `in (…)`; v3: OR-ed `eq` with space-padded keys (no `in` there). */
export function dimFilter(meta: { backend: "v4" | "v3" }, dim: Dim, sel: Sel, width?: number): string | undefined {
  const parts: string[] = [];
  const codes = sel.codes ?? [];
  if (codes.length) {
    if (meta.backend === "v4") parts.push(codes.length === 1 ? `${dim.id} eq ${lit(codes[0] as string)}` : `${dim.id} in (${codes.map(lit).join(",")})`);
    else for (const c of codes) parts.push(`${dim.id} eq ${lit(pad(c, width))}`);
  }
  for (const p of sel.prefix ?? []) parts.push(`startswith(${dim.id},${lit(p)})`);
  if (!parts.length) return undefined;
  return parts.length === 1 ? parts[0] : `(${parts.join(" or ")})`;
}

export interface Plan {
  urls: string[];
  /** Observations (v4) or rows (v3) the selection can produce. */
  estimate: number;
  /** Codes selected per dimension (historical codes included). */
  counts: Record<string, number>;
  /** Rows of the pivoted result before `top`: one per combination of the selected codes. */
  rows: number;
  /** Dimension the request was split on. */
  split?: string;
}

/** Default rows a tool returns before it refuses (cbs_query and the shortcuts share it). */
export const MAX_ROWS = 2_500;

const MAX_ROWS_HINT = "Narrow it (fewer regions/periods/codes, one level, fewer measures), rank with `top`, or raise maxRows if you really need every row.";

/**
 * Rows a query returns. v4 ranks server-side, so `top` bounds it; v3 ranks client-side after fetching every row,
 * so there `top` bounds the answer but not the download.
 */
export function resultRows(q: Query, p: Plan): number {
  return q.top && q.meta.backend === "v4" ? Math.min(q.top.n, p.rows) : p.rows;
}

/** Rows over every dimension except `dims` (they collapse into `per` rows, e.g. age bands). */
export function rowsWithout(p: Plan, dims: readonly string[], per: number): number {
  let n = per;
  // dims is one or two ids
  for (const k in p.counts) if (!dims.includes(k)) n *= p.counts[k] as number;
  return n;
}

/** Plan a query and refuse it before fetching when it can return more than `maxRows` rows (see resultRows). */
export async function planWithin(q: Query, maxRows: number, rows: (p: Plan) => number = (p) => resultRows(q, p)): Promise<Plan & { cls: Record<string, CodeList> }> {
  const p = await plan(q);
  const hint = q.top && q.meta.backend === "v3" ? `${q.meta.id} is a v3 table: \`top\` ranks after fetching every row. ${MAX_ROWS_HINT}` : MAX_ROWS_HINT;
  assertMaxRows(rows(p), maxRows, hint);
  return p;
}

/** Refuse before fetching: a selection estimated above `maxRows` rows. */
export function assertMaxRows(rows: number, maxRows: number, hint = MAX_ROWS_HINT): void {
  if (rows > maxRows) throw new ToolInputError(`this selection can return up to ${rows} rows (more than maxRows ${maxRows})`, hint);
}

/** Code lists of every dimension (from the query when buildQuery loaded them), then compile(). */
export async function plan(q: Query): Promise<Plan & { cls: Record<string, CodeList> }> {
  const cls: Record<string, CodeList> = { ...q.cls };
  await Promise.all(
    q.meta.dims.map(async (d) => {
      cls[d.id] ??= await getCodes(q.meta, d.id);
    }),
  );
  return { ...compile(q, cls), cls };
}

function codeList(cls: Record<string, CodeList>, dimId: string): CodeList {
  const cl = cls[dimId];
  if (!cl) throw new Error(`code list for ${dimId} not loaded`);
  return cl;
}

/** What every request URL of one query shares: the query, its code lists and the columns to select. */
interface UrlContext {
  q: Query;
  cls: Record<string, CodeList>;
  /** Dimensions with other than one selected code: selected as columns. */
  varying: string[];
}

/** Compile a query into the fewest requests; split on the largest code list when over the page/cap size. */
export function compile(q: Query, cls: Record<string, CodeList>): Plan {
  const { meta } = q;
  const counts = new Map<string, number>();
  for (const d of meta.dims) counts.set(d.id, selCodes(q.sel[d.id] ?? {}, codeList(cls, d.id)).length);
  let rows = 1;
  for (const n of counts.values()) rows *= n;
  const estimate = meta.backend === "v4" ? rows * q.measures.length : rows;
  const sizes = { estimate, counts: Object.fromEntries(counts), rows };
  const cap = meta.backend === "v4" ? V4_PAGE : V3_CAP;
  // Columns come from the whole query, not from one request's chunk: a split chunk can hold a single code of
  // a dimension that still varies across the query, and leaving it out of $select merges rows of all chunks.
  const varying = meta.dims.filter((d) => counts.get(d.id) !== 1).map((d) => d.id);
  const ctx: UrlContext = { q, cls, varying };
  if (estimate <= cap || q.top) return { urls: [requestUrl(ctx, q.sel)], ...sizes };
  // Too big for one page/call. v4: split an explicitly listed dimension into parallel chunks when the URLs stay
  // short, else follow nextLink pages of 100 000. v3: go straight to the ODataFeed (pages of 10 000) with the
  // original filter — OR-lists of thousands of padded keys get the connection reset.
  const single = requestUrl(ctx, q.sel);
  const fallback = meta.backend === "v3" ? single.replace("/ODataApi/", "/ODataFeed/") : single;
  const big = splitDim(q, counts);
  if (!big) return { urls: [fallback], ...sizes };
  const urls = chunkUrls(ctx, big, cap, estimate);
  if (urls.length > 40 || urls.some((u) => u.length > 12_000)) return { urls: [fallback], ...sizes };
  return { urls, ...sizes, split: big.id };
}

/** The dimension to split a big request on: the explicitly listed one (codes, no prefix) with the most codes. */
function splitDim(q: Query, counts: ReadonlyMap<string, number>): Dim | undefined {
  let big: Dim | undefined;
  let most = 0;
  for (const d of q.meta.dims) {
    const n = counts.get(d.id) ?? 0;
    const s = q.sel[d.id];
    if (n > 1 && s?.codes && !s.prefix && (!big || n > most)) {
      big = d;
      most = n;
    }
  }
  return big;
}

/** One request per chunk of the split dimension's codes, sized to fill a page/call of `cap`. */
function chunkUrls(ctx: UrlContext, big: Dim, cap: number, estimate: number): string[] {
  const { q } = ctx;
  const bigSel = q.sel[big.id] as Sel;
  const codes = selCodes(bigSel, codeList(ctx.cls, big.id));
  const per = Math.max(1, Math.floor((cap * codes.length) / estimate));
  const urls: string[] = [];
  for (let i = 0; i < codes.length; i += per) urls.push(requestUrl(ctx, { ...q.sel, [big.id]: { ...bigSel, codes: codes.slice(i, i + per) } }));
  return urls;
}

/** The request URL for a selection: v4 Observations or v3 TypedDataSet. */
function requestUrl(ctx: UrlContext, sel: Record<string, Sel>): string {
  const { meta } = ctx.q;
  const f = meta.dims.map((d) => dimFilter(meta, d, sel[d.id] ?? {}, ctx.cls[d.id]?.width));
  return meta.backend === "v4" ? v4Url(ctx, f) : v3Url(ctx, f);
}

/** v4 Observations: long format (one row per measure), filtered on the measures unless all are asked. */
function v4Url(ctx: UrlContext, dimFilters: readonly (string | undefined)[]): string {
  const { q } = ctx;
  const select = [...ctx.varying];
  if (q.measures.length > 1) select.push("Measure");
  select.push("Value");
  if (q.measures.some((m) => m.type === "String")) select.push("StringValue");
  const p: Record<string, string | number | undefined> = {
    // nulls sort first in `desc`: rank only real values
    $filter: and(...dimFilters, measureFilter(q), q.top && "ValueAttribute eq 'None'") || undefined,
    $select: select.join(","),
  };
  if (q.top) {
    p.$orderby = `Value ${q.top.desc ? "desc" : "asc"}`;
    p.$top = q.top.n;
  }
  return `${v4Base(q.meta)}/Observations${qs(p)}`;
}

/** v4 `Measure` filter clause; undefined when the query asks every measure of the table. */
function measureFilter(q: Query): string | undefined {
  if (q.measures.length === q.meta.measures.length) return undefined;
  const first = q.measures[0];
  return q.measures.length === 1 && first ? `Measure eq ${lit(first.id)}` : `Measure in (${q.measures.map((m) => lit(m.id)).join(",")})`;
}

/** v3 TypedDataSet: wide format (one column per measure). */
function v3Url(ctx: UrlContext, dimFilters: readonly (string | undefined)[]): string {
  const { meta, measures } = ctx.q;
  return `${meta.host}/ODataApi/OData/${meta.id}/TypedDataSet${qs({
    $filter: and(...dimFilters) || undefined,
    $select: [...ctx.varying, ...measures.map((m) => m.id)].join(","),
    $format: "json",
  })}`;
}

function cell(m: Measure, v: unknown): Cell {
  if (v == null) return null;
  if (m.type === "String") return String(v).trim();
  return typeof v === "number" ? v : typeof v === "string" ? v.trim() : null;
}

/** Dimensions of a query split into fixed ("Title (code)", one selected code) and varying (code → title for labels). */
interface DimSplit {
  fixed: Record<string, string>;
  varying: Dim[];
  titles: Map<string, Map<string, string>>;
}

function splitDims(q: Query, cls: Record<string, CodeList>): DimSplit {
  const out: DimSplit = { fixed: {}, varying: [], titles: new Map() };
  for (const d of q.meta.dims) {
    const cl = codeList(cls, d.id);
    const cs = selCodes(q.sel[d.id] ?? {}, cl);
    if (cs.length === 1) {
      const c = cs[0] as string;
      out.fixed[d.id] = `${cl.codes.find((x) => x.id === c)?.title ?? c} (${c})`; // once per dimension
      continue;
    }
    out.varying.push(d);
    const t = new Map<string, string>();
    for (const c of cl.codes) t.set(c.id, c.title);
    out.titles.set(d.id, t);
  }
  return out;
}

/** Response rows of all requests → one wide row per combination of the varying dimensions (v4: long → wide). */
export function pivot(q: Query, cls: Record<string, CodeList>, raw: readonly RawRow[]): { fixed: Record<string, string>; varying: Dim[]; rows: Row[] } {
  const { fixed, varying, titles } = splitDims(q, cls);
  const put = valueWriter(q);
  const rows = new Map<string, Row>();
  const keyParts = new Array<string>(varying.length);
  for (const r of raw) {
    readKey(q.meta.id, varying, r, keyParts);
    const k = keyParts.join("|");
    let row = rows.get(k);
    if (!row) {
      row = newRow(varying, keyParts, titles, q.measures);
      rows.set(k, row);
    }
    put(row, r);
  }
  const out = [...rows.values()];
  if (q.meta.backend === "v4" && !q.top && varying.length) sortByTableOrder(out, varying, cls);
  return { fixed, varying, rows: out };
}

/** The varying dimensions' codes of a response row into `keyParts` (reused across rows). */
function readKey(table: string, varying: readonly Dim[], r: RawRow, keyParts: string[]): void {
  for (let i = 0; i < varying.length; i++) {
    const d = varying[i] as Dim;
    const v = r[d.id];
    if (v == null) throw new UpstreamError(SOURCE_ID, 0, `${table}: response rows lack ${d.id}, which varies in this query; refusing to merge rows across ${d.id}`);
    keyParts[i] = String(v).trim();
  }
}

/** A wide row: `<Dim>` code and `<Dim>_titel` per varying dimension, then every measure column as null. */
function newRow(varying: readonly Dim[], keyParts: readonly string[], titles: DimSplit["titles"], measures: readonly Measure[]): Row {
  const row: Row = {};
  for (let i = 0; i < varying.length; i++) {
    const d = varying[i] as Dim;
    const code = keyParts[i] as string;
    row[d.id] = code;
    row[`${d.id}_titel`] = titles.get(d.id)?.get(code) ?? code;
  }
  // every row carries every measure column (null when absent): uniform rows tabulate in TOON
  for (const m of measures) row[m.key] = null;
  return row;
}

/** Writes a response row's values into its wide row: v4 has one measure per row (long), v3 all of them (wide). */
function valueWriter(q: Query): (row: Row, r: RawRow) => void {
  if (q.meta.backend !== "v4") {
    return (row, r) => {
      for (const m of q.measures) row[m.key] = cell(m, r[m.id]);
    };
  }
  const byId = new Map(q.measures.map((m) => [m.id, m]));
  const only = q.measures.length === 1 ? q.measures[0] : undefined;
  return (row, r) => {
    const m = only ?? byId.get(String(r.Measure));
    if (m) row[m.key] = cell(m, m.type === "String" ? r.StringValue : r.Value);
  };
}

/** Stable order: table order of each varying dimension, as one precomputed numeric key per row. Sorts `rows` in place. */
function sortByTableOrder(rows: Row[], varying: readonly Dim[], cls: Record<string, CodeList>): void {
  const index = varying.map((d) => new Map(codeList(cls, d.id).codes.map((c, i) => [c.id, i])));
  const keyed = rows.map((r) => ({ r, k: varying.map((d, i) => index[i]?.get(String(r[d.id])) ?? Number.MAX_SAFE_INTEGER) }));
  keyed.sort((a, b) => {
    for (let i = 0; i < a.k.length; i++) {
      const x = (a.k[i] as number) - (b.k[i] as number);
      if (x) return x;
    }
    return 0;
  });
  for (let i = 0; i < keyed.length; i++) rows[i] = (keyed[i] as { r: Row }).r;
}

/** Column description for the result (no undefined keys). */
export function column(m: Measure): Column {
  const c: Column = { id: m.id, titel: m.title };
  if (m.unit) c.eenheid = m.unit;
  if (m.group) c.groep = m.group;
  return c;
}

/**
 * Run a query: parallel requests, v4 long → wide pivot, labels from cached code lists. `planned`: the plan a caller
 * already made (to check its size first).
 */
export async function run(q: Query, planned?: Plan & { cls: Record<string, CodeList> }): Promise<Result> {
  const { meta } = q;
  const p = planned ?? (await plan(q));
  const { fixed, varying, rows } = pivot(q, p.cls, await fetchRows(q, p));
  const kept = dropEmptyRows(q, varying, rows);
  // v3 ignores $orderby: rank client-side
  const out = q.top && meta.backend === "v3" ? rankRows(kept.rows, (q.measures[0] as Measure).key, q.top) : kept.rows;
  const time = meta.dims.find(isTime);
  const result: Result = {
    tabel: meta.id,
    titel: meta.title,
    bron: meta.bron,
    api: meta.backend,
    vast: fixed,
    kolommen: Object.fromEntries(q.measures.map((m) => [m.key, column(m)])),
    rijen: out,
  };
  if (time) result.voorlopig = provisional(q.sel[time.id] ?? {}, codeList(p.cls, time.id));
  if (kept.dropped) result.legeRijenWeggelaten = kept.dropped;
  if (meta.note) result.let = meta.note;
  return result;
}

/** Every response row of the plan's requests (4 in parallel), in request order. */
async function fetchRows(q: Query, p: Plan): Promise<RawRow[]> {
  const v3 = q.meta.backend === "v3";
  const big = !v3 && p.urls.length === 1 && p.estimate > V4_PAGE;
  const parts = await pool(p.urls, (u) => (v3 ? v3Fetch(u, CBS) : big ? v4Parallel(u) : v4All(u)), 4);
  const raw: RawRow[] = [];
  for (const part of parts) for (const r of part) raw.push(r);
  return raw;
}

/**
 * Code lists carry historical codes (merged gemeenten, old wijken): drop rows that are empty for every
 * measure when the selection was expanded from a prefix/group/* rather than listed explicitly.
 */
function dropEmptyRows(q: Query, varying: readonly Dim[], rows: Row[]): { rows: Row[]; dropped: number } {
  if (!varying.some((d) => isExpanded(q.sel[d.id]))) return { rows, dropped: 0 };
  const kept = rows.filter((r) => q.measures.some((m) => r[m.key] != null));
  return { rows: kept, dropped: rows.length - kept.length };
}

/** A selection expanded from a prefix, group or `*` (or every code) rather than listed explicitly. */
function isExpanded(s: Sel | undefined): boolean {
  return !!s?.wide || (!s?.codes && !s?.prefix);
}

/** The `top.n` rows with a number in column `k`, highest first (lowest with `desc` false). */
export function rankRows(rows: readonly Row[], k: string, top: { n: number; desc: boolean }): Row[] {
  const sign = top.desc ? -1 : 1;
  return rows
    .filter((r) => typeof r[k] === "number")
    .sort((a, b) => sign * ((a[k] as number) - (b[k] as number)))
    .slice(0, top.n);
}

/** Selected periods whose status is (nader) voorlopig / provisional. */
function provisional(sel: Sel, tcl: CodeList): string[] {
  const status = new Map<string, string>();
  for (const c of tcl.codes) if (c.status) status.set(c.id, c.status);
  return selCodes(sel, tcl).filter((c) => PROVISIONAL.test(status.get(c) ?? ""));
}

export interface BuildOptions {
  /** Server-side ranking: the N highest (lowest with `asc`) values of the single measure. */
  top?: number;
  asc?: boolean;
  /** Force the v3 backend. */
  v3?: boolean;
}

/**
 * Build a Query from user-level input: a selection string per dimension id (case-insensitive; missing → the
 * dimension's total code / latest period), and a measure string (ids, column keys or title fragments; none = all).
 */
export async function buildQuery(table: string, dims: Record<string, string>, measures?: string, o: BuildOptions = {}): Promise<Query> {
  let meta = await getMeta(table, o.v3);
  let ms: Measure[];
  try {
    ms = resolveMeasures(meta, measures);
  } catch (e) {
    // served from v3 because v4 lags, but asked for by v4 measure ids (shortcuts, politie): use v4 after all
    if (o.v3 || !meta.note) throw e;
    const m4 = await getMeta(table, false, true);
    try {
      ms = resolveMeasures(m4, measures);
    } catch {
      throw e;
    }
    meta = m4;
  }
  const lower = new Map<string, string>();
  for (const k in dims) lower.set(k.toLowerCase(), dims[k] as string);
  const known = new Set(meta.dims.map((d) => d.id.toLowerCase()));
  for (const k of lower.keys())
    if (!known.has(k)) throw new ToolInputError(`${meta.id} has no dimension ${k}`, `Dimensions: ${meta.dims.map((d) => d.id).join(", ")} (see cbs_table_info).`);
  const sel: Record<string, Sel> = {};
  const cls: Record<string, CodeList> = {};
  const m = meta;
  await Promise.all(
    m.dims.map(async (d) => {
      const cl = await getCodes(m, d.id);
      cls[d.id] = cl;
      const v = lower.get(d.id.toLowerCase());
      if (v !== undefined && v.trim() !== "") sel[d.id] = resolveSel(d, cl, v);
      else {
        const c = defaultCode(m, d, cl);
        if (!c) {
          const examples = cl.codes.slice(0, 5).map((x) => `${x.id}=${x.title}`);
          throw new ToolInputError(`no default for ${d.id} in ${m.id}`, `Select it in filters, e.g. {"${d.id}": "*"} or one code (${examples.join("; ")}).`);
        }
        sel[d.id] = { codes: [c] };
      }
    }),
  );
  if (o.top && ms.length !== 1) {
    const list = ms.map((x) => `${x.id}=${x.title}`).join("; ").slice(0, 400);
    throw new ToolInputError(`top ranks one measure; the measures matched ${ms.length}`, `Pick one: ${list}.`);
  }
  const q: Query = { meta, sel, measures: ms, cls };
  if (o.top) q.top = { n: o.top, desc: !o.asc };
  return q;
}
