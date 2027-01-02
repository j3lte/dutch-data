/**
 * OGC API Features (PDOK and others). Server-side: CQL2-text filters on the collection's queryables (OGC API
 * Features Part 3, PDOK), else equality as query parameters; bbox; paging via `links[rel=next]`. Client-side:
 * other filters, group, order, count (PDOK has no `numberMatched`: counting means paging, max 10 000 features).
 * A non-queryable property in a server filter, or an unknown query parameter, is an HTTP 400 on PDOK; no
 * `skipGeometry`/`properties`. There is no server offset (PDOK pages with a cursor), so `offset` means fetching every
 * feature before it. No parameter leaves the geometry out (342 gemeenten: 10 MB), so the attribute rows of a scan
 * that sends the server no filter are kept.
 */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { fromPure, inputError, UpstreamError } from "../../core/errors.ts";
import { holding } from "../../core/http/count.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import type { ToolFailure } from "../../core/tool.ts";
import { sqlString } from "../../lib/sql.ts";
import { featureRow, finish, MAX_SCAN, type Fetched } from "./features.ts";
import { cachedFor, DAY, getJson, isDeepReply, SOURCE } from "./http.ts";
import { aggregateOnly, condFilter, literal, LIKE_WILDCARD, needsScan, type Cond, type Result, type Row, type Spec } from "./spec.ts";

const OGC_BASE = /^(.*\/ogc\/v\d[^/]*)(?:\/collections\/([^/?#]+))?/;
const FILTER_CONF = /ogcapi-features-3\/[\d.]+\/conf\/filter$/;
const CQL2_TEXT = /cql2-text$/;
const CASEI = /case-insensitive-comparison$/;
const TIMEOUT_MS = 60_000;
const PAGE = 1000;
/** Attribute rows kept per collection for this long (as fresh as a row query) and up to this many characters of JSON. */
const ROWS_TTL = 15 * 60;
const MAX_KEPT_CHARS = 4_000_000;
/** Query parameters of OGC API Features (Parts 1–3, CRS) and common paging: never a property filter parameter. */
const RESERVED = new Set([
  "f",
  "limit",
  "offset",
  "startindex",
  "cursor",
  "page",
  "bbox",
  "bbox-crs",
  "crs",
  "datetime",
  "filter",
  "filter-lang",
  "filter-crs",
  "properties",
  "skipgeometry",
  "sortby",
  "ids",
  "q",
]);
const BACKSLASH = /\\/;

interface Collection {
  id: string;
  title: string;
}

function collections(base: string): Effect.Effect<Collection[], ToolFailure, Upstream | Cache> {
  const url = `${base}/collections?f=json`;
  const fetch = getJson<{ collections?: { id?: string; title?: string }[] }>(url).pipe(
    Effect.flatMap((j) => holding(j, { rows: "collections" }, url, SOURCE)),
    Effect.map((j) => j.collections.map((c) => ({ id: c.id ?? "", title: c.title ?? "" }))),
  );
  return cachedFor("ogc-collections", url, DAY, fetch);
}

const ogcCollection = Effect.fn("overheid.ogcCollection")(function* (endpoint: string, laag?: string): Effect.fn.Return<{ base: string; id: string }, ToolFailure, Upstream | Cache> {
  const m = OGC_BASE.exec(endpoint);
  if (!m) return yield* inputError(`not an OGC API endpoint: ${endpoint}`, "Expected …/ogc/v1[/collections/<id>].");
  const base = m[1] as string;
  if (m[2] && !laag) return { base, id: decodeURIComponent(m[2]) };
  const cols = yield* collections(base);
  const want = laag?.toLowerCase();
  const c = want ? cols.find((x) => x.id === laag || x.title.toLowerCase() === want) : cols.length === 1 ? cols[0] : undefined;
  if (!c) {
    const ids = cols.map((x) => x.id);
    return yield* inputError("choose a collection with `layer`", `Collections: ${ids.slice(0, 100).join(", ")}${ids.length > 100 ? ", …" : ""}`);
  }
  return { base, id: c.id };
});

type ColumnType = "number" | "text" | "boolean";

const BOOLEAN = /^(true|false)$/i;

/** A filter value by the column's type; CQL2 writes a boolean bare. */
function typed(v: string, type: ColumnType | undefined): string {
  if (type === "boolean" && BOOLEAN.test(v)) return v.toLowerCase();
  return literal(v, type === undefined ? undefined : type === "number");
}

/**
 * CQL2-text for conditions the server can evaluate (Part 3 filter, queryable properties). LIKE values are sent as
 * they are: escaping differs per backend (PDOK's GeoPackage/SQLite has no escape character), so ogc() keeps a `~`
 * value with %, _ or a backslash local.
 */
export function cql2(cs: readonly Cond[], casei: boolean, types?: Caps["types"]): string {
  return cs
    .map((c) => {
      if (c.op === "~") return casei ? `CASEI(${c.veld}) LIKE CASEI(${sqlString(`%${c.waarde}%`)})` : `${c.veld} LIKE ${sqlString(`%${c.waarde}%`)}`;
      return `${c.veld} ${c.op === "!=" ? "<>" : c.op} ${typed(c.waarde, types?.get(c.veld))}`;
    })
    .join(" AND ");
}

export interface Caps {
  filter: boolean;
  casei: boolean;
  queryables: string[];
  /** No Part 3 and no /queryables document: which parameters exist is unknown, not "none". */
  undeclared?: boolean;
  /** Per queryable: number, text or boolean; absent when the type is something else or not told. */
  types?: ReadonlyMap<string, ColumnType>;
}

/**
 * A 4xx, or a 200 that isn't usable JSON, is a real answer ("not supported here") and may be cached as absent. 5xx, 429 and
 * network errors are transient: they throw, so a 24 h cache entry never records a passing outage as "no filter".
 */
function absent(err: unknown): boolean {
  if (isDeepReply(err)) return true;
  if (!(err instanceof UpstreamError) || err.status === 429) return false;
  return (err.status >= 400 && err.status < 500) || (err.status >= 200 && err.status < 300);
}

function conformance(cs: readonly string[]): { filter: boolean; casei: boolean } {
  return { filter: cs.some((c) => FILTER_CONF.test(c)) && cs.some((c) => CQL2_TEXT.test(c)), casei: cs.some((c) => CASEI.test(c)) };
}

/** What the server's conformance declaration says it can filter (cached a day; only the base URL is needed). */
function conformanceOf(base: string): Effect.Effect<{ filter: boolean; casei: boolean }, ToolFailure, Upstream | Cache> {
  const confUrl = `${base}/conformance?f=json`;
  const fetch = getJson<{ conformsTo?: string[] }>(confUrl).pipe(
    Effect.catchIf(absent, () => Effect.succeed({ conformsTo: [] as string[] })),
    Effect.map((j) => conformance(j.conformsTo ?? [])),
  );
  return cachedFor("ogc-conformance", confUrl, DAY, fetch);
}

/** Without Part 3 the queryables only declare which equality parameters exist: fetched when a filter asks. */
const ogcCaps = Effect.fn("overheid.ogcCaps")(function* (base: string, id: string, conf: { filter: boolean; casei: boolean }, filters: readonly Cond[]): Effect.fn.Return<Caps, ToolFailure, Upstream | Cache> {
  if (!conf.filter && !filters.length) return { filter: false, casei: false, queryables: [] };
  const props = yield* queryableProps(base, id);
  if (!props) return { ...conf, queryables: [], undeclared: !conf.filter };
  return { ...conf, queryables: props.map((p) => p.veld), types: columnTypes(props) };
});

const COLUMN_TYPES: ReadonlyMap<string, ColumnType> = new Map([["integer", "number"], ["number", "number"], ["string", "text"], ["boolean", "boolean"]]);

function columnTypes(props: readonly QueryableProp[]): Map<string, ColumnType> {
  const out = new Map<string, ColumnType>();
  for (const p of props) {
    const type = COLUMN_TYPES.get(p.type ?? "");
    if (type !== undefined) out.set(p.veld, type);
  }
  return out;
}

type QueryableDoc = { properties?: Record<string, { type?: string; format?: string; title?: string }> } | undefined;
type QueryableProp = { veld: string; type: string | null; titel: string | null };

/** Queryable properties (null when the server has no /queryables). */
function queryableProps(base: string, id: string): Effect.Effect<QueryableProp[] | null, ToolFailure, Upstream | Cache> {
  const url = `${base}/collections/${encodeURIComponent(id)}/queryables?f=json`;
  const fetch = getJson<QueryableDoc>(url).pipe(
    Effect.catchIf(absent, () => Effect.succeed<QueryableDoc>(undefined)),
    Effect.map((j) => (j?.properties ? Object.entries(j.properties).map(([k, v]) => ({ veld: k, type: v.type ?? v.format ?? null, titel: v.title ?? null })) : null)),
  );
  return cachedFor("ogc-queryables", url, DAY, fetch);
}

interface FeaturePage {
  features: Row[];
  numberMatched?: number;
  links?: { rel?: string; href?: string }[];
}

/** One page of a collection; an empty one has an empty list. */
function featurePage(url: string): Effect.Effect<FeaturePage, ToolFailure, Upstream> {
  return Effect.flatMap(getJson<Partial<FeaturePage>>(url, { timeoutMs: TIMEOUT_MS }), (j) => holding(j, { rows: "features" }, url, SOURCE));
}

function withLimit(href: string, limit: number): string {
  try {
    const u = new URL(href);
    u.searchParams.set("limit", String(limit));
    return u.toString();
  } catch {
    return href; // relative or odd link: fetched as given (and refused there if invalid)
  }
}

/** Where the filters run and how far to page. */
interface Plan {
  server: Cond[];
  local: Cond[];
  /** Server filters sent as plain query parameters (no Part 3): many servers ignore an unknown one, so re-checked. */
  verify: Cond[];
  check: ((r: Row) => boolean) | undefined;
  /** Every feature is needed: a local filter, group, order or count. */
  scan: boolean;
  /** offset + limit */
  want: number;
  /** Most features to fetch. */
  cap: number;
  /** numberMatched answers a count when every filter ran on the server. */
  countOnly: boolean;
  /** No geometry asked: it is dropped page by page. */
  strip: boolean;
}

/** What paging fetched. */
interface Paged {
  feats: Row[];
  matched: number | undefined;
  /** Re-checked features that passed. */
  passed: number;
  /** A re-checked feature failed: the server ignored a query-parameter filter. */
  dropped: boolean;
  complete: boolean;
  /** Enough re-checked features passed before the end. */
  enough: boolean;
  /** A `next` link repeated one fetched before (a looping cursor): paging stopped, but not at the end. */
  looped: boolean;
}

/** No server offset: every feature before `offset` is fetched, so offset + limit stays within one scan. */
function depth(s: Spec): number {
  const want = (s.offset ?? 0) + s.limit;
  if (want > MAX_SCAN)
    throw inputError(
      `offset + limit (${want}) is over ${MAX_SCAN}: OGC API Features has no server offset, so every feature before it would be fetched`,
      "Narrow with filter (server-side on queryable fields) or bbox instead of paging that deep.",
    );
  return want;
}

/**
 * Server-side: only queryable properties (PDOK answers 400 to anything else). CQL2 (incl. ~ via LIKE); without Part 3
 * only equality as query params, and never for a property named like one of the request's own parameters (limit, f,
 * bbox, …). A server that declares nothing gets every equality (re-checked here; a 400 sends the filter back here).
 */
export function serverSide(c: Cond, caps: Caps, queryable: ReadonlySet<string>): boolean {
  if (!caps.undeclared && !queryable.has(c.veld)) return false;
  if (!caps.filter) return c.op === "=" && !RESERVED.has(c.veld.toLowerCase());
  return c.op !== "~" || (caps.casei && !LIKE_WILDCARD.test(c.waarde) && !BACKSLASH.test(c.waarde));
}

function plan(s: Spec, caps: Caps, want: number): Plan {
  const queryable = new Set(caps.queryables);
  const server: Cond[] = [];
  const local: Cond[] = [];
  for (const c of s.filters) (serverSide(c, caps, queryable) ? server : local).push(c);
  // A plain query parameter for an unknown property is ignored by many servers: re-check those rows locally.
  const verify = caps.filter ? [] : server;
  const check = verify.length ? condFilter(verify, true) : undefined;
  const scan = needsScan(s, local) || Boolean(s.count);
  return {
    server,
    local,
    verify,
    check,
    scan,
    want,
    // re-checked rows may fail, so keep paging (up to the scan cap) until enough of them pass
    cap: scan || check ? MAX_SCAN : want,
    countOnly: Boolean(s.count) && !local.length && !s.group && !aggregateOnly(s),
    strip: !s.geo,
  };
}

function itemsUrl(col: { base: string; id: string }, s: Spec, caps: Caps, p: Plan): string {
  const q = new URLSearchParams({ f: "json", limit: String(Math.min(PAGE, p.scan ? PAGE : p.want)) });
  if (caps.filter && p.server.length) {
    q.set("filter", cql2(p.server, caps.casei, caps.types));
    q.set("filter-lang", "cql2-text");
  } else for (const c of p.server) q.set(c.veld, c.waarde);
  if (s.bbox) q.set("bbox", s.bbox.join(","));
  if (s.geo) q.set("crs", "http://www.opengis.net/def/crs/OGC/1.3/CRS84");
  return `${col.base}/collections/${encodeURIComponent(col.id)}/items?${q}`;
}

/** Add one page; returns its feature count. */
function addPage(st: Paged, j: FeaturePage, { check, strip }: Plan): number {
  st.matched ??= j.numberMatched;
  const page = j.features;
  for (const f of page) {
    st.feats.push(strip ? { id: f.id, properties: f.properties } : f);
    if (!check) continue;
    if (check(featureRow(f))) st.passed++;
    else st.dropped = true;
  }
  return page.length;
}

/** Stop after a page of `n` features? */
function pageDone(st: Paged, n: number, p: Plan): boolean {
  if (n === 0) {
    st.complete = true;
    return true;
  }
  if (p.countOnly && st.matched !== undefined && !st.dropped) return true;
  if (!p.scan && p.check && st.passed >= p.want) {
    st.enough = true;
    return true;
  }
  return false;
}

function nextHref(links: FeaturePage["links"]): string | undefined {
  for (const l of links ?? []) if (l.rel === "next") return l.href;
  return undefined;
}

/**
 * The next page's URL; undefined when paging stops: at the end (no next link), or at a link fetched before. The
 * latter is a looping cursor, not the end: it sets `looped`, so the count is reported as a minimum.
 */
function nextPage(j: FeaturePage, st: Paged, p: Plan, seen: ReadonlySet<string>): string | undefined {
  let href = nextHref(j.links);
  // the server ignores a query-parameter filter: page on in full pages instead of `limit`-sized ones
  if (href && st.dropped && !p.scan) href = withLimit(href, PAGE);
  if (href && seen.has(href)) {
    st.looped = true;
    return undefined;
  }
  return href;
}

const fetchPages = Effect.fn("overheid.fetchPages")(function* (first: string, p: Plan): Effect.fn.Return<Paged, ToolFailure, Upstream> {
  const st: Paged = { feats: [], matched: undefined, passed: 0, dropped: false, complete: false, enough: false, looped: false };
  const seen = new Set<string>();
  // sequential on purpose: the next page's URL comes from this page's links
  for (let next: string | undefined = first; next && st.feats.length < p.cap; ) {
    seen.add(next);
    // `next` comes from the server's response: fetched public-only like every other URL here
    const j: FeaturePage = yield* featurePage(next);
    // the re-check throws on an unknown field (an input error)
    const n = yield* fromPure(() => addPage(st, j, p));
    if (pageDone(st, n, p)) break;
    next = nextPage(j, st, p, seen);
    if (!next) st.complete = !st.looped;
  }
  return st;
});

function fetched(first: string, id: string, st: Paged, p: Plan, velden: readonly string[]): Fetched {
  const capped = (p.scan || Boolean(p.check)) && !st.complete && !st.enough && st.feats.length >= MAX_SCAN;
  // numberMatched counts what the server filtered: valid only when nothing had to be filtered here
  const matched = !p.local.length && !st.dropped ? st.matched : undefined;
  return { request: first, feats: st.feats, laag: id, velden, matched, complete: st.complete, capped, looped: st.looped };
}

/**
 * Every re-checked feature failed: the server ignored the query-parameter filter (no Part 3), so the answer is 0
 * rows after a scan of up to MAX_SCAN features. Say so, and what narrows that scan on such a server (only bbox: the
 * filter itself can't run there, and limit doesn't shorten a scan that finds nothing).
 */
function ignoredNote(st: Paged, p: Plan): string | undefined {
  if (!p.check || st.passed > 0 || !st.feats.length) return undefined;
  const conds = p.verify.map((c) => `${c.veld}${c.op}${c.waarde}`).join(", ");
  return (
    `de server negeerde filter ${conds} (geen OGC API Features Part 3: als query-parameter gestuurd en hier ` +
    `nagecontroleerd): geen van de ${st.feats.length} doorzochte features voldoet. Dit filter loopt op deze server ` +
    "niet server-side: beperk de te doorzoeken features met bbox"
  );
}

/** What is kept of a scan, as JSON text: the features without geometry. */
interface Snapshot {
  feats: Row[];
  complete: boolean;
  looped: boolean;
}

function fits(json: unknown): boolean {
  return typeof json === "string" && json.length <= MAX_KEPT_CHARS;
}

/** Every filter runs here, on every feature of the collection (up to the scan cap). */
function wholePlan(s: Spec, p: Plan): Plan {
  return { server: [], local: s.filters, verify: [], check: undefined, scan: true, want: p.want, cap: MAX_SCAN, countOnly: false, strip: true };
}

/** The query answered from the collection's attribute rows, kept under the collection URL (with the bbox, if any). */
const fromRows = Effect.fn("overheid.ogcFromRows")(function* (col: { base: string; id: string }, s: Spec, caps: Caps, asked: Plan): Effect.fn.Return<Result, ToolFailure, Upstream | Cache> {
  const p = wholePlan(s, asked);
  const url = itemsUrl(col, s, caps, p);
  // stringified once, here: the cache stores a string as it is
  const fetch = Effect.map(fetchPages(url, p), (st) => JSON.stringify({ feats: st.feats, complete: st.complete, looped: st.looped } satisfies Snapshot));
  // too large to keep: not stored, but calls in flight together still share the one download
  const snap = JSON.parse(yield* cachedFor("ogc-rows", url, ROWS_TTL, fetch, undefined, fits)) as Snapshot;
  const feats = snap.feats;
  const capped = !snap.complete && feats.length >= MAX_SCAN;
  const f: Fetched = { request: url, feats, laag: col.id, velden: caps.queryables, complete: snap.complete, capped, looped: snap.looped };
  return yield* fromPure(() => finish(f, s, p.local));
});

type Collected = { base: string; id: string };

/** Run the query as planned for what the server can filter. */
const answer = Effect.fn("overheid.ogcAnswer")(function* (col: Collected, s: Spec, caps: Caps, want: number): Effect.fn.Return<Result, ToolFailure, Upstream | Cache> {
  const p = plan(s, caps, want);
  // every feature is needed and the server can narrow none of it: the collection's rows answer, kept for the next query.
  // Not a plain count: it stops after the page that carries numberMatched, so it must not share the rows' cache key.
  if (p.scan && !p.server.length && !s.geo && !p.countOnly) return yield* fromRows(col, s, caps, p);
  const first = itemsUrl(col, s, caps, p);
  const st = yield* fetchPages(first, p);
  const r = yield* fromPure(() => finish(fetched(first, col.id, st, p, caps.queryables), s, p.verify.length ? [...p.local, ...p.verify] : p.local));
  const ignored = ignoredNote(st, p);
  if (ignored) r.let = [...(r.let ?? []), ignored];
  return r;
});

function badRequest(err: unknown): boolean {
  return err instanceof UpstreamError && err.status === 400;
}

export const ogc = Effect.fn("overheid.ogc")(function* (endpoint: string, s: Spec): Effect.fn.Return<Result, ToolFailure, Upstream | Cache> {
  const want = yield* fromPure(() => depth(s));
  // the collection list and the conformance declaration are independent: a cold start loads both at once
  const base = OGC_BASE.exec(endpoint)?.[1];
  // the conformance result is kept as an Exit: a failing collection lookup (a bad `layer`) always wins over it
  const noConf = Effect.succeed({ filter: false, casei: false });
  const [col, confExit] = yield* Effect.all([ogcCollection(endpoint, s.laag), Effect.exit(base ? conformanceOf(base) : noConf)], { concurrency: 2 });
  const conf = yield* confExit;
  const caps = yield* ogcCaps(col.base, col.id, conf, s.filters);
  if (!caps.undeclared) return yield* answer(col, s, caps, want);
  // the parameter was a guess: refused (400) means every filter runs here
  return yield* answer(col, s, caps, want).pipe(Effect.catchIf(badRequest, () => answer(col, s, { ...caps, undeclared: false }, want)));
});

export const ogcSchema = Effect.fn("overheid.ogcSchema")(function* (endpoint: string, laag?: string): Effect.fn.Return<Row, ToolFailure, Upstream | Cache> {
  const { base, id } = yield* ogcCollection(endpoint, laag);
  const props = yield* queryableProps(base, id);
  if (props) return { collectie: id, velden: props };
  const j = yield* featurePage(`${base}/collections/${encodeURIComponent(id)}/items?f=json&limit=1`);
  const f = j.features[0] as { properties?: Row } | undefined;
  return { collectie: id, velden: Object.keys(f?.properties ?? {}).map((k) => ({ veld: k, type: null, titel: null })) };
});
