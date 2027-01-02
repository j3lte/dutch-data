/**
 * Discovery: catalog search, table info, code lists, methodology text, and raw OData passthrough (CBS hosts only).
 */
import { Effect } from "effect";
import { fromPure, inputError, isTooLarge } from "../../core/errors.ts";
import { getJson } from "../../core/http/odata.ts";
import type { Memo } from "../../core/memo.ts";
import { assertCells, inTurn, MAX_CELLS } from "../../core/value-limit.ts";
import { nameKey, norm } from "../../lib/text.ts";
import { replaceClosed } from "../../lib/xml.ts";
import { catalog, catalogById, catalogDerden, searchCatalog, searchDescriptions, type SearchOptions } from "./catalog.ts";
import { CBS, V3_CBS, V3_DERDEN, V4 } from "./http.ts";
import { getCodes, getDescription, getMeta, gewijzigdOf, type MetaError, type MetaServices } from "./meta.ts";
import { isGeo, isTime } from "./select.ts";
import type { CatEntry, CodeList, Dim, Meta } from "./types.ts";
import { type CapError, capRefusal, V3_CAP } from "./v3.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { Cache } from "../../core/cache/cache.ts";

export interface SearchInput {
  query: string;
  includeDiscontinued?: boolean | undefined;
  english?: boolean | undefined;
  deep?: boolean | undefined;
  catalog?: string | undefined;
  limit?: number | undefined;
}

export interface SearchHit {
  id: string;
  titel: string;
  periode: string | null;
  frequentie: string | null;
  gewijzigd: string;
  status: string;
  rijen: number | null;
  catalogus: string;
  api: "v4" | "v3";
}

function hit(e: CatEntry): SearchHit {
  return {
    id: e.id,
    titel: e.title,
    periode: e.period ?? null,
    frequentie: e.freq ?? null,
    gewijzigd: e.modified,
    status: e.status,
    rijen: e.rows ?? null,
    catalogus: e.catalog,
    api: e.v4 ? "v4" : "v3",
  };
}

type Explore<A> = Effect.Effect<A, MetaError, MetaServices>;
type ExploreFn<A> = Effect.fn.Return<A, MetaError, MetaServices>;

/** When more titles match than are returned: how many, so the list is not taken for all of them. */
export type SearchResult = SearchHit[] | { totaal: number; let: string; tabellen: SearchHit[] };

/** Search the catalog titles; no hit (or `deep`): also v4 descriptions server-side, then partial title matches. */
export const searchTables = Effect.fn("cbs.searchTables")(function* (input: SearchInput): ExploreFn<SearchResult> {
  const wanted = input.catalog?.trim();
  const cat = wanted ? yield* derdenCatalog(wanted) : yield* catalog();
  const sopts = { all: !!input.includeDiscontinued, lang: input.english ? "en" : wanted ? "all" : "nl", top: input.limit ?? 15 };
  const matches = searchCatalog(cat, input.query, { ...sopts, top: cat.length });
  const hits = matches.slice(0, sopts.top);
  const deep = (!hits.length || input.deep) && !input.english && !wanted;
  // deepSearch appends to `hits`
  const titled = hits.length;
  const tabellen = (deep ? yield* deepSearch(cat, input.query, hits, sopts) : hits).map(hit);
  const note = searchNote(matches.length, titled, tabellen.length - titled, sopts.top);
  return note ? { totaal: Math.max(matches.length, tabellen.length), let: note, tabellen } : tabellen;
});

/** What a list of title matches leaves out, and which tables only matched on their description. */
function searchNote(matches: number, titled: number, described: number, top: number): string | undefined {
  const cut = matches > top ? `${top} of ${matches} title matches shown: add a word or raise limit.` : "";
  if (!titled || !described) return cut || undefined;
  const added = `then ${described} whose description matches.`;
  return cut ? `${cut} ${added[0]?.toUpperCase()}${added.slice(1)}` : `${titled} title match${titled > 1 ? "es" : ""}, ${added}`;
}

/** Tables of one third-party catalog on dataderden.cbs.nl ("derden": all of them). */
const derdenCatalog = Effect.fn("cbs.derdenCatalog")(function* (wanted: string): ExploreFn<readonly CatEntry[]> {
  const derden = yield* catalogDerden();
  const n = norm(wanted);
  const cat = n === "derden" ? derden : derden.filter((e) => norm(e.catalog) === n);
  if (!cat.length) {
    const names = [...new Set(derden.map((e) => e.catalog))];
    return yield* inputError(`no third-party catalog "${wanted}" on dataderden.cbs.nl`, `Catalogs: ${names.join(", ")} (or "derden" for all).`);
  }
  return cat;
});

/**
 * Titles often omit the topic: add the tables whose descriptions match (server-side, v4) to the title hits; with
 * still nothing, partial title matches. Appends to `hits`.
 */
function deepSearch(cat: readonly CatEntry[], query: string, hits: CatEntry[], sopts: SearchOptions & { all: boolean; top: number }): Explore<CatEntry[]> {
  return Effect.map(Effect.zip(searchDescriptions(query, sopts.all, sopts.top), catalogById()), ([deep, byId]) => {
    const seen = new Set(hits);
    for (const d of deep) {
      const e = byId.get(d.id.toLowerCase());
      if (e && !seen.has(e)) {
        seen.add(e);
        hits.push(e);
      }
    }
    return hits.length ? hits : searchCatalog(cat, query, { ...sopts, partial: true });
  });
}

export interface InfoDimension {
  id: string;
  titel: string;
  soort: string;
  codes: number;
  van?: string;
  tot?: string;
  nietDefinitief?: string[];
  niveaus?: Record<string, number>;
  voorbeelden?: string[];
  groepen?: string[];
}

export interface MeasureInfo {
  id: string;
  key: string;
  titel: string;
  eenheid: string | null;
  groep: string | null;
}

export interface TableInfo {
  id: string;
  titel: string;
  samenvatting?: string;
  periode?: string;
  frequentie?: string;
  gewijzigd: string;
  status: string;
  api: "v4" | "v3";
  bron: string;
  dimensies: InfoDimension[];
  onderwerpen: number;
  measures: MeasureInfo[];
  let?: string;
}

/** Dimensions (code counts, periods, geo levels, groups) and measures of a table. */
export const tableInfo = Effect.fn("cbs.tableInfo")(function* (table: string, all = false, v3 = false): ExploreFn<TableInfo> {
  const meta = yield* getMeta(table, v3);
  const dims = yield* Effect.forEach(meta.dims, (d) => Effect.map(getCodes(meta, d.id), (cl) => infoDimension(d, cl, all)), { concurrency: 4 });
  return infoOf(meta, dims, all);
});

/** One dimension of cbs_table_info: code count, then periods, geo levels or examples, and top groups. */
function infoDimension(d: Dim, cl: CodeList, all: boolean): InfoDimension {
  const out: InfoDimension = { id: d.id, titel: d.title, soort: d.kind, codes: cl.codes.length };
  if (isTime(d)) periodInfo(out, cl);
  else if (isGeo(d)) {
    const lv: Record<string, number> = {};
    for (const c of cl.codes) {
      const p = c.id.slice(0, 2);
      lv[p] = (lv[p] ?? 0) + 1;
    }
    out.niveaus = lv;
  } else out.voorbeelden = cl.codes.slice(0, all ? 999 : 8).map((c) => `${c.id}=${c.title}`);
  if (cl.groups.length)
    out.groepen = cl.groups
      .filter((g) => !g.parent || all)
      .slice(0, 15)
      .map((g) => `${g.id}=${g.title}`);
  return out;
}

/** First and last period, and the last few that are not final. */
function periodInfo(out: InfoDimension, cl: CodeList): void {
  const first = cl.codes[0]?.id;
  const last = cl.codes.at(-1)?.id;
  if (first) out.van = first;
  if (last) out.tot = last;
  const st: string[] = [];
  for (const c of cl.codes) if (c.status && !/^definitief$/i.test(c.status)) st.push(`${c.id}:${c.status}`);
  if (st.length) out.nietDefinitief = st.slice(-8);
}

function infoOf(meta: Meta, dims: InfoDimension[], all: boolean): TableInfo {
  const n = meta.measures.length;
  const notes: string[] = [];
  if (meta.note) notes.push(meta.note);
  if (n > 60 && !all) notes.push(`showing 40 of ${n} measures; all=true for every measure, or cbs_codes ${meta.id} Measure <word>`);
  return {
    id: meta.id,
    titel: meta.title,
    ...(meta.summary ? { samenvatting: meta.summary } : {}),
    ...(meta.period ? { periode: meta.period } : {}),
    ...(meta.freq ? { frequentie: meta.freq } : {}),
    gewijzigd: meta.modified,
    status: meta.status,
    api: meta.backend,
    bron: meta.bron,
    dimensies: dims,
    onderwerpen: n,
    measures: meta.measures.slice(0, all || n <= 60 ? n : 40).map(measureInfo),
    ...(notes.length ? { let: notes.join("; ") } : {}),
  };
}

function measureInfo(m: { id: string; key: string; title: string; unit?: string; group?: string }): MeasureInfo {
  return { id: m.id, key: m.key, titel: m.title, eenheid: m.unit ?? null, groep: m.group ?? null };
}

const MEASURE_DIM = /^(measure|measures|onderwerp|onderwerpen|topics)$/i;

export interface CodesInput {
  table: string;
  dimension: string;
  search?: string | undefined;
  group?: string | undefined;
  limit?: number | undefined;
  v3?: boolean | undefined;
}

export interface CodeInfo {
  id: string;
  titel: string;
  groep: string | null;
  status: string | null;
}

export interface CodesResult<T> {
  tabel: string;
  bron: string;
  gewijzigd?: string;
  dimensie: string;
  totaal: number;
  codes: T[];
  let?: string;
}

/** The first `lim` of `list` with the table id, its StatLine link and a note when cut. */
function capped<T>(meta: { id: string; bron: string; modified: string }, dimensie: string, list: readonly T[], lim: number): CodesResult<T> {
  const out: CodesResult<T> = { tabel: meta.id, bron: meta.bron, ...gewijzigdOf(meta.modified), dimensie, totaal: list.length, codes: list.slice(0, lim) };
  if (list.length > lim) out.let = `${list.length - lim} more; narrow with search or raise limit`;
  return out;
}

/** Code list of one dimension (or the measures), filtered by a search fragment and/or a hierarchy group. */
export const codes = Effect.fn("cbs.codes")(function* (input: CodesInput): ExploreFn<CodesResult<MeasureInfo> | CodesResult<CodeInfo>> {
  const meta = yield* getMeta(input.table, !!input.v3);
  const search = input.search ?? "";
  const lim = input.limit ?? 200;
  if (MEASURE_DIM.test(input.dimension.trim())) return measureCodes(meta, norm(search), lim);
  const want = input.dimension.trim().toLowerCase();
  const d = meta.dims.find((x) => x.id.toLowerCase() === want);
  if (!d) return yield* inputError(`${meta.id} has no dimension ${input.dimension}`, `Dimensions: ${meta.dims.map((x) => x.id).join(", ")}, or Measure.`);
  const cl = yield* getCodes(meta, d.id);
  return yield* fromPure(() => dimCodes(meta, d, cl, { group: input.group, search, lim }));
});

function measureCodes(meta: Meta, n: string, lim: number): CodesResult<MeasureInfo> {
  const out: MeasureInfo[] = [];
  for (const m of meta.measures) if (!n || norm(`${m.id} ${m.group ?? ""} ${m.title}`).includes(n)) out.push(measureInfo(m));
  return capped(meta, "Measure", out, lim);
}

/** Whether a title holds `search`, also when only the dots between its brackets differ: "Bergen (NH)" in "Bergen (NH.)". */
function holds(search: string): (title: string) => boolean {
  const n = norm(search);
  const key = search.includes("(") ? nameKey(search) : undefined;
  return (title) => norm(title).includes(n) || (key !== undefined && nameKey(title).includes(key));
}

/** Codes of a dimension, in a group and matching the search fragment, capped to `lim`. */
function dimCodes(meta: Meta, d: Dim, cl: CodeList, o: { group: string | undefined; search: string; lim: number }): CodesResult<CodeInfo> {
  const gt = new Map(cl.groups.map((g) => [g.id, g.title]));
  let list = cl.codes;
  if (o.group?.trim()) {
    const gq = norm(o.group);
    const inTitle = holds(o.group);
    const ids = new Set(cl.groups.filter((g) => g.id.toLowerCase() === gq || inTitle(g.title)).map((g) => g.id));
    if (!ids.size) throw inputError(`no group "${o.group}" in ${d.id}`, cl.groups.length ? `Groups: ${cl.groups.slice(0, 30).map((g) => `${g.id}=${g.title}`).join(", ")}.` : `${d.id} has no groups.`);
    list = list.filter((c) => c.group && ids.has(c.group));
  }
  if (o.search.trim()) {
    const found = holds(o.search);
    list = list.filter((c) => found(`${c.id} ${c.title}`));
  }
  const out = capped(meta, d.id, list, o.lim);
  return {
    ...out,
    codes: out.codes.map((c): CodeInfo => {
      const title = c.group ? gt.get(c.group) : undefined;
      return { id: c.id, titel: c.title, groep: c.group ? (title ? `${c.group}=${title}` : c.group) : null, status: c.status ?? null };
    }),
  };
}

const LINK = /<a ([^<]*)<\/a>/g;
/** The last `href` of the open tag, which may hold a `>` itself, and the text of the link. */
const HREF_AND_TEXT = /^[^>]*href=['"]([^'"]*)['"][^>]*>(.*)$/s;
const TAG = /<[^>]+>/g;
const ENTITIES: Readonly<Record<string, string>> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&apos;": "'", "&nbsp;": " " };
const ENTITY = /&(amp|lt|gt|quot|#39|apos|nbsp);/g;
/** Section headings are upper case ("1. TOELICHTING"); the table of contents above them uses mixed case. */
const SECTION_SPLIT = /\n(?=\d+\. [A-Z][A-Z ,/&-]+\n)/;
const SECTION_HEAD = /^(\d+)\. ([A-Z][A-Z ,/&-]+)\n/;

export interface MethodologyResult {
  tabel: string;
  titel: string;
  bron: string;
  gewijzigd?: string;
  sectie?: string;
  secties: string[];
  tekst: string;
  let?: string;
}

/** Methodology text (toelichting) of a table as plain text, whole or one numbered section. */
export const methodology = Effect.fn("cbs.methodology")(function* (table: string, section?: string, v3 = false): ExploreFn<MethodologyResult> {
  const meta = yield* getMeta(table, v3);
  const html = yield* getDescription(meta);
  return methodologyOf(meta, html, section);
});

/** A table's description as plain text; a link becomes `text (url)`. */
export function descriptionText(html: string): string {
  const linked = html.replace(LINK, (link, inner: string) => {
    const m = inner.includes(">") ? HREF_AND_TEXT.exec(inner) : null;
    return m ? `${m[2]} (${m[1]})` : link;
  });
  return replaceClosed(linked, ">", TAG, "")
    .replace(ENTITY, (e) => ENTITIES[e] ?? e)
    .replace(/\r/g, "");
}

function methodologyOf(meta: Meta, html: string, section: string | undefined): MethodologyResult {
  const text = descriptionText(html);
  const parts = text.split(SECTION_SPLIT);
  const secties: string[] = [];
  for (const p of parts) {
    const m = p.match(SECTION_HEAD);
    if (m) secties.push(`${m[1]}. ${(m[2] as string).trim()}`);
  }
  const out: MethodologyResult = { tabel: meta.id, titel: meta.title, bron: meta.bron, ...gewijzigdOf(meta.modified), secties, tekst: text.trim() };
  if (section?.trim()) {
    const want = `${section.trim().replace(/\.$/, "")}. `;
    const p = parts.find((x) => x.startsWith(want));
    if (p) {
      out.sectie = section.trim();
      out.tekst = p.trim();
    } else out.let = `section ${section} not found; returned the whole text`;
  }
  if (!out.tekst) out.let = "this table has no methodology text";
  return out;
}

const RAW_HOSTS = new Set(["datasets.cbs.nl", "opendata.cbs.nl", "dataderden.cbs.nl"]);
const PARAM_SPLIT = /&(?=\$?[\w.-]+=)/;
const HAS_COUNT = /(^|&)\$count=/i;
const HAS_FILTER = /(^|&)\$filter=/i;
const SKIP = /(?:^|&)\$skip=(\d+)/i;
const HAS_FORMAT = /(^|&)\$format=/;
const ABSOLUTE = /^https?:\/\//i;
const LEADING_SLASH = /^\//;
/** Single entities and documents: no $top (v4 answers 400 "not a collection" on Properties). */
const NOT_COLLECTION = /^(Properties|\$.*|.*\(.*)$/;

/** "$filter=…&$top=5" or {"$filter": "…"} → [key, value] pairs. */
export function rawParams(p: Record<string, string | number> | string | undefined): [string, string][] {
  if (p === undefined) return [];
  if (typeof p !== "string") return Object.entries(p).map(([k, v]) => [k, String(v)]);
  const s = p.trim().replace(/^\?/, "");
  if (!s) return [];
  if (s.startsWith("{")) {
    try {
      return rawParams(JSON.parse(s) as Record<string, string | number>);
    } catch {
      throw inputError("params is not valid JSON", 'Pass an object like {"$filter": "…", "$top": 10} or a query string "$filter=…&$top=10".');
    }
  }
  return s.split(PARAM_SPLIT).map((kv) => {
    const i = kv.indexOf("=");
    if (i < 1) throw inputError(`params: "${kv}" is not key=value`);
    return [kv.slice(0, i).trim(), kv.slice(i + 1)];
  });
}

/** A row of a raw answer counts as this many values: its columns are not known before the request. */
const RAW_ROW_VALUES = 20;
/** The largest body of a raw answer, well above what the default limit of rows needs. */
const RAW_MAX_BYTES = 16 * 1024 * 1024;

/** Raw OData GET on a CBS host (v4 path relative to datasets.cbs.nl/odata/v1, or a full CBS URL). */
export const rawQuery = Effect.fn("cbs.rawQuery")(function* (path: string, params: Record<string, string | number> | string | undefined, limit = 500): Effect.fn.Return<RawPage | RawEntity, MetaError, Upstream | Cache | Memo> {
  const req = yield* fromPure(() => rawRequest(rawUrl(path), rawParams(params), limit));
  return yield* inTurn(RAW_ROW_VALUES * (req.limit + 1), rawAnswer(req), CBS.source);
});

/** The request's body as a cut page, or as it is when it is not a collection. */
const rawAnswer = Effect.fn("cbs.rawAnswer")(function* (req: RawRequest): Effect.fn.Return<RawPage | RawEntity, MetaError, Upstream | Cache> {
  const j = yield* rawGet(req.url);
  const shown = decodedUrl(req.url);
  if (isPage(j)) return yield* fromPure(() => rawPage(j, { ...req, url: shown }));
  return { url: shown, waarde: j };
});

/** A v4 path or a full URL; only https on the three CBS OData hosts. */
export function rawUrl(path: string): URL {
  const p = path.trim();
  const full = ABSOLUTE.test(p) ? p : `${V4}/${p.replace(LEADING_SLASH, "")}`;
  let url: URL;
  try {
    url = new URL(full);
  } catch {
    throw inputError(`not a valid path or URL: ${path}`);
  }
  if (url.protocol !== "https:" || !RAW_HOSTS.has(url.hostname))
    throw inputError(`only CBS OData hosts are allowed (${[...RAW_HOSTS].join(", ")})`, 'Use a v4 path like "CBS/03759ned/Observations" or a https://opendata.cbs.nl/ODataApi/… URL.');
  assertDecodable(url.pathname, path);
  return url;
}

/** The URL parser keeps a malformed %-escape ("%ZZ") as is; decoding the path later would throw a URIError. */
function assertDecodable(pathname: string, path: string): void {
  try {
    decodeURIComponent(pathname);
  } catch {
    throw inputError(`malformed %-escape in path: ${path}`, "Write a literal % as %25, or give the path unencoded.");
  }
}

export interface RawRequest {
  url: string;
  /** The `$top` is ours. */
  added: boolean;
  /** The rows to show. */
  limit: number;
  /** The `$count=true` is ours (the caller's own `$count` is not). */
  counted: boolean;
  v3: boolean;
  /** The query has a `$filter` (without one a count would be the table size). */
  filtered: boolean;
  /** The caller's own `$skip`, 0 without one. */
  skip: number;
}

/**
 * The URL's own query, then `pairs`; v3 hosts get `$format=json` and collections a `$top` of limit + 1 unless
 * given. `added`: the `$top` is ours (so a next link only reflects it). `limit`: the rows to show; with our `$top` on
 * a v3 host at most one below the row cap. `counted`: we asked for `$count=true`, `skip`: the caller's own `$skip`.
 */
export function rawRequest(url: URL, pairs: readonly [string, string][], limit: number): RawRequest {
  const query: string[] = [];
  if (url.search) query.push(url.search.slice(1));
  for (const [k, v] of pairs) query.push(`${k}=${encodeURIComponent(v)}`);
  // v3 hosts answer Atom XML unless asked for JSON
  const v3 = url.origin === V3_CBS || url.origin === V3_DERDEN;
  if (v3 && !HAS_FORMAT.test(query.join("&"))) query.push("$format=json");
  // a collection without $top would send a whole page (100 000 v4 observations): one row beyond the limit tells
  // whether there is more. The service root (CBS/<id>) ignores $top. v3 ODataApi refuses more than V3_CAP rows, so
  // our $top stops at the cap and at most V3_CAP − 1 rows are shown: a full page then still means "there are more"
  const most = v3 ? Math.min(limit, V3_CAP - 1) : limit;
  const added = needsTop(url, query, most + 1);
  const lim = added ? most : limit;
  // the count rides along on the same request, never a second one. Only for a filtered v4 Observations query: without
  // a filter it is the table size (`rijen` in cbs_table_info) and costs seconds on big tables (measured 2026-12 on
  // 03759ned, 100.7 M rows: $top=3 0.23 s; + $count 3.1 s; filter on 108 210 matches 0.44 s, on 2.89 M matches 3.7 s).
  // The v3 hosts ignore $inlinecount, so they never get one.
  const counted = wantsCount(url, query.join("&"), v3);
  if (counted) query.push("$count=true");
  if (added) query.push(`$top=${lim + 1}`);
  const skip = Number(SKIP.exec(query.join("&"))?.[1] ?? 0);
  const filtered = HAS_FILTER.test(query.join("&"));
  return { url: `${url.origin}${url.pathname}${query.length ? `?${query.join("&")}` : ""}`, added, limit: lim, counted, v3, filtered, skip };
}

/** A filtered v4 Observations request where the caller set no `$count` of their own. */
function wantsCount(url: URL, query: string, v3: boolean): boolean {
  if (v3 || HAS_COUNT.test(query) || !HAS_FILTER.test(query)) return false;
  return decodeURIComponent(url.pathname.split("/").pop() ?? "") === "Observations";
}

/**
 * Whether a collection request gets our $top: it has none of its own, or one above `most`, which is then taken out of
 * `query` (single entities and documents take none). The key may be written `%24top`, in the URL or in params.
 */
function needsTop(url: URL, query: string[], most: number): boolean {
  const last = url.pathname.split("/").pop() ?? "";
  if (NOT_COLLECTION.test(decodeURIComponent(last))) return false;
  const parts = query.join("&").split("&");
  const tops = parts.map(topOf);
  if (tops.every((n) => n === undefined)) return true;
  if (!tops.some((n) => n !== undefined && n > most)) return false;
  query.length = 0;
  query.push(...parts.filter((_, i) => tops[i] === undefined));
  return true;
}

/** The number of a `$top=` part of a query string; undefined for any other part. */
function topOf(part: string): number | undefined {
  const eq = part.indexOf("=");
  if (eq < 0 || decodedUrl(part.slice(0, eq)).toLowerCase() !== "$top") return undefined;
  return Number(decodedUrl(part.slice(eq + 1).replaceAll("+", " ")));
}

/** How long a raw GET stays stored: the same hosts are cached by the source tools, so a repeat is no news; short because the caller's own URL has no stamp. */
const RAW_TTL_S = 3_600;

/**
 * GET, stored for RAW_TTL_S under the full URL (every param and the row limit are in it). The v3 row cap becomes a
 * ToolInputError with what to do instead, outside the stored fetch: only a success is ever stored.
 */
function rawGet(url: string): Effect.Effect<unknown, MetaError, Upstream | Cache> {
  // the host is one of three fixed CBS hosts (checked in rawUrl): no publicOnly guard needed
  const { badRequest: _badRequest, ...spec } = CBS;
  const fetch = getJson<unknown, CapError>(url, { ...spec, maxBytes: RAW_MAX_BYTES, refuse: capRefusal });
  return Effect.flatMap(Cache, (cache) => cache.cached({ source: CBS.source, key: `raw:${url}`, ttlSeconds: RAW_TTL_S }, fetch)).pipe(
    Effect.catchTag("CapError", () =>
      Effect.fail(inputError(`more than ${V3_CAP} rows: the v3 ODataApi refuses this request`, "Add $top or a narrower $filter, or use the same URL with /ODataFeed/ instead of /ODataApi/ (pages of 10 000).")),
    ),
    Effect.catchIf(isTooLarge, () =>
      Effect.fail(inputError("this answer is over 16 MB", "Use limit 500 (the default, which fits for every table), or add $select with the columns you need.")),
    ),
  );
}

/** The URL as shown to the caller: decoded when that is valid, else as sent. */
function decodedUrl(url: string): string {
  try {
    return decodeURIComponent(url);
  } catch {
    return url; // keep encoded
  }
}

interface ODataCollection {
  value: unknown[];
  "@odata.nextLink"?: string;
  "odata.nextLink"?: string;
  "@odata.count"?: number;
}

export interface RawPage {
  url: string;
  aantal: number;
  rijen: unknown[];
  afgekapt?: boolean;
  totaal?: number;
  volgende?: string;
  let?: string;
}

export interface RawEntity {
  url: string;
  waarde: unknown;
}

function isPage(j: unknown): j is ODataCollection {
  return !!j && typeof j === "object" && Array.isArray((j as { value?: unknown }).value);
}

/** The body is bounded in bytes only: short values can still make too many cells. The first row gives the columns. */
function assertRawCells(rows: readonly unknown[]): void {
  const first = rows[0];
  const columns = first && typeof first === "object" ? Object.keys(first).length : 1;
  assertCells(rows.length, columns, `Use limit ${Math.floor(MAX_CELLS / columns)}, or add $select with the columns you need.`);
}

/** A collection page cut to `limit` rows, with the count, the next link and a note on what was cut. */
export function rawPage(page: ODataCollection, o: { url: string; limit: number } & Pick<RawRequest, "added" | "counted" | "v3" | "filtered" | "skip">): RawPage {
  const { limit, added } = o;
  const cut = page.value.length > limit;
  const rijen = cut ? page.value.slice(0, limit) : page.value;
  assertRawCells(rijen);
  const out: RawPage = { url: o.url, aantal: rijen.length, rijen };
  if (cut) out.afgekapt = true;
  // our own count only matters for a cut result: an uncut one keeps its shape (the caller's own $count always shows)
  const totaal = cut || !o.counted ? page["@odata.count"] : undefined;
  if (totaal !== undefined) out.totaal = totaal;
  const next = page["@odata.nextLink"] ?? page["odata.nextLink"];
  if (next && !added) out.volgende = next;
  if (cut) out.let = rawNote({ limit, added, totaal, v3: o.v3, filtered: o.filtered, next: o.skip + limit, shown: page.value.length });
  return out;
}

/** What to do about a cut result: one fixed sentence per case. `shown`: the rows the page held (caller's own $top). */
function rawNote(o: { limit: number; added: boolean; totaal: number | undefined; v3: boolean; filtered: boolean; next: number; shown: number }): string {
  const { limit, totaal, next } = o;
  if (!o.added) return `showing ${limit} of ${o.shown} rows${totaal === undefined ? "" : ` (${totaal} in all)`}; add $top/$filter/$select, or use cbs_query`;
  // v4 $skip pages are only disjoint under a stable order (CBS itself sorts on Id, as with its nextLink pages)
  if (totaal !== undefined) return `first ${limit} of ${totaal} rows: page with $skip=${next} in params and a fixed $orderby (Id on Observations), or narrow with $filter/$select (or use cbs_query)`;
  if (o.v3) return `first ${limit} rows, the host gives no count: narrow with $filter/$select, or page with $skip=${next} on the /ODataFeed/ URL (or use cbs_query)`;
  if (o.filtered) return `first ${limit} rows, no count: narrow with $filter/$select, or page with $skip=${next} and a fixed $orderby`;
  return `first ${limit} rows, no count without $filter: narrow with $filter/$select, or page with $skip=${next} and a fixed $orderby (table size: rijen in cbs_table_info)`;
}
