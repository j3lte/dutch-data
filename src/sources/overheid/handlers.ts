/**
 * Tool handlers for the overheid source. Output keeps the original skill's (Dutch) JSON shapes; row arrays have
 * one key set per row (null for missing) so TOON can print them as tables, and every list is bounded.
 */
import { Effect, type Scope } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { AppConfig, type Config } from "../../core/config.ts";
import { fromPure, inputError, type ToolInputError, UpstreamError } from "../../core/errors.ts";
import type { RequestSpec, Upstream } from "../../core/http/upstream.ts";
import type { ToolFailure } from "../../core/tool.ts";
import { accessOf, notCsv, wmsLinks, type CkanPackage } from "./access.ts";
import { BRON_BY_ID, BRONNEN } from "./bronnen.ts";
import { ckan, MAX_ROWS, search, SITE, toHit, type Filters, type Hit, type PackageSearch } from "./catalog.ts";
import { accessNote, indexFor, listsPdok, searchWithPdok, type Listed } from "./pdok-answer.ts";
import type { PdokIndex } from "./pdok-index.ts";
import { pdokByTitle } from "./pdok-match.ts";
import { cachedDerived, canonical, type Capped, DAY, HOUR, open, readCapped, requestSpec, SOURCE } from "./http.ts";
import { assertNotCovered, pointQuery } from "./kaartpunt.ts";
import { datasetId, isQueryable, query, QUERYABLE, resolveTarget, runQuery, schema, type Target } from "./query.ts";
import { advise, bronRow, bronVoor, bronView, hitView, nietOpen, rank, route, type MapHits } from "./routing.ts";
import { boundJson, boundRows, MAX_OUTPUT_BYTES, uniformRows, type Cut } from "../../lib/output.ts";
import { groupBy, notesOf, parseAgg, parseFilters, parseOrder, type Result, type Row, type Spec } from "./spec.ts";
import { fmt, label, licentie, terms } from "./text.ts";
import { areaCountNotes, areaLabel, areaNotes, areaSpec, assertGebied, OVERHEID_PDOK, plainRow, withinArea } from "./gebied.ts";
import { locateArea, type Area } from "../shared/pdok.ts";
import { recordLayer } from "./wfs.ts";

/** `get`: largest body read; JSON beyond this is refused, text is cut. */
export const MAX_GET_BYTES = 512 * 1024;
const MAX_GET_TEXT = 100_000;
/** The CLI's --full (written to a file, never into a chat): well past the DD-API catalog (7.5 MB), under Upstream's 64 MB. */
const FULL_GET_BYTES = 32 * 1024 * 1024;
const MAX_RESOURCES = 100;

export interface CatalogFilterInput {
  org?: string;
  theme?: string;
  formats?: readonly string[];
  author?: string;
  apiOnly?: boolean;
  highValue?: boolean;
  baseRegistry?: boolean;
  openOnly?: boolean;
  since?: string;
}

export function toFilters(i: CatalogFilterInput): Filters {
  const f: Filters = {};
  if (i.org) f.org = i.org;
  if (i.theme) f.thema = i.theme;
  if (i.formats?.length) f.formaat = i.formats;
  if (i.author) f.auteur = i.author;
  if (i.apiOnly) f.api = true;
  if (i.highValue) f.hvd = true;
  if (i.baseRegistry) f.basis = true;
  if (i.openOnly) f.open = true;
  if (i.since) f.sinds = i.since;
  return f;
}

// ---------- overheid_route (vraag) ----------

type Out = Effect.Effect<unknown, ToolFailure, Upstream | Cache>;
type OutFn = Effect.fn.Return<unknown, ToolFailure, Upstream | Cache>;

export function routeQuestion(i: CatalogFilterInput & { question: string; top: number }): Effect.Effect<unknown, ToolFailure, Upstream | Cache | AppConfig> {
  const f = toFilters(i);
  const listed = searchWithPdok(search(i.question, f, i.top), listsPdok(f) ? i.question : undefined);
  return Effect.flatMap(AppConfig, (config) => Effect.map(listed, (l) => routeAnswer(i.question, l, config)));
}

function routeAnswer(q: string, { cat, datasets: hits, hits: pdok, keys }: Listed, config: Config): unknown {
  const ws = terms(q);
  const ms = route(q, ws);
  const no = nietOpen(q);
  const datasets = hits.map(hitView);
  const maps = mapHits(cat.records, datasets);
  const ranked = rank(ms, datasets);
  const best = pdok[0];
  return {
    vraag: q,
    zoektermen: ws,
    ...(no.length ? { niet_open: no } : {}),
    bronnen: ranked.map((m) => bronView(m.bron, config, { score: m.score, op: m.op })),
    ...keys,
    catalogus: {
      totaal: cat.totaal,
      zoekwijze: cat.zoekwijze,
      ...(cat.let ? { let: cat.let } : {}),
      organisaties: Object.fromEntries(cat.organisaties.slice(0, 6)),
      formaten: Object.fromEntries(cat.formaten.slice(0, 6)),
      datasets,
    },
    advies: advise(ranked, datasets, no, ws, config, best && { hit: best, bronhouder: cat.zoekwijze === "woorden + bronhouder" }, maps),
  };
}

/** The hits with a map layer that still exists. */
function mapHits(records: readonly CkanPackage[], hits: readonly Hit[]): MapHits {
  const byName = new Map(hits.map((h) => [h.naam, h]));
  const out = new Set<string>();
  for (const d of records) {
    const t = byName.get(d.name)?.toegang;
    if (t && !t.skill && hasNoRows(d, t) && wmsLinks(d).some((l) => !l.weg)) out.add(d.name);
  }
  return out;
}

/** Nothing for overheid_query to read rows from: a type it can't query, or a download that is certainly no CSV. */
function hasNoRows(d: CkanPackage, t: Hit["toegang"]): boolean {
  return !isQueryable(t.type) || (t.type === "download" && notCsv(d, t.endpoint ?? ""));
}

// ---------- overheid_search_datasets (zoek) ----------

/** The words the PDOK list can be matched on: none for newest-first, or a filter the index cannot honour. */
function listedWords(q: string, f: Filters, recent: boolean | undefined): string | undefined {
  return q && !recent && listsPdok(f) ? q : undefined;
}

export function searchDatasets(i: CatalogFilterInput & { query?: string; recent?: boolean; top: number }): Out {
  const q = i.query?.trim() ?? "";
  const f = toFilters(i);
  if (!q && !Object.keys(f).length)
    return Effect.fail(inputError("give search words or at least one filter", "E.g. query 'fietsenstallingen', or theme 'criminaliteit' with apiOnly: true."));
  const found = search(q, f, i.top, i.recent ? "metadata_modified desc" : undefined);
  return Effect.map(searchWithPdok(found, listedWords(q, f, i.recent)), ({ cat, datasets, keys }) => ({
    ...(q ? { zoek: q } : {}),
    filters: f,
    totaal: cat.totaal,
    zoekwijze: cat.zoekwijze,
    ...(cat.let ? { let: cat.let } : {}),
    getoond: datasets.length,
    organisaties: Object.fromEntries(cat.organisaties),
    formaten: Object.fromEntries(cat.formaten),
    ...keys,
    datasets: datasets.map(hitView),
  }));
}

// ---------- overheid_dataset (dataset) ----------

const WS = /\s+/g;

export function datasetDetails(i: { id: string }): Out {
  return Effect.flatMap(ckan<CkanPackage>("package_show", { id: datasetId(i.id) }, DAY), (d) => Effect.map(indexFor(d), (index) => datasetView(d, index)));
}

function datasetView(d: CkanPackage, index: PdokIndex): unknown {
  const toegang = accessOf(d, pdokByTitle(index.apis));
  const h = toHit(d, toegang);
  const note = accessNote(d, toegang, index);
  const b = bronVoor(h);
  const rs = Array.isArray(d.resources) ? d.resources : [];
  const resources = rs.slice(0, MAX_RESOURCES).map((r) => ({
    naam: r.name ?? null,
    formaat: fmt(r.format),
    url: r.url ?? null,
    beschrijving: r.description ? r.description.replace(WS, " ").slice(0, 200) : null,
    bytes: r.size != null && r.size !== "" && !Number.isNaN(Number(r.size)) ? Number(r.size) : null,
  }));
  const contact = [d.contact_point_name, d.contact_point_email].filter(Boolean).join(" · ");
  return {
    naam: d.name,
    titel: d.title,
    url: `${SITE}/${d.name}`,
    beschrijving: (d.notes ?? "").replace(WS, " ").slice(0, 800),
    organisatie: h.organisatie,
    bron: h.bron,
    uitgever: label(d.publisher),
    thema: h.thema,
    gewijzigd: h.gewijzigd,
    frequentie: h.frequentie,
    licentie: licentie(d.license_id),
    toegangsrechten: label(d.access_rights),
    status: label(d.dataset_status),
    hvd: h.hvd,
    ...(d.basis_register === "true" ? { basisregistratie: true } : {}),
    identifier: d.identifier,
    bronCatalogus: d.source_catalog,
    ...(contact ? { contact } : {}),
    toegang,
    ...(note ? { let: note } : {}),
    ...(b ? { bronId: b } : {}),
    ...(h.niet_open ? { niet_open: h.niet_open } : {}),
    ...(rs.length > MAX_RESOURCES ? { resourcesTotaal: rs.length } : {}),
    resources,
  };
}

// ---------- overheid_sources (bronnen) ----------

export function listSources(i: { query?: string }): Effect.Effect<unknown, ToolInputError | UpstreamError, AppConfig> {
  return Effect.flatMap(AppConfig, (config) => fromPure(() => sourcesView(i, config)));
}

function sourcesView(i: { query?: string }, config: Config): unknown {
  const q = i.query?.trim() ?? "";
  if (!q) {
    return BRONNEN.map((b) => bronRow(b, config));
  }
  const exact = BRON_BY_ID.get(q.toLowerCase());
  if (exact) return bronView(exact, config);
  const ms = route(q);
  if (!ms.length) throw inputError(`no registry source for '${q}'`, `Try overheid_route with the question, or overheid_sources without a query for the full list.`);
  return ms.map((m) => bronView(m.bron, config, { score: m.score, op: m.op }));
}

// ---------- overheid_catalog_overview (overzicht) ----------

const OVERVIEW_FIELDS = ["organization", "res_format", "license_id", "access_rights", "high_value", "basis_register", "dataset_status", "frequency"];

export function catalogOverview(): Out {
  return Effect.map(ckan<PackageSearch>("package_search", { rows: 0, "facet.field": JSON.stringify(OVERVIEW_FIELDS), "facet.limit": -1 }, DAY), overviewView);
}

function overviewView(r: PackageSearch): unknown {
  function f(k: string, lab: (x: string) => string = (x) => x): Record<string, number> {
    const items = [...(r.search_facets?.[k]?.items ?? [])].sort((a, b) => b.count - a.count);
    const out = new Map<string, number>();
    for (const it of items) {
      const name = lab(it.name);
      out.set(name, (out.get(name) ?? 0) + it.count);
    }
    return Object.fromEntries(out);
  }
  return {
    totaal: r.count,
    organisaties: f("organization"),
    formaten: f("res_format", fmt),
    licenties: f("license_id", (x) => licentie(x) ?? x),
    toegangsrechten: f("access_rights", (x) => label(x) ?? x),
    status: f("dataset_status", (x) => label(x) ?? x),
    frequentie: f("frequency", (x) => (label(x) ?? x).toLowerCase()),
    hvd: f("high_value"),
    basisregistratie: f("basis_register"),
  };
}

// ---------- overheid_query (data) ----------

export interface QueryInput {
  dataset: string;
  filter?: readonly string[];
  where?: string;
  select?: readonly string[];
  group?: readonly string[];
  agg?: string;
  order?: string;
  limit: number;
  offset?: number;
  count?: boolean;
  bbox?: readonly number[];
  geo?: boolean;
  layer?: string;
  resource?: string;
  type?: string;
  schema?: boolean;
  gebied?: string;
  point?: string;
}

/** Access types with a native where expression (SoQL, ArcGIS SQL). */
const NATIVE_WHERE = new Set(["socrata", "arcgis"]);
const OUTPUT_KB = Math.round(MAX_OUTPUT_BYTES / 1000);

/** The target has a map layer and no rows: its value is read with `point`. */
function mapError(t: Target, dataset: string, resource: string | undefined): ToolInputError | undefined {
  const map = t.type === "wms" || t.geenCsv || (t.kaart && !t.skill && !isQueryable(t.type));
  if (!map) return undefined;
  const rest = t.resources?.length ? ` Or pick another resource with \`resource\`: ${t.resources.join(" · ")}` : "";
  return inputError(
    `${t.dataset ?? dataset} is a map (WMS${t.geenCsv ? "; its download is not a CSV file" : ""}): it has no rows overheid_query can read`,
    `Read its value at one place: overheid_query {dataset: "${t.dataset ?? dataset}",${resource ? ` resource: "${resource}",` : ""} point: "<address or lat,lon>"}.${rest}`,
  );
}

/** A sibling source wraps the dataset, or overheid_query can't speak its access type: an input error with the way out. */
function assertQueryable(t: Target, dataset: string, resource?: string): void {
  assertNotCovered(t, dataset);
  const map = mapError(t, dataset, resource);
  if (map) throw map;
  if (!isQueryable(t.type)) {
    throw inputError(
      `access type '${t.type}' (${t.endpoint || "no endpoint"}) cannot be queried`,
      `overheid_query speaks ${QUERYABLE.join(", ")}. ${t.resources?.length ? `Pick a resource with \`resource\` (number or name): ${t.resources.join(" · ")}` : "Pass `type` for a direct URL."}`,
    );
  }
}

function targetHead(t: Target): Row {
  return {
    ...(t.dataset ? { dataset: t.dataset } : {}),
    ...(t.titel ? { titel: t.titel } : {}),
    type: t.type,
    endpoint: t.endpoint,
  };
}

/** Tool input → query spec. Parsing order (filter, agg, order) decides which input error comes first. */
function toSpec(i: QueryInput): Spec {
  const spec: Spec = { filters: parseFilters(i.filter), limit: i.limit };
  if (i.where) spec.where = i.where;
  if (i.select?.length) spec.select = i.select;
  if (i.group?.length) spec.group = i.group;
  const agg = parseAgg(i.agg);
  if (agg) spec.agg = agg;
  const order = parseOrder(i.order, agg, spec.group);
  if (order) spec.order = order;
  if (i.offset) spec.offset = i.offset;
  // agg "count" without a group asks for the count, not for rows
  if (i.count || (agg?.fn === "count" && !spec.group)) spec.count = true;
  if (i.bbox) spec.bbox = i.bbox;
  if (i.geo) spec.geo = true;
  if (i.layer) spec.laag = i.layer;
  return spec;
}

function queryNotes(r: Result, i: QueryInput, type: string, t?: Target): string[] {
  const notes = [...(r.let ?? []), ...(t?.notes ?? [])];
  if (t?.rdwTools) notes.push(`RDW-dataset: gebruik eerst ${t.rdwTools}; overheid_query alleen voor wat die niet bieden`);
  if (i.where && !NATIVE_WHERE.has(type)) notes.push(`where genegeerd: alleen socrata en arcgis kennen een native where (gebruik filter)`);
  return notes;
}

/** request, layer and totals of a query result, in output order. */
function resultHead(r: Result): Row {
  return {
    request: r.request,
    ...(r.laag ? { laag: r.laag } : {}),
    ...(r.totaal !== undefined ? { totaal: r.totaal } : {}),
    ...(r.totaalMinimaal !== undefined ? { totaalMinimaal: r.totaalMinimaal } : {}),
  };
}

/** "N", "N van <totaal>" or "N van minstens <totaalMinimaal>": what a budget cut shows of what the source holds. */
export function cutCount(n: number, r: Pick<Result, "totaal" | "totaalMinimaal">): string {
  if (r.totaal !== undefined) return `${n} van ${r.totaal}`;
  if (r.totaalMinimaal !== undefined) return `${n} van minstens ${r.totaalMinimaal}`;
  return String(n);
}

/** A GeoJSON FeatureCollection, cut to the output budget. */
function geoOutput(head: Row, r: Result, notes: string[]): Row {
  const b = boundRows(r.rijen, MAX_OUTPUT_BYTES);
  if (b.truncated) notes.push(`uitvoer ingekort tot ${cutCount(b.rows.length, r)} features (~${OUTPUT_KB} KB): verklein limit of gebruik bbox/select`);
  return { ...head, ...resultHead(r), getoond: b.rows.length, ...notesOf(notes), type: "FeatureCollection", features: b.rows };
}

/** Uniform rows (one key set), cut to the output budget. */
function rowOutput(head: Row, r: Result, notes: string[]): Row {
  const b = boundRows(uniformRows(r.rijen), MAX_OUTPUT_BYTES);
  if (b.truncated) notes.push(`uitvoer ingekort tot ${cutCount(b.rows.length, r)} rijen (~${OUTPUT_KB} KB): verklein limit of gebruik select`);
  return { ...head, ...resultHead(r), getoond: b.rows.length, ...notesOf(notes), rijen: b.rows };
}

/** The count inside an area. Only the number is kept: the features with their geometry are megabytes. */
const areaCount = Effect.fn("overheid.areaCount")(function* (t: Target, spec: Spec, area: Area): Effect.fn.Return<Result, ToolFailure, Upstream | Cache> {
  const asked = areaSpec(spec, area);
  const count = Effect.map(runQuery(t.type, t.endpoint, asked), (r): Result => {
    const { inside, noGeometry } = withinArea(r.rijen, area);
    const notes = [...(r.let ?? []), ...areaCountNotes(area, noGeometry, Boolean(r.meer))];
    const total = r.meer ? { totaalMinimaal: inside.length } : { totaal: inside.length };
    return { request: r.request, ...total, rijen: [], ...(r.laag ? { laag: r.laag } : {}), ...notesOf(notes) };
  });
  return yield* cachedDerived(`area-count-${t.type}`, canonical([t.endpoint, asked, areaLabel(area)]), HOUR, count);
});

/**
 * A query limited to an area: its envelope to the server, then the exact boundary here. The server's totals count the
 * envelope, so a row answer drops them.
 */
const areaQuery = Effect.fn("overheid.areaQuery")(function* (t: Target, i: QueryInput, gebied: string): OutFn {
  yield* fromPure(() => assertGebied(i, t.type));
  const spec = yield* fromPure(() => toSpec(i));
  const area = yield* locateArea(OVERHEID_PDOK, gebied);
  const head = { ...targetHead(t), gebied: areaLabel(area) };
  if (spec.count) {
    const counted = yield* areaCount(t, spec, area);
    return rowOutput(head, counted, queryNotes(counted, i, t.type, t));
  }
  const asked = areaSpec(spec, area);
  const r = yield* query(t.type, t.endpoint, asked);
  const { inside, noGeometry } = withinArea(r.rijen, area);
  const kept = inside.slice(0, spec.limit);
  const notes = [...queryNotes(r, i, t.type, t), ...areaNotes({ fetched: r.rijen.length, asked: asked.limit, kept: kept.length, limit: spec.limit, noGeometry })];
  const shaped: Result = { request: r.request, rijen: i.geo ? kept : kept.map((f) => plainRow(t.type, f, spec.select)), ...(r.laag ? { laag: r.laag } : {}) };
  return i.geo ? geoOutput(head, shaped, notes) : rowOutput(head, shaped, notes);
});

/** Without `layer`, the one the dataset record names, so every shape of answer (and its cache key) uses the same. */
const withRecordLayer = Effect.fn("overheid.withRecordLayer")(function* (t: Target, i: QueryInput): Effect.fn.Return<{ t: Target; i: QueryInput }, ToolFailure, Upstream | Cache> {
  if (!t.wfs || i.layer) return { t, i };
  const r = yield* recordLayer(t.endpoint, t.wfs);
  return { t: { ...t, notes: r.let }, i: r.laag ? { ...i, layer: r.laag } : i };
});

export const queryDataset = Effect.fn("overheid.queryDataset")(function* (input: QueryInput): OutFn {
  // a blank point is one not given
  if (input.point?.trim()) return yield* pointQuery(input, input.point);
  const resolved = yield* resolveTarget(input.dataset, input.type, input.resource);
  yield* fromPure(() => assertQueryable(resolved, input.dataset, input.resource));
  const { t, i } = yield* withRecordLayer(resolved, input);
  const head = targetHead(t);
  if (i.schema) return { ...head, ...(yield* schema(t.type, t.endpoint, i.layer)), ...notesOf(t.notes ?? []) };
  if (i.gebied) return yield* areaQuery(t, i, i.gebied);
  const spec = yield* fromPure(() => toSpec(i));
  const r = yield* query(t.type, t.endpoint, spec);
  const notes = queryNotes(r, i, t.type, t);
  return i.geo && !groupBy(spec) ? geoOutput(head, r, notes) : rowOutput(head, r, notes);
});

// ---------- overheid_get (get) ----------

const SCHEME = /^([a-z][a-z0-9+.-]*):/i;
const JSON_TYPE = /json/i;
/**
 * Binary bodies are useless as text (and often large): refused by content type before the body is read. SVG is XML,
 * so image/svg+xml stays readable. application/octet-stream is not in the list: JSON and text files are often served
 * with it (object stores, file shares), so it is read like a missing content type (capped) and textReply's NUL-byte
 * check refuses it when it really is binary.
 */
const BINARY_TYPE =
  /^(?:image\/(?!svg)|audio\/|video\/|font\/|application\/(?:pdf|zip|gzip|x-gzip|x-zip-compressed|x-7z-compressed|x-rar-compressed|vnd\.rar|x-tar|x-bzip2|msword|vnd\.ms-|vnd\.openxmlformats-|vnd\.oasis\.opendocument|x-shapefile|geopackage|x-sqlite3|vnd\.sqlite3|vnd\.apache\.parquet|x-parquet|x-netcdf|x-hdf))/i;
const BINARY_HINT =
  "overheid_get returns JSON and text only. A CSV file can be queried with overheid_query; for other files give the user the URL.";

function binary(url: string, type: string): ToolInputError {
  return inputError(`${url} is ${type}, not JSON or text`, BINARY_HINT);
}

/** An answer of overheid_get, before its body is read. */
interface Reply {
  url: string;
  /** the POST body, for the --full hint */
  body: string | undefined;
  /** the reader has this process's shell: a one-shot CLI call */
  cli: boolean;
  /** --full: no cut, no 512 KB refusal */
  full: boolean;
  status: number;
  /** content-type header ("" when absent) */
  ct: string;
  /** its media type, lowercase */
  mime: string;
}

type Body = Capped;

function httpUrl(raw: string): string {
  const url = raw.trim();
  const scheme = SCHEME.exec(url)?.[1]?.toLowerCase();
  if (scheme !== "http" && scheme !== "https") throw inputError(`only http(s) URLs are allowed, got '${url.slice(0, 40)}'`, "Pass a full https:// URL.");
  return url;
}

function looksJson(ct: string, text: string): boolean {
  const trimmed = text.trimStart();
  return JSON_TYPE.test(ct) || trimmed.startsWith("{") || trimmed.startsWith("[");
}

function isRowList(data: unknown): data is Row[] {
  return Array.isArray(data) && data.every((x) => x !== null && typeof x === "object" && !Array.isArray(x));
}

/** The parsed JSON body; undefined when it doesn't parse and the content type didn't claim JSON (then it is text). */
function jsonReply(r: Reply, body: Body): { data: unknown } | undefined {
  if (body.truncated)
    throw inputError(
      `response larger than ${MAX_GET_BYTES / 1024} KB: ${r.url}`,
      tooBigHint(r),
    );
  try {
    const data = JSON.parse(body.text) as unknown;
    // Socrata and friends omit null fields: give row lists one key set so TOON prints a table
    return { data: isRowList(data) ? uniformRows(data) : data };
  } catch {
    if (JSON_TYPE.test(r.ct)) throw new UpstreamError({ source: SOURCE, status: r.status, message: `invalid JSON from ${new URL(r.url).host}`, url: r.url, reason: "refused" });
    return undefined;
  }
}

function textReply(r: Reply, body: Body): unknown {
  // no, a generic (octet-stream) or a wrong content type: NUL characters don't occur in text
  if (body.text.includes("\u0000")) throw binary(r.url, r.mime ? `binary (${r.mime})` : "binary (no content type)");
  const cut = body.truncated || (!r.full && body.text.length > MAX_GET_TEXT);
  return {
    url: r.url,
    status: r.status,
    contentType: r.ct || null,
    ...(cut ? { afgekapt: true } : {}),
    tekst: r.full ? body.text : body.text.slice(0, MAX_GET_TEXT),
  };
}

/** The answer to a read body: parsed JSON, or the (cut) text. */
function reply(r: Reply, body: Body): unknown {
  const json = looksJson(r.ct, body.text) ? jsonReply(r, body) : undefined;
  return json ? json.data : textReply(r, body);
}

/** A JSON body says so; anything else goes as a form (key=value&…), the other body query APIs take. */
function bodyType(body: string): string {
  try {
    JSON.parse(body);
    return "application/json";
  } catch {
    return "application/x-www-form-urlencoded";
  }
}

/** Single quotes for a shell argument. */
function shellQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/**
 * Narrow the request first; when the whole reply is needed, the CLI's --full writes it to a file, from which the agent
 * reads parts (jq, head) instead of pulling megabytes into the chat. Who talks to a server (maybe a hosted one) may
 * have no shell, so there the URL comes first.
 */
function tooBigHint(r: Reply): string {
  const cmd = `dutch-data overheid get ${shellQuote(r.url)}${r.body === undefined ? "" : ` --body ${shellQuote(r.body)}`} --full > /tmp/reply.json, then read parts of the file (jq, head).`;
  return `Narrow the request with the API's own paging/limit parameters (e.g. $limit, rows, size, page). Need all of it? ${wholeReply(r, cmd)}`;
}

/** How to get the whole of a reply that is too big for a tool answer. */
function wholeReply(r: Reply, cmd: string): string {
  if (r.cli) return `From a shell: ${cmd}`;
  const shell = `with a shell and dutch-data installed: ${cmd}`;
  if (r.body !== undefined) return `A POST request has no plain download link. With ${shell.slice("with ".length)}`;
  return `Open or download it directly: ${r.url} (in a browser or with any download tool). Or, ${shell}`;
}

/** JSON where the server has it, else whatever it does have: on `application/json` alone some servers of text or CSV answer 406. */
const GET_ACCEPT = "application/json, */*;q=0.5";

/**
 * GET, or POST when a body is given (query APIs that take their parameters in the body, like Rijkswaterstaat's
 * DD-API). A POST is not retried: a generic endpoint may not be idempotent.
 */
function getSpec(url: string, body: string | undefined): RequestSpec {
  if (body === undefined) return requestSpec(url, { headers: { accept: GET_ACCEPT }, timeoutMs: 30_000 });
  const spec = requestSpec(url, { headers: { accept: GET_ACCEPT, "content-type": bodyType(body) }, timeoutMs: 30_000, retries: 0 });
  return { ...spec, method: "POST", body };
}

/** GET (or POST) any public http(s) URL (SSRF guard on every hop). No API key is ever attached (dutch-data supports none for these APIs). */
export const getUrl = Effect.fn("overheid.getUrl")(
  function* (i: { url: string; body?: string }): Effect.fn.Return<unknown, ToolFailure, Upstream | AppConfig | Scope.Scope> {
    const url = yield* fromPure(() => httpUrl(i.url));
    const { fullOutput: full, processMode } = yield* AppConfig;
    const spec = getSpec(url, i.body);
    const res = yield* open(spec);
    const ct = res.headers["content-type"] ?? "";
    const r: Reply = { url, body: i.body, cli: processMode === "cli", full, status: res.status, ct, mime: (ct.split(";")[0] ?? "").trim().toLowerCase() };
    // refused before the body is read; the scope releases the unread response
    if (BINARY_TYPE.test(r.mime)) return yield* binary(url, r.mime);
    const body = yield* readCapped(res, spec, full ? FULL_GET_BYTES : MAX_GET_BYTES);
    return yield* fromPure(() => reply(r, body));
  },
  Effect.scoped,
);

// ---------- overheid_ckan (raw) ----------

/** Read-only CKAN actions: *_show, *_list, *_search, *_autocomplete (writes need POST + a key anyway). */
const READ_ACTION = /^[a-z][a-z_]*_(show|list|search|autocomplete)$/;
const PARAM_SPLIT = /&|\s+(?=[A-Za-z_.]+=)/;
/** Without `fl`, a package_search hit is ~8 KB: keep the page small. */
const ROWS_WITHOUT_FL = 20;

/** Query string → params. Values are decoded like a URL query (%20 and + are spaces; a stray % stays as it is). */
export function parseParams(s: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!s?.trim()) return out;
  for (const part of s.trim().split(PARAM_SPLIT)) {
    if (!part) continue;
    const eq = part.indexOf("=");
    if (eq <= 0) throw inputError(`parameter '${part}' is not key=value`, "Use a query string such as 'q=luchtkwaliteit&rows=5&fl=name,title'.");
    // one key=value per part (split on &): URLSearchParams decodes it and keeps any further '=' in the value
    for (const [k, v] of new URLSearchParams(part)) {
      out[k.trim()] = v.trim();
      break;
    }
  }
  return out;
}

export const ckanAction = Effect.fn("overheid.ckanAction")(function* (i: { action: string; params?: string }): OutFn {
  const action = i.action.trim();
  if (!READ_ACTION.test(action))
    return yield* inputError(`'${action}' is not a read-only CKAN action`, "Use e.g. package_search, package_show, organization_list, organization_show, tag_list.");
  const p = yield* fromPure(() => parseParams(i.params));
  const notes = rowsNotes(action, p);
  const raw = yield* ckan<unknown>(action, p, HOUR);
  return yield* fromPure(() => boundedCkan(raw, notes));
});

/** Caps `rows` in `p` (in place): 20 without `fl`, the server cap with it; the notes say so. */
function rowsNotes(action: string, p: Record<string, string>): string[] {
  const notes: string[] = [];
  if ("rows" in p) {
    const max = p.fl ? MAX_ROWS : ROWS_WITHOUT_FL;
    const rows = Number(p.rows);
    if (!Number.isFinite(rows) || rows > max) {
      p.rows = String(max);
      notes.push(`rows begrensd tot ${max}${p.fl ? "" : " (zonder fl; geef fl=name,title,… voor meer)"}`);
    }
  } else if (action === "package_search" && !p.fl) p.rows = String(Math.min(10, ROWS_WITHOUT_FL));
  return notes;
}

function boundedCkan(raw: unknown, notes: string[]): unknown {
  // package_list (~21 000 names), organization_list with all_fields and facet.limit=-1 are megabytes
  const cuts: Cut[] = [];
  const result = boundJson(raw, MAX_OUTPUT_BYTES, cuts);
  if (cuts.length) {
    const where = cuts.slice(0, 5).map((c) => `${c.pad} ${c.getoond} van ${c.totaal}`);
    notes.push(
      `uitvoer ingekort tot ~${Math.round(MAX_OUTPUT_BYTES / 1000)} KB (${where.join("; ")}${cuts.length > 5 ? "; …" : ""}): ` +
        "verklein met rows en fl (package_search), facet.limit, of limit en offset (package_list, organization_list, tag_list)",
    );
  }
  return notes.length ? { let: notes, result } : result;
}
