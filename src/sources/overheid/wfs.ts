/**
 * WFS 2.0 (PDOK, provinces, municipalities): FES 2.0 filters and counts (`resultType=hits`) server-side; group and
 * order client-side on at most 10 000 features. FES filter and bbox are mutually exclusive in WFS 2.0 KVP.
 */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { fromPure, inputError, type ToolInputError, UpstreamError } from "../../core/errors.ts";
import { holding } from "../../core/http/count.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import type { ToolFailure } from "../../core/tool.ts";
import { closest } from "../../lib/closest.ts";
import { serviceException } from "../../lib/wms.ts";
import { localName } from "../../lib/xml-name.ts";
import { attributes, parseXml, type XmlNode } from "../../lib/xml-tree.ts";
import { getFeatureParams, type FeatureCollection } from "../../lib/wfs.ts";
import { escapeXml } from "../../lib/xml.ts";
import type { WfsNames } from "./access.ts";
import { featureRow, finish, MAX_SCAN, type Fetched } from "./features.ts";
import { cachedFor, DAY, getJson, getText, type OverheidHttpError, SOURCE } from "./http.ts";
import { groupBy, needsScan, notesOf, type Cond, type Result, type Row, type Spec } from "./spec.ts";

// a FeatureType's open tag, or a Name with its text: neither may run on into the next tag, so no class matches a `<`.
// deegree (haleconnect) puts namespace attributes on Name
const TYPE_OR_NAME = /<(?:wfs:)?FeatureType\b|<(?:wfs:)?Name(?:\s[^<>]*)?>([^<]+)<\/(?:wfs:)?Name>/g;
const SPACE = /\s/;
// `[\w.-]` never passes a `<`, so this search is linear on a capabilities document of MBs
const OPERATIONS = /<(?:[\w.-]+:)?OperationsMetadata(?=[\s/>])/;
const FEATURE_COLLECTION = /<(?:[\w.-]+:)?FeatureCollection(?=[\s/>])/;
const JSON_FORMAT = "application/json";
/** Other names of GeoJSON (ArcGIS knows only `GEOJSON`), best first; whole values, so never ESRIGEOJSON or GEOJSON+ZIP. */
const GEOJSON_FORMATS = ["application/geo+json", "application/vnd.geo+json", "geojson", "json", "application/json;subtype=geojson"];
/** Names listed in a note or looked up for "closest". */
const FEW = 5;
const NUMBER_MATCHED = /numberMatched="(\d+)"/;
const TIMEOUT_MS = 60_000;
const PAGE = 1000;

const FES_TAG: Record<Exclude<Cond["op"], "~">, string> = {
  "=": "PropertyIsEqualTo",
  "!=": "PropertyIsNotEqualTo",
  ">": "PropertyIsGreaterThan",
  ">=": "PropertyIsGreaterThanOrEqualTo",
  "<": "PropertyIsLessThan",
  "<=": "PropertyIsLessThanOrEqualTo",
};

/** wildCard, singleChar and escapeChar of our PropertyIsLike: literal in a value only when escaped with `!`. */
const FES_LIKE_SPECIAL = /[*.!]/g;

/** FES BBOX on the default geometry; the EPSG:4326 URN puts latitude first. */
function fesBbox(b: readonly number[]): string {
  const [minLon, minLat, maxLon, maxLat] = b;
  return (
    '<fes:BBOX><gml:Envelope xmlns:gml="http://www.opengis.net/gml/3.2" srsName="urn:ogc:def:crs:EPSG::4326">' +
    `<gml:lowerCorner>${minLat} ${minLon}</gml:lowerCorner><gml:upperCorner>${maxLat} ${maxLon}</gml:upperCorner></gml:Envelope></fes:BBOX>`
  );
}

/**
 * FES 2.0 filter for the conditions, ANDed with a BBOX when given. A bbox always goes in FES: WFS 2.0 KVP takes a filter
 * or a bbox, not both, and a KVP bbox with the EPSG:4326 URN is read latitude first (PDOK matches nothing lon-first).
 */
export function fesFilter(cs: readonly Cond[], bbox?: readonly number[]): string | undefined {
  if (!cs.length && !bbox) return undefined;
  const parts = cs.map((c) => {
    const v = `<fes:ValueReference>${escapeXml(c.veld)}</fes:ValueReference>`;
    if (c.op === "~")
      return `<fes:PropertyIsLike wildCard="*" singleChar="." escapeChar="!" matchCase="false">${v}<fes:Literal>*${escapeXml(c.waarde.replace(FES_LIKE_SPECIAL, "!$&"))}*</fes:Literal></fes:PropertyIsLike>`;
    const tag = FES_TAG[c.op];
    return `<fes:${tag}>${v}<fes:Literal>${escapeXml(c.waarde)}</fes:Literal></fes:${tag}>`;
  });
  if (bbox) parts.push(fesBbox(bbox));
  const body = parts.length === 1 ? (parts[0] as string) : `<fes:And>${parts.join("")}</fes:And>`;
  return `<fes:Filter xmlns:fes="http://www.opengis.net/fes/2.0">${body}</fes:Filter>`;
}

/** FeatureType names from GetCapabilities (the capabilities document itself can be MBs: only what we use is cached). */
export function typeNames(caps: string): string[] {
  const out: string[] = [];
  // the first Name after a FeatureType opens is the type's
  let wanted = false;
  for (const [, name] of caps.matchAll(TYPE_OR_NAME)) {
    if (name !== undefined && wanted) out.push(name.trim());
    wanted = name === undefined;
  }
  return out;
}

/** The child with this local name and, when given, this `name` attribute. */
function child(node: XmlNode | undefined, local: string, name?: string): XmlNode | undefined {
  return node?.children.find((c) => localName(c.name) === local && (name === undefined || attributes(c.open).get("name") === name));
}

/**
 * The `outputFormat` values of the GetFeature operation. Only that one: a service-wide `outputFormat` next to it may
 * differ (deegree names geo+json there, takes application/json and answers other rows for each).
 */
function featureFormats(caps: string): string[] {
  const at = OPERATIONS.exec(caps)?.index;
  // the parser stops where this element closes; one that is not well nested gives nothing
  const metadata = at === undefined ? undefined : parseXml(caps.slice(at));
  const parameter = child(child(metadata, "Operation", "GetFeature"), "Parameter", "outputFormat");
  const values = parameter?.children.flatMap((c) => (localName(c.name) === "AllowedValues" ? c.children : [c])) ?? [];
  return values.filter((v) => localName(v.name) === "Value").map((v) => v.text.trim());
}

/** A format as compared: lower case, no spaces around `;`, and no charset (Amsterdam lists its GeoJSON with one). */
function formatKey(value: string): string {
  const parts = value.toLowerCase().split(";");
  return parts.map((p) => p.trim()).filter((p) => !p.startsWith("charset")).join(";");
}

/** The `outputFormat` that asks this server's GetFeature for GeoJSON, as its capabilities write it. */
export function jsonFormat(caps: string): string {
  const values = featureFormats(caps);
  // our own spelling when the server has it: the URL stays as it was
  if (values.some((v) => v.toLowerCase() === JSON_FORMAT)) return JSON_FORMAT;
  // the shortest last, so that it stays: the one without a charset
  const listed = new Map(values.toSorted((a, b) => b.length - a.length).map((v) => [formatKey(v), v]));
  const other = [JSON_FORMAT, ...GEOJSON_FORMATS].find((f) => listed.has(f));
  return (other && listed.get(other)) || JSON_FORMAT;
}

/** What the capabilities of a service say that we use. */
interface Capabilities {
  types: string[];
  /** The `outputFormat` that gives GeoJSON. */
  format: string;
}

const capabilities = Effect.fn("overheid.wfsCapabilities")(function* (base: string): Effect.fn.Return<Capabilities, ToolFailure, Upstream | Cache> {
  const url = `${base}?service=WFS&version=2.0.0&request=GetCapabilities`;
  // an empty list is not stored: the next call asks the server again
  const read = Effect.map(getText(url, { timeoutMs: TIMEOUT_MS }), (t): Capabilities => ({ types: typeNames(t), format: jsonFormat(t) }));
  const { types, format } = yield* cachedFor("wfs-caps", url, DAY, read, undefined, (c) => c.types.length > 0);
  if (!types.length) return yield* inputError(`no FeatureTypes in ${url}`, "Is this a WFS endpoint? Check the dataset's resources with overheid_dataset.");
  return { types: [...new Set(types)], format };
});

type Page = FeatureCollection<Row> & { features: Row[] };

/** A GetFeature answer in GeoJSON; one without features has an empty list. */
function getFeatures(url: string): Effect.Effect<Page, OverheidHttpError, Upstream> {
  return Effect.flatMap(getJson<FeatureCollection<Row>>(url, { timeoutMs: TIMEOUT_MS }), (j) => holding(j, { rows: "features" }, url, SOURCE));
}

function byLocalName(types: readonly string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const t of types) {
    const local = localName(t);
    const same = out.get(local);
    if (same) same.push(t);
    else out.set(local, [t]);
  }
  return out;
}

/** The types one name means: exactly that, else the local part when only one of the two has a prefix. */
function typesNamed(name: string, types: ReadonlySet<string>, locals: ReadonlyMap<string, string[]>): string[] {
  if (types.has(name)) return [name];
  const local = localName(name);
  if (local !== name) return types.has(local) ? [local] : [];
  return locals.get(name) ?? [];
}

/**
 * Names from a catalog record against the service's feature types, case-sensitive. `onbekend`: the names that matched
 * nothing, except resource names with a space (titles such as "BAG Geo webservices"); one of `uitUrl` is no title.
 */
export function matchLayers(namen: readonly string[], types: readonly string[], uitUrl: readonly string[] = []): { lagen: string[]; onbekend: string[] } {
  const all = new Set(types);
  const locals = byLocalName(types);
  const sure = new Set(uitUrl);
  const lagen = new Set<string>();
  const onbekend: string[] = [];
  for (const name of namen) {
    const found = typesNamed(name, all, locals);
    for (const t of found) lagen.add(t);
    if (!found.length && (sure.has(name) || !SPACE.test(name))) onbekend.push(name);
  }
  return { lagen: [...lagen], onbekend };
}

function upTo100(names: readonly string[]): string {
  return `${names.slice(0, 100).join(", ")}${names.length > 100 ? ", …" : ""}`;
}

/** The record's WFS resources on other services, for the hint of a layer error; "" without any. */
function otherServices(elders: readonly string[]): string {
  return elders.length ? `. Other services: pass the number as \`resource\`: ${few(elders)}` : "";
}

/** No feature type settled: list them, the ones nearest to the wanted names first. */
function chooseType(types: readonly string[], wanted: readonly string[], elders: readonly string[] = []): ToolInputError {
  const locals = byLocalName(types);
  const keys = [...locals.keys()];
  const near = new Set(wanted.slice(0, FEW).flatMap((w) => closest(localName(w), keys).flatMap((k) => locals.get(k) ?? [])));
  const first = near.size ? `Closest: ${[...near].slice(0, FEW).join(", ")}. ` : "";
  return inputError("choose a feature type with `layer`", `${first}Feature types: ${upTo100(types)}${otherServices(elders)}`);
}

/** The types `laag` can mean: its exact name, else its local name, else that in any case. Without one: every type. */
function pickTypes(types: readonly string[], laag: string | undefined): readonly string[] {
  if (!laag) return types;
  if (types.includes(laag)) return [laag];
  const same = types.filter((x) => localName(x) === laag);
  if (same.length) return same;
  const want = laag.toLowerCase();
  return types.filter((x) => localName(x).toLowerCase() === want);
}

const wfsType = Effect.fn("overheid.wfsType")(function* (base: string, laag?: string): Effect.fn.Return<{ type: string; format: string }, ToolFailure, Upstream | Cache> {
  const { types, format } = yield* capabilities(base);
  const found = pickTypes(types, laag);
  // one name in two workspaces: taking the first would be a guess
  if (laag && found.length > 1) return yield* inputError(`\`layer\` '${laag}' matches several feature types: pass the full name`, `Layers: ${upTo100(found)}`);
  const t = found[0];
  if (!t || found.length > 1) return yield* chooseType(types, laag ? [laag] : []);
  return { type: t, format };
});

function few(names: readonly string[]): string {
  return `${names.slice(0, FEW).join(", ")}${names.length > FEW ? ", …" : ""}`;
}

/** `let` of a record's layer: names that are not in the service, and layers it has on other services. */
function layerNotes(onbekend: readonly string[], elders: readonly string[]): string[] {
  const notes: string[] = [];
  if (onbekend.length === 1) notes.push(`de dataset noemt laag ${few(onbekend)}, die niet in deze service staat`);
  if (onbekend.length > 1) notes.push(`de dataset noemt lagen ${few(onbekend)}, die niet in deze service staan`);
  if (elders.length) notes.push(`de dataset heeft ook WFS-lagen op een andere service: kies die met \`resource\` (${few(elders)})`);
  return notes;
}

/**
 * The layer a catalog record names, for a call without `layer`. No `laag` when the record names none of the service's
 * types and there is only one to take; several named, or none of several, is an input error.
 */
export const recordLayer = Effect.fn("overheid.recordLayer")(function* (endpoint: string, names: WfsNames): Effect.fn.Return<{ laag?: string; let: string[] }, ToolFailure, Upstream | Cache> {
  const { types } = yield* capabilities(endpoint.split("?")[0] as string);
  const { lagen, onbekend } = matchLayers(names.namen, types, names.uitUrl);
  if (lagen.length > 1)
    return yield* inputError("the dataset record names several layers: choose one with `layer`", `Layers: ${upTo100(lagen)}${otherServices(names.elders)}`);
  const laag = lagen[0];
  if (laag) return { laag, let: layerNotes(onbekend, names.elders) };
  if (types.length > 1) return yield* chooseType(types, names.namen, names.elders);
  return { let: layerNotes(onbekend, []) };
});

/** One GetFeature target: endpoint, feature type and the parameters every request shares. */
interface WfsQuery {
  base: string;
  type: string;
  /** The `outputFormat` for GeoJSON. */
  format: string;
  common: Record<string, string>;
  notes: string[];
}

/** What paging fetched. */
interface Paged {
  first: string;
  feats: Row[];
  matched: number | undefined;
  complete: boolean;
  /** Ids (or contents) seen: a page of nothing new means startIndex is ignored. */
  seen: Set<unknown>;
  repeated: boolean;
}

// two of the three ArcGIS hosts tested (2026-12-27) ignore matchCase="false"
const ARCGIS_WFS = /\/WFSServer\/?$/i;
const CASE_NOTE = "deze WFS-server (ArcGIS) let bij `~` mogelijk op hoofdletters: probeer zo nodig een andere schrijfwijze";

/** The FES filter carries the conditions and the bbox. */
function wfsQuery(base: string, { type, format }: { type: string; format: string }, s: Spec): WfsQuery {
  const filter = fesFilter(s.filters, s.bbox);
  const common = getFeatureParams(type);
  const notes = ARCGIS_WFS.test(base) && s.filters.some((c) => c.op === "~") ? [CASE_NOTE] : [];
  if (filter) common.filter = filter;
  return { base, type, format, common, notes };
}

const wfsCount = Effect.fn("overheid.wfsCount")(function* (q: WfsQuery): Effect.fn.Return<Result, ToolFailure, Upstream> {
  const u = `${q.base}?${new URLSearchParams({ ...q.common, resultType: "hits" })}`;
  const t = yield* getText(u, { timeoutMs: TIMEOUT_MS });
  const n = NUMBER_MATCHED.exec(t)?.[1];
  // a count may be "unknown", but a body that is no FeatureCollection answers nothing
  if (n === undefined && !FEATURE_COLLECTION.test(t)) {
    const { host } = new URL(u);
    const report = serviceException(t);
    const message = report === undefined ? `no WFS feature collection from ${host}` : `${host}: ${report}`;
    return yield* new UpstreamError({ source: SOURCE, status: 200, reason: "refused", message, url: u });
  }
  return { request: u, ...(n !== undefined ? { totaal: Number(n) } : {}), rijen: [], laag: q.type, ...notesOf(q.notes) };
});

/** Properties a group scan reads: the group fields and the aggregated one. Undefined when every property is needed. */
function neededProperties(s: Spec): string | undefined {
  // geometry (geo, or a bbox filter) and plain rows need the full feature; a comma in a name can't be listed
  const by = groupBy(s);
  if (!by || s.geo || s.bbox) return undefined;
  const names = [...by, ...(s.agg?.veld ? [s.agg.veld] : [])];
  return names.some((n) => n.includes(",")) ? undefined : [...new Set(names)].join(",");
}

function pageUrl(q: WfsQuery, s: Spec, page: number, start: number | undefined, lean: boolean): string {
  const props = lean ? neededProperties(s) : undefined;
  return `${q.base}?${new URLSearchParams({
    ...q.common,
    outputFormat: q.format,
    count: String(page),
    ...(start === undefined ? {} : { startIndex: String(start) }),
    ...(props ? { propertyName: props } : {}),
    ...(s.geo ? { srsName: "EPSG:4326" } : {}),
  })}`;
}

/** Pages fetched at once after the first. */
const PAGE_CONCURRENCY = 3;

/** A feature without a usable id. */
function noId(f: Row): boolean {
  return f.id === undefined || f.id === null || f.id === "";
}

/** A page whose features were all seen before, by id, or by content when they carry none. */
function repeats(seen: Set<unknown>, got: readonly Row[]): boolean {
  const keys = got.map((f) => (noId(f) ? JSON.stringify(f) : f.id));
  const old = keys.length > 0 && keys.every((k) => seen.has(k));
  for (const k of keys) seen.add(k);
  return old;
}

/** Feed one page into the state; true when the scan ends there: the page was short, or held nothing new. */
function take(st: Paged, j: Page, page: number): boolean {
  st.matched ??= total(j);
  const got = j.features;
  if (repeats(st.seen, got)) {
    st.repeated = true;
    return true;
  }
  for (const f of got) st.feats.push(f);
  if (got.length >= page) return false;
  st.complete = true;
  return true;
}

/** numberMatched as a usable total (a server may omit it, or send -1 / a string for "unknown"). */
function total(j: Page): number | undefined {
  const n = j.numberMatched;
  return typeof n === "number" && Number.isInteger(n) && n >= 0 ? n : undefined;
}

/**
 * A 4xx, or a 200 that isn't JSON (an XML exception report), for a request that named properties: probably an unknown
 * one, which the unrestricted fetch reports properly. Never 429.
 */
function rejectedProperties(err: unknown): boolean {
  if (!(err instanceof UpstreamError) || err.status === 429) return false;
  return (err.status >= 400 && err.status < 500) || (err.status >= 200 && err.status < 300);
}

/**
 * The first page. A server that refuses `propertyName` (an unknown field name) gets the plain request instead, so a
 * wrong field ends in our "unknown field" hint with the field list; `lean` says which request was used.
 *
 * startIndex is sent when it is 0 too: GeoServer orders by primary key only when it is there, and a first page in
 * another order than the next ones repeats rows and misses others. A layer without a primary key refuses any startIndex
 * (several data.rivm.nl maps): its first page is asked without, and a next page fails.
 */
const firstPage = Effect.fn("overheid.firstPage")(function* (q: WfsQuery, s: Spec, page: number, from: number): Effect.fn.Return<{ j: Page; url: string; lean: boolean }, ToolFailure, Upstream> {
  const ask = (lean: boolean, start: number | undefined) => {
    const url = pageUrl(q, s, page, start, lean);
    return Effect.map(getFeatures(url), (j) => ({ j, url, lean }));
  };
  const fetch = (lean: boolean) => ask(lean, from).pipe(Effect.catchIf((e) => from === 0 && e instanceof UpstreamError && e.status === 400, () => ask(lean, undefined)));
  if (neededProperties(s) === undefined) return yield* fetch(false);
  const head = yield* fetch(true).pipe(Effect.catchIf(rejectedProperties, () => fetch(false)));
  const got = head.j.features;
  // more pages to come and no ids: only whole features tell a repeated page from the next one
  const more = got.length >= page || (total(head.j) ?? 0) > from + got.length;
  return head.lean && more && got.some(noId) ? yield* fetch(false) : head;
});

/** Most requests spent on a server with a low page cap. */
const MAX_PAGES = 100;

/**
 * The size to page by: the asked one, unless the first page is short while numberMatched says there is more, which is
 * a server with a lower page cap; then the rows it did give (when that takes at most MAX_PAGES requests; else the
 * answer is cut, with a note).
 */
function pageSize(j: Page, page: number, from: number, want: number): number {
  const got = j.features.length;
  const known = total(j);
  // a server that ignores count gives more than asked: step by what it gives, or pages overlap
  if (got > page) return got;
  if (got === 0 || got === page || known === undefined || from + got >= known) return page;
  return Math.ceil(Math.min(want, known - from) / got) <= MAX_PAGES ? got : page;
}

/** The pages after the first, `page` rows each. */
const fetchRest = Effect.fn("overheid.fetchRest")(function* (st: Paged, head: { j: Page; get: (start: number) => Effect.Effect<Page, ToolFailure, Upstream> }, page: number, from: number, want: number): Effect.fn.Return<void, ToolFailure, Upstream> {
  let next = from + page;
  const known = total(head.j);
  if (known !== undefined) {
    const rest = Math.max(0, Math.ceil((Math.min(want, known - from) - page) / page));
    const pages = yield* Effect.forEach(Array.from({ length: rest }, (_, i) => next + page * i), head.get, { concurrency: PAGE_CONCURRENCY });
    for (const j of pages) if (take(st, j, page)) return;
    next += page * rest;
  }
  // past the stated total some servers answer 4xx instead of an empty page
  const past = (start: number) => head.get(start).pipe(Effect.catchIf((e) => known !== undefined && start >= known && rejectedProperties(e), () => Effect.succeed<Page>({ features: [] })));
  for (; st.feats.length < want; next += page) if (take(st, yield* past(next), page)) return;
});

/**
 * Up to `want` features; a scan pages from the start and applies offset locally, otherwise the server skips via
 * startIndex. The first page runs alone (it tells how many there are, and how large a page the server gives); with a
 * stated total, the pages that total (capped by `want`) would fill run PAGE_CONCURRENCY at a time and are read in
 * order, so rows and their order equal the sequential scan's. A scan is complete only when a page comes back short:
 * if every page was full (the server understated its total), paging goes on sequentially.
 */
const fetchFeatures = Effect.fn("overheid.fetchFeatures")(function* (q: WfsQuery, s: Spec, scan: boolean, want: number): Effect.fn.Return<Paged & { lean: boolean }, ToolFailure, Upstream> {
  const asked = Math.min(PAGE, want);
  const from = scan ? 0 : (s.offset ?? 0);
  const head = yield* firstPage(q, s, asked, from);
  const st = { first: head.url, feats: [] as Row[], matched: undefined, complete: false, repeated: false, seen: new Set(), lean: head.lean } as Paged & { lean: boolean };
  const page = pageSize(head.j, asked, from, want);
  if (!take(st, head.j, page) && st.feats.length < want) {
    const get = (start: number) => getFeatures(pageUrl(q, s, page, start, head.lean));
    yield* fetchRest(st, { j: head.j, get }, page, from, want);
  }
  // a capped page size need not divide `want`, and a server may ignore count: both run past it
  if (st.feats.length > want) {
    st.feats.length = want;
    st.complete = false;
  }
  return st;
});

/**
 * A server may ignore an unknown propertyName and answer features without it: one full feature then gives the field
 * list, so a misspelled group or aggregate field is told apart.
 */
const fullFields = Effect.fn("overheid.wfsFullFields")(function* (q: WfsQuery, s: Spec, st: Paged & { lean: boolean }): Effect.fn.Return<string[] | undefined, ToolFailure, Upstream> {
  const names = st.lean ? (neededProperties(s)?.split(",") ?? []) : [];
  const missing = names.some((n) => n !== "id" && !st.feats.some((f) => Object.hasOwn((f.properties as Row | undefined) ?? {}, n)));
  if (!missing || !st.feats.length) return undefined;
  const j = yield* getFeatures(pageUrl(q, s, 1, undefined, false));
  const f = j.features[0];
  return f ? Object.keys(featureRow(f)) : undefined;
});

/** The scan's outcome for the finishing step: capped at `want`, or short of numberMatched. */
function outcome(st: Paged, s: Spec, scan: boolean, want: number): Pick<Fetched, "complete" | "capped" | "short"> {
  const from = scan ? 0 : (s.offset ?? 0);
  // the server stopped giving features before numberMatched was reached
  const ended = st.complete || st.repeated;
  const short = ended && (st.matched === undefined ? st.repeated : st.matched > from + st.feats.length);
  return { complete: ended && !short, capped: scan && !ended && st.feats.length >= want, short };
}

export const wfs = Effect.fn("overheid.wfs")(function* (endpoint: string, s: Spec): Effect.fn.Return<Result, ToolFailure, Upstream | Cache> {
  const base = endpoint.split("?")[0] as string;
  const q = wfsQuery(base, yield* wfsType(base, s.laag), s);
  if (s.count && !groupBy(s)) return yield* wfsCount(q);
  const scan = needsScan(s, []);
  const want = scan ? MAX_SCAN : s.limit;
  const st = yield* fetchFeatures(q, s, scan, want);
  const local: Spec = scan ? s : { ...s, offset: 0 };
  const velden = yield* fullFields(q, s, st);
  const fetched: Fetched = { request: st.first, feats: st.feats, laag: q.type, matched: st.matched, ...outcome(st, s, scan, want), ...(velden ? { velden } : {}) };
  const r = yield* fromPure(() => finish(fetched, local, []));
  if (q.notes.length) r.let = [...(r.let ?? []), ...q.notes];
  return r;
});

export const wfsSchema = Effect.fn("overheid.wfsSchema")(function* (endpoint: string, laag?: string): Effect.fn.Return<Row, ToolFailure, Upstream | Cache> {
  const base = endpoint.split("?")[0] as string;
  const { type, format } = yield* wfsType(base, laag);
  const u = `${base}?${new URLSearchParams({ ...getFeatureParams(type), outputFormat: format, count: "1" })}`;
  const j = yield* getFeatures(u);
  const props = j.features[0]?.properties ?? {};
  return { featuretype: type, velden: Object.entries(props).map(([k, v]) => ({ veld: k, voorbeeld: v ?? null })) };
});
