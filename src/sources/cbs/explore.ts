/**
 * Discovery: catalog search, table info, code lists, methodology text, and raw OData passthrough (CBS hosts only).
 */
import { ToolInputError } from "../../errors.ts";
import { catalog, catalogDerden, searchCatalog, searchDescriptions, type SearchOptions } from "./catalog.ts";
import { getJson } from "../../lib/odata.ts";
import { norm } from "../../lib/text.ts";
import { CBS, V3_CBS, V3_DERDEN, V4 } from "./http.ts";
import { getCodes, getDescription, getMeta } from "./meta.ts";
import { isGeo, isTime } from "./select.ts";
import type { CatEntry } from "./types.ts";
import { CapError, V3_CAP } from "./v3.ts";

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

/** Search the catalog titles; no hit (or `deep`): also v4 descriptions server-side, then partial title matches. */
export async function searchTables(input: SearchInput): Promise<SearchHit[]> {
  const wanted = input.catalog?.trim();
  const cat = wanted ? await derdenCatalog(wanted) : await catalog();
  const sopts = { all: !!input.includeDiscontinued, lang: input.english ? "en" : wanted ? "all" : "nl", top: input.limit ?? 15 };
  const hits = searchCatalog(cat, input.query, sopts);
  if ((!hits.length || input.deep) && !input.english && !wanted) return (await deepSearch(cat, input.query, hits, sopts)).map(hit);
  return hits.map(hit);
}

/** Tables of one third-party catalog on dataderden.cbs.nl ("derden": all of them). */
async function derdenCatalog(wanted: string): Promise<readonly CatEntry[]> {
  const derden = await catalogDerden();
  const n = norm(wanted);
  const cat = n === "derden" ? derden : derden.filter((e) => norm(e.catalog) === n);
  if (!cat.length) {
    const names = [...new Set(derden.map((e) => e.catalog))];
    throw new ToolInputError(`no third-party catalog "${wanted}" on dataderden.cbs.nl`, `Catalogs: ${names.join(", ")} (or "derden" for all).`);
  }
  return cat;
}

/**
 * Titles often omit the topic: add the tables whose descriptions match (server-side, v4) to the title hits; with
 * still nothing, partial title matches. Appends to `hits`.
 */
async function deepSearch(cat: readonly CatEntry[], query: string, hits: CatEntry[], sopts: SearchOptions & { all: boolean; top: number }): Promise<CatEntry[]> {
  const deep = await searchDescriptions(query, sopts.all, sopts.top);
  const byId = new Map<string, CatEntry>();
  for (const e of cat) byId.set(e.id.toLowerCase(), e);
  const seen = new Set(hits);
  for (const d of deep) {
    const e = byId.get(d.id.toLowerCase());
    if (e && !seen.has(e)) {
      seen.add(e);
      hits.push(e);
    }
  }
  return hits.length ? hits : searchCatalog(cat, query, { ...sopts, partial: true });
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

/** Dimensions (code counts, periods, geo levels, groups) and measures of a table. */
export async function tableInfo(table: string, all = false, v3 = false) {
  const meta = await getMeta(table, v3);
  const dims = await Promise.all(
    meta.dims.map(async (d): Promise<InfoDimension> => {
      const cl = await getCodes(meta, d.id);
      const out: InfoDimension = { id: d.id, titel: d.title, soort: d.kind, codes: cl.codes.length };
      if (isTime(d)) {
        const first = cl.codes[0]?.id;
        const last = cl.codes.at(-1)?.id;
        if (first) out.van = first;
        if (last) out.tot = last;
        const st: string[] = [];
        for (const c of cl.codes) if (c.status && !/^definitief$/i.test(c.status)) st.push(`${c.id}:${c.status}`);
        if (st.length) out.nietDefinitief = st.slice(-8);
      } else if (isGeo(d)) {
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
    }),
  );
  const n = meta.measures.length;
  const notes: string[] = [];
  if (meta.note) notes.push(meta.note);
  if (n > 60 && !all) notes.push(`showing 40 of ${n} measures; all=true for every measure, or cbs_codes ${meta.id} Measure <word>`);
  const out: {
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
  } = {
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
  return out;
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
  dimensie: string;
  totaal: number;
  codes: T[];
  let?: string;
}

/** The first `lim` of `list` with the table id, its StatLine link and a note when cut. */
function capped<T>(meta: { id: string; bron: string }, dimensie: string, list: readonly T[], lim: number): CodesResult<T> {
  const out: CodesResult<T> = { tabel: meta.id, bron: meta.bron, dimensie, totaal: list.length, codes: list.slice(0, lim) };
  if (list.length > lim) out.let = `${list.length - lim} more; narrow with search or raise limit`;
  return out;
}

/** Code list of one dimension (or the measures), filtered by a search fragment and/or a hierarchy group. */
export async function codes(input: CodesInput): Promise<CodesResult<MeasureInfo> | CodesResult<CodeInfo>> {
  const meta = await getMeta(input.table, !!input.v3);
  const n = norm(input.search ?? "");
  const lim = input.limit ?? 200;
  if (MEASURE_DIM.test(input.dimension.trim())) {
    const out: MeasureInfo[] = [];
    for (const m of meta.measures) if (!n || norm(`${m.id} ${m.group ?? ""} ${m.title}`).includes(n)) out.push(measureInfo(m));
    return capped(meta, "Measure", out, lim);
  }
  const want = input.dimension.trim().toLowerCase();
  const d = meta.dims.find((x) => x.id.toLowerCase() === want);
  if (!d) throw new ToolInputError(`${meta.id} has no dimension ${input.dimension}`, `Dimensions: ${meta.dims.map((x) => x.id).join(", ")}, or Measure.`);
  const cl = await getCodes(meta, d.id);
  const gt = new Map(cl.groups.map((g) => [g.id, g.title]));
  let list = cl.codes;
  if (input.group?.trim()) {
    const gq = norm(input.group);
    const ids = new Set(cl.groups.filter((g) => g.id.toLowerCase() === gq || norm(g.title).includes(gq)).map((g) => g.id));
    if (!ids.size) throw new ToolInputError(`no group "${input.group}" in ${d.id}`, cl.groups.length ? `Groups: ${cl.groups.slice(0, 30).map((g) => `${g.id}=${g.title}`).join(", ")}.` : `${d.id} has no groups.`);
    list = list.filter((c) => c.group && ids.has(c.group));
  }
  if (n) list = list.filter((c) => norm(`${c.id} ${c.title}`).includes(n));
  const out = capped(meta, d.id, list, lim);
  return {
    ...out,
    codes: out.codes.map((c): CodeInfo => {
      const title = c.group ? gt.get(c.group) : undefined;
      return { id: c.id, titel: c.title, groep: c.group ? (title ? `${c.group}=${title}` : c.group) : null, status: c.status ?? null };
    }),
  };
}

const LINK = /<a [^>]*href=['"]([^'"]*)['"][^>]*>([^<]*)<\/a>/g;
const TAG = /<[^>]+>/g;
const ENTITIES: Readonly<Record<string, string>> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&apos;": "'", "&nbsp;": " " };
const ENTITY = /&(amp|lt|gt|quot|#39|apos|nbsp);/g;
/** Section headings are upper case ("1. TOELICHTING"); the table of contents above them uses mixed case. */
const SECTION_SPLIT = /\n(?=\d+\. [A-Z][A-Z ,/&-]+\n)/;
const SECTION_HEAD = /^(\d+)\. ([A-Z][A-Z ,/&-]+)\n/;

/** Methodology text (toelichting) of a table as plain text, whole or one numbered section. */
export async function methodology(table: string, section?: string, v3 = false) {
  const meta = await getMeta(table, v3);
  const text = (await getDescription(meta))
    .replace(LINK, "$2 ($1)")
    .replace(TAG, "")
    .replace(ENTITY, (e) => ENTITIES[e] ?? e)
    .replace(/\r/g, "");
  const parts = text.split(SECTION_SPLIT);
  const secties: string[] = [];
  for (const p of parts) {
    const m = p.match(SECTION_HEAD);
    if (m) secties.push(`${m[1]}. ${(m[2] as string).trim()}`);
  }
  const out: { tabel: string; titel: string; bron: string; sectie?: string; secties: string[]; tekst: string; let?: string } = {
    tabel: meta.id,
    titel: meta.title,
    bron: meta.bron,
    secties,
    tekst: text.trim(),
  };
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
const HAS_TOP = /(^|&)\$top=/i;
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
      throw new ToolInputError("params is not valid JSON", 'Pass an object like {"$filter": "…", "$top": 10} or a query string "$filter=…&$top=10".');
    }
  }
  return s.split(PARAM_SPLIT).map((kv) => {
    const i = kv.indexOf("=");
    if (i < 1) throw new ToolInputError(`params: "${kv}" is not key=value`);
    return [kv.slice(0, i).trim(), kv.slice(i + 1)];
  });
}

/** Raw OData GET on a CBS host (v4 path relative to datasets.cbs.nl/odata/v1, or a full CBS URL). */
export async function rawQuery(path: string, params: Record<string, string | number> | string | undefined, limit = 500): Promise<RawPage | RawEntity> {
  const req = rawRequest(rawUrl(path), rawParams(params), limit);
  const j = await rawGet(req.url);
  const shown = decodedUrl(req.url);
  if (isPage(j)) return rawPage(j, { url: shown, limit: req.limit, added: req.added });
  return { url: shown, waarde: j };
}

/** A v4 path or a full URL; only https on the three CBS OData hosts. */
export function rawUrl(path: string): URL {
  const p = path.trim();
  const full = ABSOLUTE.test(p) ? p : `${V4}/${p.replace(LEADING_SLASH, "")}`;
  let url: URL;
  try {
    url = new URL(full);
  } catch {
    throw new ToolInputError(`not a valid path or URL: ${path}`);
  }
  if (url.protocol !== "https:" || !RAW_HOSTS.has(url.hostname))
    throw new ToolInputError(`only CBS OData hosts are allowed (${[...RAW_HOSTS].join(", ")})`, 'Use a v4 path like "CBS/03759ned/Observations" or a https://opendata.cbs.nl/ODataApi/… URL.');
  assertDecodable(url.pathname, path);
  return url;
}

/** The URL parser keeps a malformed %-escape ("%ZZ") as is; decoding the path later would throw a URIError. */
function assertDecodable(pathname: string, path: string): void {
  try {
    decodeURIComponent(pathname);
  } catch {
    throw new ToolInputError(`malformed %-escape in path: ${path}`, "Write a literal % as %25, or give the path unencoded.");
  }
}

/**
 * The URL's own query, then `pairs`; v3 hosts get `$format=json` and collections a `$top` of limit + 1 unless
 * given. `added`: the `$top` is ours (so a next link only reflects it). `limit`: the rows to show; with our `$top` on
 * a v3 host at most one below the row cap.
 */
export function rawRequest(url: URL, pairs: readonly [string, string][], limit: number): { url: string; added: boolean; limit: number } {
  const query: string[] = [];
  if (url.search) query.push(url.search.slice(1));
  for (const [k, v] of pairs) query.push(`${k}=${encodeURIComponent(v)}`);
  // v3 hosts answer Atom XML unless asked for JSON
  const v3 = url.origin === V3_CBS || url.origin === V3_DERDEN;
  if (v3 && !HAS_FORMAT.test(query.join("&"))) query.push("$format=json");
  // a collection without $top would send a whole page (100 000 v4 observations): one row beyond the limit tells
  // whether there is more. The service root (CBS/<id>) ignores $top. v3 ODataApi refuses more than V3_CAP rows, so
  // our $top stops at the cap and at most V3_CAP − 1 rows are shown: a full page then still means "there are more"
  const added = needsTop(url, query.join("&"));
  const lim = v3 && added ? Math.min(limit, V3_CAP - 1) : limit;
  if (added) query.push(`$top=${lim + 1}`);
  return { url: `${url.origin}${url.pathname}${query.length ? `?${query.join("&")}` : ""}`, added, limit: lim };
}

/** A collection request without its own $top (single entities and documents take none). */
function needsTop(url: URL, query: string): boolean {
  const last = url.pathname.split("/").pop() ?? "";
  return !HAS_TOP.test(query) && !NOT_COLLECTION.test(decodeURIComponent(last));
}

/** GET; the v3 row cap becomes a ToolInputError with what to do instead. */
async function rawGet(url: string): Promise<unknown> {
  // the host is one of three fixed CBS hosts (checked in rawUrl): no publicOnly guard needed
  try {
    return await getJson<unknown>(url, CBS);
  } catch (e) {
    if (e instanceof CapError)
      throw new ToolInputError(`more than ${V3_CAP} rows: the v3 ODataApi refuses this request`, "Add $top or a narrower $filter, or use the same URL with /ODataFeed/ instead of /ODataApi/ (pages of 10 000).");
    throw e;
  }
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

/** A collection page cut to `limit` rows, with the count, the next link and a note on what was cut. */
export function rawPage(page: ODataCollection, o: { url: string; limit: number; added: boolean }): RawPage {
  const { limit, added } = o;
  const cut = page.value.length > limit;
  const out: RawPage = {
    url: o.url,
    aantal: cut ? limit : page.value.length,
    rijen: cut ? page.value.slice(0, limit) : page.value,
  };
  if (cut) out.afgekapt = true;
  if (page["@odata.count"] !== undefined) out.totaal = page["@odata.count"];
  const next = page["@odata.nextLink"] ?? page["odata.nextLink"];
  if (next && !added) out.volgende = next;
  if (cut)
    out.let = added
      ? `first ${limit} rows; there are more: narrow with $filter/$select, page with $skip, raise limit, or use cbs_query`
      : `showing ${limit} of ${page.value.length} rows; add $top/$filter/$select, or use cbs_query`;
  return out;
}
