/**
 * Queries: a spec (selection per dimension + measures) is compiled into the fewest requests — single-code
 * dimensions are filtered but not selected, measures are filtered server-side, results over one page are split
 * on the biggest listed dimension and fetched in parallel — then pivoted long → wide with labels from the cached
 * code lists.
 */
import { Effect, Semaphore } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { DEFAULT_MAX_ARG_LENGTH } from "../../core/arg-length.ts";
import { fromPure, inputError, UpstreamError, type ToolInputError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import type { Memo } from "../../core/memo.ts";
import { assertCells, assertValues, atMost, type Factor, fitting, inTurn, MAX_CELLS, MAX_READ, MAX_VALUES, NO_WAIT } from "../../core/value-limit.ts";
import { and, lit, qs, type RawRow } from "../../lib/odata.ts";
import { V3_CAP, v3Fetch } from "./v3.ts";
import { CBS, SOURCE_ID, V4_PAGE, v4All, type CbsError } from "./http.ts";
import { getCodes, getMeta, gewijzigdOf, loadedCodes, v4Base, type MetaError, type MetaServices } from "./meta.ts";
import { defaultCode, isGeo, isTime, newerThanLatest, pad, resolveMeasures, resolveSel } from "./select.ts";
import type { Cell, CodeList, Column, Dim, Loaded, Measure, Meta, Query, Result, Row, Sel } from "./types.ts";
import { rankOn } from "./util.ts";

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
  /** Dimensions the request was split on, comma-separated (v4 can split on several; v3 reports one). */
  split?: string;
  /** With `together`: the values of the largest request. */
  part?: number;
  /** The values each request of `urls` selects: what it may bring follows from its own share. */
  shares: number[];
}

/** Default rows a tool returns before it refuses (cbs_query and the shortcuts share it). */
export const MAX_ROWS = 2_500;

/** The highest maxRows a tool accepts. */
export const MAX_ROWS_CEILING = 100_000;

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

export type Planned = Plan & { cls: Record<string, CodeList> };

/**
 * The values a query reads: rows x measures, on both APIs. What is read counts, not what is returned; only v4 ranks
 * server-side, so there `top` bounds what each request returns.
 */
export function valuesRead(q: Query, p: Plan): number {
  const rows = q.top && q.meta.backend === "v4" ? Math.min(p.rows, q.top.n * p.urls.length) : p.rows;
  return rows * q.measures.length;
}

/** Every row holds each measure, and a code and a name per dimension that varies and is not folded away. */
export function countedColumns(q: Query, p: Plan, shape: Shape = {}): number {
  const together = shape.together;
  let varying = 0;
  for (const id in p.counts) if (p.counts[id] !== 1 && id !== together) varying++;
  return q.measures.length + 2 * varying + (shape.extra?.(q, p) ?? 0);
}

/** How a tool shapes an answer, for its size checks. */
export interface Shape {
  /** Rows of the answer; default resultRows. */
  rows?: (p: Plan) => number;
  /** Columns the tool adds to a row after reading, on top of the measures and two per varying dimension. */
  extra?: (q: Query, p: Plan) => number;
  /** Dimensions the caller of the tool cannot choose: never named as something to ask less of. */
  fixed?: readonly string[];
  /**
   * A dimension the caller cannot choose either, whose selected codes every request holds all of, so that `run` can
   * fold each request's rows on their own. What is read in all may then be up to MAX_READ.
   */
  together?: string;
  /**
   * A sentence that the refusals on values, rows and cells add to their hint, asked only when a plan is refused. Where
   * it gives none, they say where CBS has its own files (`ownFiles`).
   */
  sentence?: (p: Planned) => string | undefined;
}

/** A factor of the size of a question: the measures, or the selected codes of one dimension. */
interface QueryFactor extends Factor {
  dim?: string;
}

/** Periods first, then the measures, then the other dimensions from large to small. */
function factorsOf(q: Query, p: Planned, fixed: readonly string[]): QueryFactor[] {
  const periods: QueryFactor[] = [];
  const others: QueryFactor[] = [];
  for (const d of q.meta.dims) {
    const count = p.counts[d.id] ?? 1;
    if (count <= 1 || fixed.includes(d.id)) continue;
    // periods are sent as a range, whatever their number
    if (isTime(d)) periods.push({ name: d.id, count, dim: d.id });
    else others.push({ name: d.id, count, dim: d.id, ...sendable(q, p, d) });
  }
  others.sort((a, b) => b.count - a.count);
  const measures = { name: "measures", count: q.measures.length, max: listable(q.measures.map((m) => m.id)) };
  return [...periods, measures, ...others];
}

const AS_LEVEL = ", as a level within one provincie or gemeente";

/** What one argument allows of a dimension: regions can also be asked as a level, other codes are listed. */
function sendable(q: Query, p: Planned, d: Dim): Pick<Factor, "max" | "note"> {
  const most = listable(selCodes(q.sel[d.id] ?? {}, codeList(p.cls, d.id)));
  return isGeo(d) ? { note: (n) => (n > most ? AS_LEVEL : "") } : { max: most };
}

/** How many of the first codes fit one argument as a comma list. */
function listable(codes: readonly string[]): number {
  let length = -1;
  let n = 0;
  for (const c of codes) {
    length += c.length + 1;
    if (length > DEFAULT_MAX_ARG_LENGTH) break;
    n++;
  }
  return n;
}

/** The query and plan with one count per factor. */
function resized(q: Query, p: Plan, factors: readonly QueryFactor[], counts: readonly number[]): [Query, Plan] {
  const sizes = { ...p.counts };
  let measures = q.measures;
  for (let i = 0; i < factors.length; i++) {
    const dim = (factors[i] as QueryFactor).dim;
    if (dim) sizes[dim] = counts[i] as number;
    else measures = q.measures.slice(0, counts[i]);
  }
  let rows = 1;
  for (const k in sizes) rows *= sizes[k] as number;
  return [{ ...q, measures }, { ...p, counts: sizes, rows }];
}

/** What to ask instead of a refused question: numbers that pass the limits on values, rows and cells. */
function askLess(q: Query, p: Planned, shape: Shape, maxRows = MAX_ROWS_CEILING): string {
  const { together } = shape;
  const fixed = [...(shape.fixed ?? []), ...(together ? [together] : [])];
  const factors = factorsOf(q, p, fixed);
  const rowsOf = (x: Query, y: Plan) => (shape.rows ? shape.rows(y) : resultRows(x, y));
  function passes(counts: readonly number[]): boolean {
    const [x, y] = resized(q, p, factors, counts);
    const rows = rowsOf(x, y);
    return readable(x, y, together) && rows <= MAX_ROWS_CEILING && rows * countedColumns(x, y, shape) <= MAX_CELLS;
  }
  function raise(counts: readonly number[]): string {
    const rows = rowsOf(...resized(q, p, factors, counts));
    return rows > maxRows ? ` (with maxRows ${rows})` : "";
  }
  return fitting(factors, passes, raise);
}

/**
 * Whether a resized plan reads few enough values. Folding per request, the largest request is estimated as the values
 * over the most codes a request can be split on.
 */
function readable(q: Query, p: Plan, together: string | undefined): boolean {
  const values = valuesRead(q, p);
  if (!together) return values <= MAX_VALUES;
  let codes = 1;
  for (const d of q.meta.dims) if (d.id !== together && splittable(q.sel[d.id], d)) codes = Math.max(codes, p.counts[d.id] ?? 1);
  return values <= MAX_READ && values / codes <= MAX_VALUES;
}

/** What the values of a question are made of: "400 RegioS x 31 Perioden x 1 measure". */
export function madeOf(q: Query, p: Plan): string {
  const of: string[] = [];
  for (const d of q.meta.dims) {
    const n = p.counts[d.id] ?? 1;
    if (n > 1) of.push(`${n} ${d.id}`);
  }
  of.push(`${q.measures.length} ${q.measures.length === 1 ? "measure" : "measures"}`);
  return of.join(" x ");
}

/** What a refusal adds to its hint: the sentence of the tool, or else where CBS has its own files. */
function addition(q: Query, p: Planned, shape: Shape): string {
  const sentence = shape.sentence?.(p);
  return sentence ? ` ${sentence}` : ownFiles(q.meta);
}

/** Refuses a plan that reads more values than one answer may (see MAX_VALUES and, folding per request, MAX_READ). */
export function assertReadable(q: Query, p: Planned, shape: Shape = {}, maxRows?: number): void {
  const values = valuesRead(q, p);
  const max = shape.together ? MAX_READ : MAX_VALUES;
  const part = p.part ?? 0;
  if (values <= max && part <= MAX_VALUES) return;
  const hint = askLess(q, p, shape, maxRows) + addition(q, p, shape);
  // the factors multiply to the values of the whole question, so they are named only with that number
  assertValues(values, madeOf(q, p), hint, part === values ? MAX_VALUES : max);
  // what is left is one request of several that is too large
  throw inputError(`one request of this question reads about ${part} values; one answer reads at most ${MAX_VALUES}`, hint);
}

/**
 * What to ask instead, where the caller says what passes: a question with fewer codes or measures, and its plan with
 * the rows that are left. `passes` holds for any smaller question when it holds for one. The numbers it names pass by
 * that estimate: a choice of the codes with the longest names can still be too large, and then the next refusal names a
 * smaller number.
 */
export function askFewer(q: Query, p: Planned, passes: (q: Query, p: Plan) => boolean): string {
  const factors = factorsOf(q, p, []);
  return fitting(factors, (counts) => passes(...resized(q, p, factors, counts)));
}

/** The hint of the maxRows refusal: above the highest maxRows, raising it is no way out. */
function maxRowsHint(q: Query, p: Planned, shape: Shape, rows: number, maxRows: number): string {
  if (rows > MAX_ROWS_CEILING) return askLess(q, p, shape, maxRows);
  return q.top && q.meta.backend === "v3" ? `${q.meta.id} is a v3 table: \`top\` ranks after fetching every row. ${MAX_ROWS_HINT}` : MAX_ROWS_HINT;
}

const STATLINE = "https://opendata.cbs.nl/statline/";

/**
 * Where the user gets CBS's own files of a table that is too large here, each on a line of its own that ends in the
 * address: a selection on the StatLine page, and the ZIP of the whole table, which CBS has for Dutch v4 tables only.
 * Empty for a table of another source. Nothing here asks for the ZIP or checks that it is there.
 */
export function ownFiles(meta: Meta): string {
  if (!meta.bron.startsWith(STATLINE)) return "";
  const page = `\nIf the user wants a file: on StatLine they can select fewer than 1000000 cells and save them as CSV, with the download icon at the top right: ${meta.bron}`;
  if (meta.backend !== "v4" || !meta.bron.includes("/CBS/nl/")) return page;
  return `${page}\nOr the whole table as a ZIP with codes, which can be hundreds of MB: https://datasets.cbs.nl/csv/CBS/nl/${meta.id}`;
}

/** The checks of planWithin, the values first: raising maxRows would not help there. */
function assertWithin(q: Query, p: Planned, maxRows: number, shape: Shape): void {
  assertReadable(q, p, shape, maxRows);
  const rows = shape.rows ? shape.rows(p) : resultRows(q, p);
  if (rows > maxRows) assertMaxRows(rows, maxRows, maxRowsHint(q, p, shape, rows, maxRows) + addition(q, p, shape));
  const columns = countedColumns(q, p, shape);
  if (rows * columns > MAX_CELLS) assertCells(rows, columns, askLess(q, p, shape, maxRows) + addition(q, p, shape));
}

/**
 * Plan a query and refuse it before fetching when it reads too many values, can return more than `maxRows` rows or
 * holds too many cells.
 */
export const planWithin = Effect.fn("cbs.planWithin")(function* (q: Query, maxRows: number, shape: Shape = {}): Effect.fn.Return<Planned, MetaError, Upstream | Cache> {
  const p = yield* plan(q, shape.together);
  yield* fromPure(() => assertWithin(q, p, maxRows, shape));
  return p;
});

/** Refuse before fetching: a selection estimated above `maxRows` rows. */
export function assertMaxRows(rows: number, maxRows: number, hint = MAX_ROWS_HINT): void {
  if (rows > maxRows) throw inputError(`this selection can return up to ${rows} rows (more than maxRows ${maxRows})`, hint);
}

/** Code lists of every dimension (from the query when buildQuery loaded them), then compile(). */
export const plan = Effect.fn("cbs.plan")(function* (q: Query, together?: string): Effect.fn.Return<Planned, MetaError, Upstream | Cache> {
  const cls: Record<string, CodeList> = { ...q.cls };
  const missing = q.meta.dims.filter((d) => !cls[d.id]);
  const lists = yield* Effect.forEach(missing, (d) => getCodes(q.meta, d.id), { concurrency: 4 });
  for (let i = 0; i < missing.length; i++) cls[(missing[i] as Dim).id] = lists[i] as CodeList;
  return { ...(yield* fromPure(() => compile(q, cls, together))), cls };
});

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
  /** Dimension no request is split on (see Shape.together). */
  together?: string | undefined;
}

type Sizes = Pick<Plan, "estimate" | "counts" | "rows">;
type SelMap = Record<string, Sel>;

/**
 * Longest v4 request URL we send, measured as the host sees it (`urlLength`: quotes are sent as %27).
 * The host's limit lies between 8 139 (HTTP 200) and 9 339 (414); 8 000 is the last safe bound below a proven 200.
 * It is not recorded whether those two probes measured raw or encoded length. Later probes (2026-12-19, 86165NED)
 * with a `String.length` of 7 988 and 8 588, about 10 100 and 10 800 encoded, both gave 414. After the fix,
 * 86165NED `@GM0363` sends 2 chunks of 6 016 and 5 993 encoded characters, and both answer 200.
 */
export const V4_URL_MAX = 8_000;

/** Characters of the URL on the wire: `new URL` percent-encodes the quotes of every code literal (`'` → `%27`). */
export function urlLength(url: string): number {
  return new URL(url).href.length;
}
/** Most requests one query is split into. */
const MAX_REQUESTS = 40;

/** Compile a query into the fewest requests; split on the largest code list when over the page/cap size or the URL limit. */
export function compile(q: Query, cls: Record<string, CodeList>, together?: string): Plan {
  const { meta } = q;
  const counts = new Map<string, number>();
  for (const d of meta.dims) counts.set(d.id, selCodes(q.sel[d.id] ?? {}, codeList(cls, d.id)).length);
  let rows = 1;
  for (const n of counts.values()) rows *= n;
  const estimate = meta.backend === "v4" ? rows * q.measures.length : rows;
  const sizes: Sizes = { estimate, counts: Object.fromEntries(counts), rows };
  // Columns come from the whole query, not from one request's chunk: a split chunk can hold a single code of
  // a dimension that still varies across the query, and leaving it out of $select merges rows of all chunks.
  const varying = meta.dims.filter((d) => counts.get(d.id) !== 1).map((d) => d.id);
  const ctx: UrlContext = { q, cls, varying, together };
  return meta.backend === "v4" ? compileV4(ctx, sizes) : compileV3(ctx, sizes);
}

/**
 * v3: over the row cap, go straight to the ODataFeed (pages of 10 000) with the original filter — OR-lists of
 * thousands of padded keys get the connection reset — unless an explicitly listed dimension splits into few short URLs.
 * Folding per request, every request must hold all codes of `together`, and `part` says how much the largest one reads.
 */
function compileV3(ctx: UrlContext, sizes: Sizes): Plan {
  const { q, together } = ctx;
  // one request for the whole selection
  const whole = sizes.rows * q.measures.length;
  const one = (url: string): Plan => ({ urls: [url], ...sizes, shares: [whole], ...(together ? { part: whole } : {}) });
  if (sizes.estimate <= V3_CAP || q.top) return one(requestUrl(ctx, q.sel));
  const fallback = (): Plan => one(asFeed(requestUrl(ctx, q.sel)));
  const big = splitDim(q.sel, q.meta.dims, sizes.counts, together);
  if (!big) return fallback();
  const chunks = pageChunks(ctx, big, together ? foldingCap(sizes, big) : V3_CAP, sizes.estimate, q.sel);
  const shares: number[] = [];
  const urls = chunks.map((c) => {
    const rows = chunkRows(ctx, q.sel, c, sizes);
    shares.push(rows * q.measures.length);
    const url = requestUrl(ctx, c);
    // folded requests can hold more rows than the ODataApi answers: asking it first would only cost a refusal
    return together && rows > V3_CAP ? asFeed(url) : url;
  });
  if (urls.length > MAX_REQUESTS || urls.some((u) => urlLength(u) > 12_000)) return fallback();
  return { urls, ...sizes, split: big.id, shares, ...(together ? { part: largest(shares) } : {}) };
}

/** The same v3 request on the ODataFeed, which pages instead of refusing above the row cap. */
function asFeed(url: string): string {
  return url.replace("/ODataApi/", "/ODataFeed/");
}

/**
 * The rows per folded v3 request: a page of the row cap, or more where that many requests would pass MAX_REQUESTS.
 * One request for the whole selection is often more than one answer may fold at once, larger chunks are not.
 */
function foldingCap(sizes: Sizes, big: Dim): number {
  const codes = sizes.counts[big.id] as number;
  return Math.max(V3_CAP, Math.ceil((Math.ceil(codes / MAX_REQUESTS) * sizes.estimate) / codes));
}

/**
 * v4: every URL stays within V4_URL_MAX, in at most MAX_REQUESTS requests. When that fails, complete groups of
 * listed codes collapse to `startswith` and it is tried once more; then the caller is asked to narrow the selection.
 */
function compileV4(ctx: UrlContext, sizes: Sizes): Plan {
  const { q } = ctx;
  const fit = fitRequests(ctx, q.sel, sizes) ?? fitCollapsed(ctx, sizes);
  if (!fit) {
    throw inputError(
      `${q.meta.id}: this selection needs more than ${MAX_REQUESTS} requests of at most ${V4_URL_MAX} characters`,
      "Narrow the selection: fewer codes or measures, or select a whole level, prefix or group (e.g. a gemeente's buurten as `BU0363*`) instead of listing codes.",
    );
  }
  // a ranked request returns its own `top` at most: the server cuts it
  const top = q.top?.n;
  const shares = top === undefined ? fit.shares : fit.shares.map((n) => Math.min(n, top));
  return { urls: fit.urls, ...sizes, shares, ...(fit.split ? { split: fit.split } : {}), ...(ctx.together ? { part: largest(fit.shares) } : {}) };
}

/** The second try: the same query with its complete groups collapsed to prefixes. */
function fitCollapsed(ctx: UrlContext, sizes: Sizes): ReturnType<typeof fitRequests> {
  const sel = collapseGroups(ctx, ctx.q.sel);
  return sel && fitRequests(ctx, sel, sizes);
}

/** The requests for one v4 selection, each within the URL limit; undefined when that cannot be done. */
function fitRequests(ctx: UrlContext, sel: SelMap, sizes: Sizes): { urls: string[]; split?: string; shares: number[] } | undefined {
  const { q } = ctx;
  sel = dropCovered(sel);
  const single = requestUrl(ctx, sel);
  const paged = sizes.estimate > V4_PAGE && !q.top;
  const whole = sizes.rows * q.measures.length;
  if (urlLength(single) <= V4_URL_MAX && !paged) return { urls: [single], shares: [whole] };
  // Too big for one page, or for one URL: split an explicitly listed dimension into parallel chunks, halving the
  // chunks whose URL is still too long. A page-sized selection that does not split is fetched in nextLink pages.
  const big = paged ? splitDim(sel, q.meta.dims, sizes.counts, ctx.together) : undefined;
  const chunks = fitChunks(ctx, big ? pageChunks(ctx, big, V4_PAGE, sizes.estimate, sel) : [sel]);
  if (chunks) {
    // unchanged dimensions share one Sel object across all chunks: the split ones are those that differ
    const split = q.meta.dims.filter((d) => chunks.some((c) => c[d.id] !== chunks[0]?.[d.id])).map((d) => d.id).join(",");
    const shares = chunks.map((c) => chunkRows(ctx, sel, c, sizes) * q.measures.length);
    return { urls: chunks.map((s) => requestUrl(ctx, s)), shares, ...(split ? { split } : {}) };
  }
  return urlLength(single) <= V4_URL_MAX ? { urls: [single], shares: [whole] } : undefined;
}

// at most MAX_REQUESTS shares
function largest(shares: readonly number[]): number {
  return Math.max(0, ...shares);
}

/** The rows one chunk of `sel` selects. */
function chunkRows(ctx: UrlContext, sel: SelMap, chunk: SelMap, sizes: Sizes): number {
  let n = sizes.rows;
  // a handful of dimensions; the unchanged ones share their Sel object with `sel`
  for (const d of ctx.q.meta.dims) {
    const s = chunk[d.id];
    if (s && s !== sel[d.id]) n = (n / (sizes.counts[d.id] as number)) * selCodes(s, codeList(ctx.cls, d.id)).length;
  }
  return n;
}

/** Without the listed codes a prefix of the same Sel already covers (they would be fetched twice once split). */
function dropCovered(sel: SelMap): SelMap {
  let out = sel;
  for (const [id, s] of Object.entries(sel)) {
    const prefix = s.prefix;
    if (!prefix?.length || !s.codes) continue;
    const { codes: _codes, ...rest } = s;
    const left = s.codes.filter((c) => !prefix.some((p) => c.startsWith(p)));
    if (left.length === s.codes.length) continue;
    out = { ...out, [id]: left.length ? { ...rest, codes: left } : rest };
  }
  return out;
}

/** Halve every selection whose URL is over the limit, depth-first and in order; undefined past MAX_REQUESTS or when one cannot be halved. */
function fitChunks(ctx: UrlContext, start: readonly SelMap[]): SelMap[] | undefined {
  const out: SelMap[] = [];
  const todo = [...start].reverse();
  while (todo.length) {
    const sel = todo.pop() as SelMap;
    if (urlLength(requestUrl(ctx, sel)) <= V4_URL_MAX) out.push(sel);
    else {
      const halves = halve(ctx.q, sel, ctx.together);
      if (!halves) return undefined;
      todo.push(halves[1], halves[0]);
    }
    if (out.length + todo.length > MAX_REQUESTS) return undefined;
  }
  return out;
}

/** Split the listed dimension with the most codes in two; a prefix stays with the first half only. */
function halve(q: Query, sel: SelMap, together: string | undefined): [SelMap, SelMap] | undefined {
  let best: Sel | undefined;
  let id = "";
  for (const d of q.meta.dims) {
    const s = sel[d.id];
    if (d.id !== together && s?.codes && s.codes.length > (best?.codes?.length ?? 1)) {
      best = s;
      id = d.id;
    }
  }
  if (!best?.codes) return undefined;
  const { prefix: _prefix, ...rest } = best;
  const mid = Math.ceil(best.codes.length / 2);
  return [
    { ...sel, [id]: { ...best, codes: best.codes.slice(0, mid) } },
    { ...sel, [id]: { ...rest, codes: best.codes.slice(mid) } },
  ];
}

/** Code-id prefix of level plus gemeente (`BU0363`, `WK0363`). */
const GROUP = /^[A-Z]{2}\d{4}/;

/** Replace every complete group of listed geo codes (all codes of the list under one `XX0000` prefix, at least 2) by a prefix. */
function collapseGroups(ctx: UrlContext, sel: SelMap): SelMap | undefined {
  const out = { ...sel };
  let changed = false;
  for (const d of ctx.q.meta.dims) {
    const s = sel[d.id];
    const c = d.kind === "GeoDimension" && s?.codes ? collapseDim(s, codeList(ctx.cls, d.id)) : undefined;
    if (c) {
      out[d.id] = c;
      changed = true;
    }
  }
  return changed ? out : undefined;
}

function collapseDim(s: Sel, cl: CodeList): Sel | undefined {
  const listed = new Set(s.codes);
  const groups = new Map<string, string[]>();
  for (const { id } of cl.codes) {
    if (!GROUP.test(id)) continue;
    const p = id.slice(0, 6);
    const members = groups.get(p);
    if (members) members.push(id);
    else groups.set(p, [id]);
  }
  const prefix: string[] = [];
  const gone = new Set<string>();
  for (const [p, members] of groups) {
    if (members.length < 2 || !members.every((id) => listed.has(id))) continue;
    prefix.push(p);
    for (const id of members) gone.add(id);
  }
  if (!prefix.length) return undefined;
  const codes = (s.codes as string[]).filter((id) => !gone.has(id));
  const out: Sel = { prefix: [...(s.prefix ?? []), ...prefix] };
  if (codes.length) out.codes = codes;
  if (s.wide) out.wide = true;
  return out;
}

/** Whether a request can be split on a dimension: the codes are listed (no prefix); periods always can when folding per request. */
function splittable(s: Sel | undefined, d: Dim, folding = true): boolean {
  return (!!s?.codes && !s.prefix) || (folding && isTime(d));
}

/** The dimension to split a big request on: the splittable one with the most codes, never `together`. */
function splitDim(sel: SelMap, dims: readonly Dim[], counts: Record<string, number>, together?: string): Dim | undefined {
  let big: Dim | undefined;
  let most = 0;
  for (const d of dims) {
    const n = counts[d.id] ?? 0;
    if (n > 1 && d.id !== together && splittable(sel[d.id], d, together !== undefined) && (!big || n > most)) {
      big = d;
      most = n;
    }
  }
  return big;
}

/** One selection per chunk of the split dimension's codes, sized to fill a page/call of `cap`. */
function pageChunks(ctx: UrlContext, big: Dim, cap: number, estimate: number, sel: SelMap): SelMap[] {
  // periods split without listed codes: a prefix would select them again in every chunk
  const { prefix: _prefix, ...bigSel } = sel[big.id] ?? {};
  const codes = selCodes(sel[big.id] ?? {}, codeList(ctx.cls, big.id));
  const per = Math.max(1, Math.floor((cap * codes.length) / estimate));
  const out: SelMap[] = [];
  for (let i = 0; i < codes.length; i += per) out.push({ ...sel, [big.id]: { ...bigSel, codes: codes.slice(i, i + per) } });
  return out;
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

/** Above this many measures a v3 page of V3_CAP rows holds more than MAX_VALUES values. */
const V3_MANY_MEASURES = MAX_VALUES / V3_CAP;

/** v3 TypedDataSet: wide format (one column per measure). */
function v3Url(ctx: UrlContext, dimFilters: readonly (string | undefined)[]): string {
  const { meta, measures } = ctx.q;
  return `${meta.host}/ODataApi/OData/${meta.id}/TypedDataSet${qs({
    $filter: and(...dimFilters) || undefined,
    $select: [...ctx.varying, ...measures.map((m) => m.id)].join(","),
    // with this many measures one page of rows can already hold too many values: ask one row more than may be read
    $top: measures.length > V3_MANY_MEASURES ? Math.floor(MAX_VALUES / measures.length) + 1 : undefined,
    $format: "json",
  })}`;
}

function cell(m: Measure, v: unknown): Cell {
  if (v == null) return null;
  if (m.type === "String") return String(v).trim();
  return typeof v === "number" ? v : typeof v === "string" ? v.trim() : null;
}

/** Dimensions of a query split into fixed ("Title (code)", one selected code) and varying (code → title for labels). */
export interface DimSplit {
  fixed: Record<string, string>;
  varying: Dim[];
  titles: Map<string, Map<string, string>>;
}

export function splitDims(q: Query, cls: Record<string, CodeList>): DimSplit {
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
  const split = splitDims(q, cls);
  const rows = new Map<string, Row>();
  wideRows(q, split, raw, rows);
  const { fixed, varying } = split;
  const out = [...rows.values()];
  if (q.meta.backend === "v4" && !q.top && varying.length) sortByTableOrder(out, varying, cls);
  return { fixed, varying, rows: out };
}

/**
 * Adds response rows to `rows`, one wide row per combination of the varying dimensions, in order of arrival. A row that
 * is there already is written further. Returns the key of the last response row, undefined when there is none.
 */
export function wideRows(q: Query, split: DimSplit, raw: readonly RawRow[], rows: Map<string, Row>): string | undefined {
  const { varying, titles } = split;
  const put = valueWriter(q);
  const keyParts = new Array<string>(varying.length);
  let last: string | undefined;
  for (const r of raw) {
    readKey(q.meta.id, varying, r, keyParts);
    const k = keyParts.join("|");
    let row = rows.get(k);
    if (!row) {
      row = newRow(varying, keyParts, titles, q.measures);
      rows.set(k, row);
    }
    put(row, r);
    last = k;
  }
  return last;
}

/** The varying dimensions' codes of a response row into `keyParts` (reused across rows). */
function readKey(table: string, varying: readonly Dim[], r: RawRow, keyParts: string[]): void {
  for (let i = 0; i < varying.length; i++) {
    const d = varying[i] as Dim;
    const v = r[d.id];
    if (v == null)
      throw new UpstreamError({ source: SOURCE_ID, status: 0, message: `${table}: response rows lack ${d.id}, which varies in this query; refusing to merge rows across ${d.id}`, reason: "refused" });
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

/** Rows of one request (every code of `Shape.together` in it) → the few rows kept of them. */
export type Fold = (rows: Row[]) => Row[];

/**
 * Run a query: parallel requests, v4 long → wide pivot, labels from cached code lists. `planned`: the plan a caller
 * already made (to check its size first). `fold`: for a plan made with `together`, each request's rows are folded
 * before the next is read, and only the folded rows are kept.
 */
export const run = Effect.fn("cbs.run")(function* (q: Query, planned?: Planned, fold?: { together: string; rows: Fold }): Effect.fn.Return<Result, MetaError, Upstream | Cache | Memo> {
  const p = planned ?? (yield* plan(q, fold?.together));
  // again for the callers that did not plan within a number of rows
  yield* fromPure(() => assertReadable(q, p, fold ? { together: fold.together } : {}));
  const read = fold ? readFolded(q, p, fold) : readResult(q, p);
  return yield* inTurn(valuesRead(q, p), read, SOURCE_ID);
});

/** The requests of a plan, pivoted into the Result. */
const readResult = Effect.fn("cbs.readResult")(function* (q: Query, p: Planned): Effect.fn.Return<Result, MetaError, Upstream | Cache> {
  const raw = yield* fetchRows(q, p);
  const { fixed, varying, rows } = yield* fromPure(() => pivot(q, p.cls, raw));
  return toResult(q, p, fixed, dropEmptyRows(q, varying, rows));
});

/**
 * Each request read, pivoted with the whole query and folded on its own; as many side by side as MAX_VALUES allows.
 * With more than one request the rows are put in table order at the end, as one request gives them.
 *
 * Folds take turns with other calls: a request that comes from the store has nothing to wait for, so there is a yield
 * before each fold. They take turns among themselves too, or the readers would all yield at once.
 */
const readFolded = Effect.fn("cbs.readFolded")(function* (q: Query, p: Planned, fold: { together: string; rows: Fold }): Effect.fn.Return<Result, MetaError, Upstream | Cache> {
  const concurrency = Math.max(1, Math.min(4, Math.floor(MAX_VALUES / (p.part ?? MAX_VALUES))));
  const one = requests(q, p, MAX_READ);
  const folding = yield* Semaphore.make(1);
  const parts = yield* Effect.forEach(
    p.urls,
    (u) =>
      Effect.flatMap(one(u), (raw) => {
        const folded = fromPure(() => {
          const { fixed, varying, rows } = pivot(q, p.cls, raw);
          const kept = dropEmptyRows(q, varying, rows);
          return { fixed, varying, rows: fold.rows(kept.rows), dropped: kept.dropped };
        });
        return Semaphore.withPermit(folding)(Effect.andThen(Effect.yieldNow, folded));
      }),
    { concurrency },
  );
  const rows: Row[] = [];
  let dropped = 0;
  for (const part of parts) {
    for (const r of part.rows) rows.push(r);
    dropped += part.dropped;
  }
  const first = parts[0] as (typeof parts)[number];
  if (parts.length > 1) sortByTableOrder(rows, first.varying.filter((d) => d.id !== fold.together), p.cls);
  return toResult(q, p, first.fixed, { rows, dropped });
});

/** The pivoted rows as a Result: ranked client-side (v3 ignores $orderby; several v4 chunks each hold their own top), provisional periods, notes. */
export function toResult(q: Query, p: Planned, fixed: Record<string, string>, kept: { rows: Row[]; dropped: number }): Result {
  const { meta } = q;
  const out = q.top && (meta.backend === "v3" || p.urls.length > 1) ? rankRows(kept.rows, (q.measures[0] as Measure).key, q.top) : kept.rows;
  const time = meta.dims.find(isTime);
  const result: Result = {
    tabel: meta.id,
    titel: meta.title,
    bron: meta.bron,
    ...gewijzigdOf(meta.modified),
    api: meta.backend,
    vast: fixed,
    kolommen: Object.fromEntries(q.measures.map((m) => [m.key, column(m)])),
    rijen: out,
  };
  if (time) result.voorlopig = provisional(q.sel[time.id] ?? {}, codeList(p.cls, time.id));
  if (kept.dropped) result.legeRijenWeggelaten = kept.dropped;
  const lets = [meta.note, q.newer].filter(Boolean);
  if (lets.length) result.let = lets.join("; ");
  return result;
}

/**
 * Observation pages are stored this long: the table's `Modified` in the key retires them when the table changes.
 * Why 30 days is safe: CBS publishes a correction as a new delivery with a new `Modified` (catalog field
 * `ReasonDelivery: "Correctie"`; seen 2026-12-20: five such deliveries in the month before, each with its own stamp).
 * The catalog with the stamps is re-read every 24 h, so a corrected table gets a new key within a day, and the rows
 * under one stamp are that delivery's data.
 */
const OBS_TTL_S = 30 * 86_400;
/** How long a stored page may answer an upstream failure: a day past its fresh time (31 days), not longer. */
const OBS_STALE_S = 31 * 86_400;
/**
 * The old lifetime (6 h fresh, a day of fallback) for a page whose key holds no real stamp. The catalog's `Modified`
 * is always read from a catalog row, so this is a guard against a row without one ("undefined", "null" or "" after
 * String()): nothing would retire a long-lived page when the table changes.
 */
const OBS_UNSTAMPED_TTL_S = 6 * 3600;
const OBS_UNSTAMPED_STALE_S = 24 * 3600;
const REAL_STAMP = /\d{4}-\d{2}-\d{2}/;
/**
 * A page whose rows serialize to this many characters or more is answered but not stored. Raw JSON, while the store
 * compresses about twentyfold: average age of every gemeente is 7.3 million characters and a few hundred KB stored.
 */
const OBS_MAX_STORED = 16_000_000;

/** A request's rows, with whether they are small enough to store. */
interface Page {
  rows: RawRow[];
  small: boolean;
}

function obsLifetime(stamp: string): { ttlSeconds: number; staleSeconds: number } {
  return REAL_STAMP.test(stamp) ? { ttlSeconds: OBS_TTL_S, staleSeconds: OBS_STALE_S } : { ttlSeconds: OBS_UNSTAMPED_TTL_S, staleSeconds: OBS_UNSTAMPED_STALE_S };
}

/** One request's rows through the cache under the URL and the table's Modified (once per page: one stringify). */
function cachedPage<E>(q: Query, u: string, load: Effect.Effect<RawRow[], E, Upstream>) {
  const fetch = Effect.map(load, (rows): Page => ({ rows, small: JSON.stringify(rows).length < OBS_MAX_STORED }));
  const route = { source: SOURCE_ID, key: `obs:${q.meta.stamp}:${u}`, ...obsLifetime(q.meta.stamp), valid: (v: Page) => v.small };
  return Effect.flatMap(Effect.service(Cache), (cache) => Effect.map(cache.cached(route, fetch), (page) => page.rows));
}

/**
 * Observations one request returns: its share of the estimate (an even split: halved chunks can be uneven, so this is
 * an estimate that only decides whether to skip the cache; the OBS_MAX_STORED guard still protects storage), and at most `top` on v4 (the server ranks).
 */
function pageEstimate(q: Query, p: Plan): number {
  const per = p.estimate / p.urls.length;
  return q.top && q.meta.backend === "v4" ? Math.min(per, q.top.n) : per;
}

export function tooManyRead(): ToolInputError {
  return inputError(`this question reads more than ${MAX_VALUES} values, the most one answer reads`, "Ask for fewer periods or measures.");
}

/** How many times its own share a request may bring: a code list can lag behind the data. */
const SHARE_MARGIN = 4;

/**
 * The values one request may bring: a few times what its own selection holds, at least what is read without waiting
 * for a place, and never more than one answer reads. So a small question stays small whatever arrives.
 */
function mostValues(share: number): number {
  return Math.min(MAX_VALUES, Math.max(NO_WAIT, SHARE_MARGIN * share));
}

function tooManyInOne(most: number): ToolInputError {
  if (most === MAX_VALUES) return tooManyRead();
  return inputError(`one request of this question brought more than ${most} values, several times what its selection holds`, "Ask for fewer periods or measures.");
}

/**
 * Reads one request of a plan. An estimate from code lists can be too low, so what arrives is bounded too: each request
 * inside its stored fetch by its own share (a part is never stored as the whole), and all requests together by `total`
 * values. The bound follows from the URL, so callers that share a request agree on it. Make it inside the effect that
 * uses it: it adds up what its requests brought.
 */
export function requests(q: Query, p: Plan, total: number) {
  const v3 = q.meta.backend === "v3";
  // a v3 row holds every measure
  const perRow = v3 ? q.measures.length : 1;
  const shares = new Map(p.urls.map((u, i) => [u, p.shares[i] as number]));
  // a page this big is not stored: skip the cache round trip
  const bulky = pageEstimate(q, p) > V4_PAGE;
  let seen = 0;
  return (u: string) => {
    const values = mostValues(shares.get(u) ?? 0);
    const most = Math.floor(values / perRow);
    const load = atMost(v3 ? v3Fetch(u, { ...CBS, max: most + 1 }) : v4All(u, most + 1), most, () => tooManyInOne(values));
    return Effect.flatMap(bulky ? load : cachedPage(q, u, load), (rows) => {
      seen += rows.length;
      return seen * perRow > total ? Effect.fail(tooManyRead()) : Effect.succeed(rows);
    });
  };
}

/** Every response row of the plan's requests (4 in parallel), in request order. */
function fetchRows(q: Query, p: Plan): Effect.Effect<RawRow[], CbsError | ToolInputError, Upstream | Cache> {
  return Effect.suspend(() =>
    Effect.map(Effect.forEach(p.urls, requests(q, p, MAX_VALUES), { concurrency: 4 }), (parts) => {
      const raw: RawRow[] = [];
      for (const part of parts) for (const r of part) raw.push(r);
      return raw;
    }),
  );
}

/**
 * Code lists carry historical codes (merged gemeenten, old wijken): drop rows that are empty for every
 * measure when the selection was expanded from a prefix/group/* rather than listed explicitly.
 */
export function dropEmptyRows(q: Query, varying: readonly Dim[], rows: Row[]): { rows: Row[]; dropped: number } {
  if (!varying.some((d) => isExpanded(q.sel[d.id]))) return { rows, dropped: 0 };
  const kept = rows.filter((r) => q.measures.some((m) => r[m.key] != null));
  return { rows: kept, dropped: rows.length - kept.length };
}

/** A selection expanded from a prefix, group or `*` (or every code) rather than listed explicitly. */
export function isExpanded(s: Sel | undefined): boolean {
  return !!s?.wide || (!s?.codes && !s?.prefix);
}

/** The `top.n` rows with a number in column `k`, highest first (lowest with `desc` false). */
export function rankRows(rows: readonly Row[], k: string, top: { n: number; desc: boolean }): Row[] {
  return rankOn(rows, k, { top: top.n, ascending: !top.desc, valued: true }).rows;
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
  /**
   * What the caller read already: its Meta (the one `getMeta(table, v3)` answers) and code lists. Used only while the
   * Meta stays the same; when the measures send the query to v4 after all, its own metadata and lists are read.
   */
  loaded?: Loaded;
}

/**
 * Build a Query from user-level input: a selection string per dimension id (case-insensitive; missing → the
 * dimension's total code / latest period), and a measure string (ids, column keys or title fragments; none = all).
 */
export const buildQuery = Effect.fn("cbs.buildQuery")(function* (table: string, dims: Record<string, string>, measures?: string, o: BuildOptions = {}): Effect.fn.Return<Query, MetaError, MetaServices> {
  const { meta, ms } = yield* metaAndMeasures(table, measures, o);
  const lower = new Map<string, string>();
  for (const k in dims) lower.set(k.toLowerCase(), dims[k] as string);
  const known = new Set(meta.dims.map((d) => d.id.toLowerCase()));
  for (const k of lower.keys())
    if (!known.has(k)) return yield* inputError(`${meta.id} has no dimension ${k}`, `Dimensions: ${meta.dims.map((d) => d.id).join(", ")} (see cbs_table_info).`);
  const sel: Record<string, Sel> = {};
  const cls: Record<string, CodeList> = {};
  yield* Effect.forEach(
    meta.dims,
    (d) =>
      Effect.gen(function* () {
        const cl = yield* loadedCodes(o.loaded, meta, d.id);
        cls[d.id] = cl;
        sel[d.id] = yield* fromPure(() => dimSel(meta, d, cl, lower.get(d.id.toLowerCase())));
      }),
    { concurrency: 4, discard: true },
  );
  if (o.top && ms.length !== 1) {
    const list = ms.map((x) => `${x.id}=${x.title}`).join("; ").slice(0, 400);
    return yield* inputError(`top ranks one measure; the measures matched ${ms.length}`, `Pick one: ${list}.`);
  }
  const q: Query = { meta, sel, measures: ms, cls };
  if (o.top) q.top = { n: o.top, desc: !o.asc };
  const newer = unsaidNewer(meta, cls, lower);
  if (newer) q.newer = newer;
  return q;
});

const PLAIN_LATEST = /^\s*((laatste|latest|last)(\s*:\s*1)?)?\s*$/i;

/** What is newer than the period the default (or a plain "laatste") picked. */
function unsaidNewer(meta: Meta, cls: Record<string, CodeList>, lower: ReadonlyMap<string, string>): string | undefined {
  const time = meta.dims.find(isTime);
  if (!time || !PLAIN_LATEST.test(lower.get(time.id.toLowerCase()) ?? "")) return undefined;
  return newerThanLatest(codeList(cls, time.id).codes);
}

/** One dimension's selection: the user's string, else its default code (total / latest period). */
function dimSel(meta: Meta, d: Dim, cl: CodeList, v: string | undefined): Sel {
  if (v !== undefined && v.trim() !== "") return resolveSel(d, cl, v);
  const c = defaultCode(meta, d, cl);
  if (c) return { codes: [c] };
  const examples = cl.codes.slice(0, 5).map((x) => `${x.id}=${x.title}`);
  throw inputError(`no default for ${d.id} in ${meta.id}`, `Select it in filters, e.g. {"${d.id}": "*"} or one code (${examples.join("; ")}).`);
}

/**
 * The table's metadata and the measures asked. Served from v3 because v4 lags, but asked for by v4 measure ids
 * (shortcuts, politie): use v4 after all; when v4 doesn't know them either, the v3 error stands.
 */
const metaAndMeasures = Effect.fn("cbs.metaAndMeasures")(function* (table: string, measures: string | undefined, o: BuildOptions): Effect.fn.Return<{ meta: Meta; ms: Measure[] }, MetaError, MetaServices> {
  const meta = o.loaded?.meta ?? (yield* getMeta(table, o.v3));
  const first = yield* Effect.result(fromPure(() => resolveMeasures(meta, measures)));
  if (first._tag === "Success") return { meta, ms: first.success };
  if (o.v3 || !meta.note) return yield* Effect.fail(first.failure);
  const m4 = yield* getMeta(table, false, true);
  const second = yield* Effect.result(fromPure(() => resolveMeasures(m4, measures)));
  if (second._tag === "Success") return { meta: m4, ms: second.success };
  return yield* Effect.fail(first.failure);
});
