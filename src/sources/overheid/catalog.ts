/**
 * data.overheid.nl catalog client (CKAN 2.8 Action API, DCAT-AP-DONL).
 *
 * Efficiency: every catalog search is ONE package_search call that returns hits (trimmed with `fl`, ~0.3 KB per
 * dataset instead of ~8 KB), the total and facet counts (organisation, format) together. Responses are cached
 * (searches 1 h, datasets and facet overviews 24 h, bronhouder words 7 days).
 */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { inputError, type ToolInputError } from "../../core/errors.ts";
import { holding, lacking } from "../../core/http/count.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import type { ToolFailure } from "../../core/tool.ts";
import { classify, organisationName, type CkanPackage, type Toegang } from "./access.ts";
import { cachedFor, getJson, HOUR, SOURCE, WEEK } from "./http.ts";
import { norm } from "../../lib/text.ts";
import { fmt, label, terms, YEAR } from "./text.ts";

export const CKAN = "https://data.overheid.nl/data/api/3/action";
export const SITE = "https://data.overheid.nl/dataset";
/** Server cap for `rows`. */
export const MAX_ROWS = 1000;
/**
 * A search asks for at least this many rows and slices to what the caller wants: the first rows of a larger page are
 * the rows of a smaller one (same query, same order), so every `top` up to this shares one cache entry.
 */
const PAGE_ROWS = 25;

export type CkanParams = Record<string, string | number | undefined>;

interface CkanEnvelope<T> {
  success: boolean;
  result?: T;
  error?: { message?: string; __type?: string } & Record<string, unknown>;
}

export interface FacetItem {
  name: string;
  count: number;
}

export interface PackageSearch {
  count: number;
  results: CkanPackage[];
  search_facets: Record<string, { items?: FacetItem[] }>;
}

export function ckanUrl(action: string, params: CkanParams): string {
  const q = new URLSearchParams();
  for (const k in params) {
    const v = params[k];
    if (v !== undefined && v !== "") q.set(k, String(v));
  }
  const qs = q.toString();
  return `${CKAN}/${action}${qs ? `?${qs}` : ""}`;
}

function ckanError(action: string, e: CkanEnvelope<unknown>["error"]): ToolInputError {
  let msg = e?.message ?? "";
  if (!msg && e) {
    const fields: string[] = [];
    for (const k in e) if (k !== "__type") fields.push(`${k}: ${JSON.stringify(e[k])}`);
    msg = [e.__type, ...fields].filter(Boolean).join(" ");
  }
  const notFound = e?.__type === "Not Found Error" || /not found/i.test(msg);
  return inputError(
    `CKAN ${action}: ${msg || "request failed"}`,
    notFound && action === "package_show"
      ? "Find the dataset name with overheid_search_datasets or overheid_route (the `naam` field)."
      : "Check the parameters (Solr syntax for q/fq; see https://docs.ckan.org/en/2.8/api/).",
  );
}

/** CKAN action call (GET), uncached. CKAN errors (400/404/409 + JSON envelope) become ToolInputError. */
const ckanFetch = Effect.fn("overheid.ckanFetch")(function* <T>(action: string, url: string): Effect.fn.Return<T, ToolFailure, Upstream> {
  // CKAN answers bad input with 400/404/409 and a JSON envelope: read it instead of failing with a bare status
  const j = yield* getJson<CkanEnvelope<T>>(url, { trusted: true, allowStatus: [400, 403, 404, 409] });
  if (!j || typeof j !== "object" || !j.success) return yield* ckanError(action, j?.error);
  return j.result as T;
});

/** CKAN action call (GET), cached by URL. Returns `result`. */
export function ckan<T>(action: string, params: CkanParams, ttl = HOUR): Effect.Effect<T, ToolFailure, Upstream | Cache> {
  const url = ckanUrl(action, params);
  return cachedFor(`ckan-${action}`, url, ttl, ckanFetch<T>(action, url));
}

/** A search without hits has a count of 0, an empty list and, when facets were asked, a `search_facets` without any. */
const searchPage = Effect.fn("overheid.searchPage")(function* (url: string): Effect.fn.Return<PackageSearch, ToolFailure, Upstream> {
  const r = yield* holding(yield* ckanFetch<Partial<PackageSearch>>("package_search", url), { rows: "results", count: "count" }, url, SOURCE);
  const { search_facets } = r;
  return search_facets ? { ...r, search_facets } : yield* lacking("no facets", url, SOURCE);
});

/** package_search with facets, cached by URL. */
export function packageSearch(params: CkanParams, ttl = HOUR): Effect.Effect<PackageSearch, ToolFailure, Upstream | Cache> {
  const url = ckanUrl("package_search", params);
  return cachedFor("ckan-package_search", url, ttl, searchPage(url));
}

// ---------- filters ----------

export const FORMAT_URI = "http://publications.europa.eu/resource/authority/file-type/";
/** Formats that mean "queryable API", not a file. */
export const API_FORMATS = ["JSON", "ATOM", "WFS_SRVC", "WMS_SRVC", "WCS_SRVC", "MAP_SRVC", "RDF_XML", "RDF_TURTLE", "XML"];
export const FL =
  "name,title,identifier,organization,authority,res_format,res_url,res_name,source_catalog,theme,modified,frequency,high_value,access_rights,dataset_status,license_id";

export interface Filters {
  org?: string;
  thema?: string;
  /** File types, e.g. ["CSV", "WFS"]. */
  formaat?: readonly string[];
  auteur?: string;
  api?: boolean;
  hvd?: boolean;
  basis?: boolean;
  open?: boolean;
  /** YYYY-MM-DD */
  sinds?: string;
}

const SERVICE_FORMAT = /^(WFS|WMS|WCS|MAP)$/;
const NOT_FORMAT_CHAR = /[^A-Z0-9_]/g;
const WORD_SPLIT = /[^a-z0-9]+/;
const ORG_UNSAFE = /[^a-z0-9*_-]/g;
const SPACES = /\s+/g;

function cap(w: string): string {
  return w.charAt(0).toUpperCase() + w.slice(1);
}

/**
 * Bronhouder filter. `authority` is an untokenized, case-sensitive string (an OWMS URI such as
 * …/owms/terms/Kiesraad or …/Utrecht_(gemeente)): plain words never match, so each word becomes a
 * substring wildcard in lower, Capitalised, UPPER (RDW, RVO, TNO) and IJ- (IJsselland) form.
 */
export function authorityFq(words: readonly string[]): string {
  const groups = words.map((w) => {
    const forms = new Set([w, cap(w), w.toUpperCase()]);
    if (w.startsWith("ij")) forms.add(`IJ${w.slice(2)}`);
    return `(${[...forms].map((f) => `*${f}*`).join(" OR ")})`;
  });
  return `authority:(${groups.join(" AND ")})`;
}

function words(s: string): string[] {
  return norm(s).split(WORD_SPLIT).filter(Boolean);
}

/** `res_format:("…/CSV" OR "…/WFS_SRVC")` for file-type codes. */
function formatFq(codes: readonly string[]): string {
  return `res_format:(${codes.map((x) => `"${FORMAT_URI}${x}"`).join(" OR ")})`;
}

const API_FQ = formatFq(API_FORMATS);
const PUBLIC_FQ = `access_rights:"http://publications.europa.eu/resource/authority/access-right/PUBLIC"`;

function orgFq(f: Filters): string | undefined {
  const org = f.org?.toLowerCase().replace(ORG_UNSAFE, "");
  if (!org) return undefined;
  return `organization:${org.includes("*") ? org : `"${org}"`}`;
}

function themaFq(f: Filters): string | undefined {
  const ws = f.thema ? words(f.thema) : [];
  return ws.length ? `theme:(${ws.join(" AND ")})` : undefined;
}

function auteurFq(f: Filters): string | undefined {
  const ws = f.auteur ? words(f.auteur) : [];
  return ws.length ? authorityFq(ws) : undefined;
}

/** File-type code of a format name: "tar xz" → TAR_XZ, wfs → WFS_SRVC (services carry a suffix); "" when nothing is left. */
export function formatCode(raw: string): string {
  const x = raw.trim().toUpperCase().replace(SPACES, "_").replace(NOT_FORMAT_CHAR, "");
  return SERVICE_FORMAT.test(x) ? `${x}_SRVC` : x;
}

function formaatFq(f: Filters): string | undefined {
  const codes: string[] = [];
  for (const raw of f.formaat ?? []) {
    const x = formatCode(raw);
    if (x) codes.push(x);
  }
  return codes.length ? formatFq(codes) : undefined;
}

/** fq clauses in output order; each gives undefined when its filter is not set (or sanitises to nothing). */
const FQ_CLAUSES: readonly ((f: Filters) => string | undefined)[] = [
  orgFq,
  themaFq,
  auteurFq,
  formaatFq,
  (f) => (f.api ? API_FQ : undefined),
  (f) => (f.hvd ? "high_value:true" : undefined),
  (f) => (f.basis ? "basis_register:true" : undefined),
  (f) => (f.open ? PUBLIC_FQ : undefined),
  (f) => (f.sinds ? `metadata_modified:[${f.sinds}T00:00:00Z TO *]` : undefined),
];

/** Solr fq from filters. Theme is a tokenized text field (match on words); authority is not (see authorityFq). */
export function buildFq(f: Filters): string | undefined {
  const parts: string[] = [];
  for (const clause of FQ_CLAUSES) {
    const p = clause(f);
    if (p) parts.push(p);
  }
  return parts.length ? parts.join(" AND ") : undefined;
}

// ---------- hits ----------

/** One catalog hit. Same key set for every hit (null when absent), so result lists stay uniform. */
export interface Hit {
  naam: string;
  titel: string;
  organisatie: string | null;
  bron: string | null;
  thema: string[];
  formaten: string[];
  gewijzigd: string | null;
  frequentie: string | null;
  hvd: boolean;
  toegang: Toegang;
  url: string;
  niet_open: string | null;
}

const AVAILABLE = /\/beschikbaar$/;

/** Distinct formats, from a search hit (`res_format`) or a full record (`resources`). */
function formatsOf(d: CkanPackage): string[] {
  const formats = Array.isArray(d.res_format) ? d.res_format : Array.isArray(d.resources) ? d.resources.map((r) => r.format ?? "") : [];
  const seen = new Set<string>();
  for (const f of formats) seen.add(fmt(f));
  return [...seen];
}

function themesOf(d: CkanPackage): string[] {
  const thema: string[] = [];
  if (Array.isArray(d.theme)) for (const t of d.theme) thema.push(label(t) ?? t);
  return thema;
}

/** Why a dataset is not (fully) open: restricted access rights and/or a status other than "beschikbaar"; else null. */
export function closedReason(d: Pick<CkanPackage, "access_rights" | "dataset_status">): string | null {
  let reason: string | null = null;
  const ar = label(d.access_rights);
  if (ar && ar !== "PUBLIC") reason = ar === "NON PUBLIC" ? "niet publiek" : "beperkt";
  if (d.dataset_status && !AVAILABLE.test(d.dataset_status)) reason = [reason, `status ${label(d.dataset_status)}`].filter(Boolean).join(", ");
  return reason;
}

/** `toegang` is the record's own route unless the caller knows a better one (`accessOf`). */
export function toHit(d: CkanPackage, toegang: Toegang = classify(d)): Hit {
  return {
    naam: d.name,
    titel: d.title ?? d.name,
    organisatie: organisationName(d.organization),
    bron: label(d.authority) ?? null,
    thema: themesOf(d),
    formaten: formatsOf(d),
    gewijzigd: (d.modified ?? d.metadata_modified)?.slice(0, 10) ?? null,
    frequentie: label(d.frequency)?.toLowerCase() ?? null,
    hvd: d.high_value === true || d.high_value === "true",
    toegang,
    url: `${SITE}/${d.name}`,
    niet_open: closedReason(d),
  };
}

// ---------- search ----------

export type Zoekwijze = "alle woorden" | "woorden + bronhouder" | "een van de woorden" | "filter";

export interface SearchResult {
  let?: string;
  totaal: number;
  zoekwijze: Zoekwijze;
  organisaties: [string, number][];
  formaten: [string, number][];
  /** The records of the hits, as the catalog gave them: `toHit` makes the rows. */
  records: CkanPackage[];
}

const GENERIC = new Set(
  (
    "gemeente provincie ministerie dienst voor van het der den de en rijksdienst instituut nationaal nationale " +
    "nederland nederlandse centraal bureau stichting regio regionale waterschap hoogheemraadschap overig organisatie"
  ).split(" "),
);

/** Words naming bronhouders (places, agencies) in the catalog — from the authority facet; 1 call, cached 7 days. */
function wordsOf(r: PackageSearch): string[] {
  const out = new Set<string>();
  for (const i of r.search_facets.authority?.items ?? []) {
    for (const w of norm(label(i.name) ?? "").split(WORD_SPLIT)) if (w.length >= 3 && !GENERIC.has(w)) out.add(w);
  }
  return [...out];
}

export function authorityWords(): Effect.Effect<Set<string>, ToolFailure, Upstream | Cache> {
  const url = ckanUrl("package_search", { rows: 0, "facet.field": JSON.stringify(["authority"]), "facet.limit": -1 });
  // cache the derived word list, not the whole facet response (every bronhouder URI)
  const words = cachedFor("authority-words", url, WEEK, Effect.map(searchPage(url), wordsOf));
  return Effect.map(words, (ws) => new Set(ws));
}

function facet(r: PackageSearch, k: string, lab: (s: string) => string = (s) => s): [string, number][] {
  const items = r.search_facets[k]?.items ?? [];
  const out: [string, number][] = items.map((i) => [lab(i.name), i.count]);
  out.sort((a, b) => b[1] - a[1]);
  return out;
}

type Search = Effect.Effect<PackageSearch | undefined, ToolFailure, Upstream | Cache>;
type SearchFn = Effect.fn.Return<PackageSearch | undefined, ToolFailure, Upstream | Cache>;

/** One attempt of `search`; `placeNote` is set when it searched words at a named bronhouder. */
interface Attempt {
  wijze: Zoekwijze;
  run: Search;
}

/** Search attempt 3: place/organisation words as a bronhouder filter, the rest as words ("laadpalen rotterdam"). */
const placeAttempt = Effect.fn("overheid.placeAttempt")(function* (base: CkanParams, fq: string | undefined, noYears: readonly string[], note: { text?: string }): SearchFn {
  if (noYears.length < 2) return undefined;
  const known = yield* authorityWords();
  const places = noYears.filter((t) => known.has(t));
  const rest = noYears.filter((t) => !known.has(t));
  if (!places.length || !rest.length) return undefined;
  note.text = `geen treffers voor '${rest.join(" ")}' bij bronhouder '${places.join(" ")}' — getoonde datasets komen van andere bronhouders`;
  const fq2 = [fq, authorityFq(places)].filter(Boolean).join(" AND ");
  return yield* packageSearch({ ...base, fq: fq2, q: rest.join(" ") });
});

function attempts(ws: readonly string[], base: CkanParams, fq: string | undefined, note: { text?: string }): Attempt[] {
  const noYears = ws.filter((t) => !YEAR.test(t));
  const none: Search = Effect.succeed(undefined);
  return [
    { wijze: ws.length ? "alle woorden" : "filter", run: packageSearch({ ...base, q: ws.join(" ") || undefined }) },
    {
      wijze: "alle woorden",
      run: noYears.length && noYears.length < ws.length ? packageSearch({ ...base, q: noYears.join(" ") }) : none,
    },
    { wijze: "woorden + bronhouder", run: placeAttempt(base, fq, noYears, note) },
    {
      wijze: "een van de woorden",
      run: noYears.length > 1 ? packageSearch({ ...base, q: `text:(${noYears.join(" OR ")})` }) : none,
    },
  ];
}

/**
 * Hits + total + facets in one call. Attempts, cheapest first; a later one only runs when the previous found < 3
 * datasets: 1. all words  2. without years (titles rarely carry them)  3. place/organisation words as a bronhouder
 * filter (authority), the rest as words — "laadpalen rotterdam"  4. any word (Solr ranks rare words first).
 */
export const search = Effect.fn("overheid.search")(function* (q: string, f: Filters = {}, rows = 10, sort?: string): Effect.fn.Return<SearchResult, ToolFailure, Upstream | Cache> {
  const ws = terms(q);
  const fq = buildFq(f);
  const base: CkanParams = {
    rows: Math.min(Math.max(rows, PAGE_ROWS), MAX_ROWS),
    fl: FL,
    fq,
    sort,
    "facet.field": JSON.stringify(["organization", "res_format"]),
    "facet.limit": 10,
  };
  const note: { text?: string } = {};
  let r: PackageSearch = { count: -1, results: [], search_facets: {} };
  let zoekwijze: Zoekwijze = "filter";
  for (const { wijze, run } of attempts(ws, base, fq, note)) {
    const x = yield* run; // sequential on purpose: each attempt only runs when the previous one missed
    if (x && wijze === "woorden + bronhouder" && x.count > 0) {
      note.text = undefined;
      // a hit at the named bronhouder is precise: don't let the any-word search (always more hits) replace it
      if (x.count >= r.count) [r, zoekwijze] = [x, wijze];
      break;
    }
    if (x && x.count > r.count) [r, zoekwijze] = [x, wijze];
    if (r.count >= 3) break;
  }
  const placeNote = zoekwijze === "een van de woorden" ? note.text : undefined;
  return {
    totaal: Math.max(r.count, 0),
    zoekwijze,
    ...(placeNote ? { let: placeNote } : {}),
    organisaties: facet(r, "organization"),
    formaten: facet(r, "res_format", fmt),
    records: r.results.slice(0, rows),
  };
});
