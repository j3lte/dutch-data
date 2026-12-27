/**
 * OGC WMS 1.3.0 and 1.1.1, for reading one layer at one point: the capabilities reduced to what that needs, the
 * GetFeatureInfo request and the reading of its JSON answer (MapServer and GeoServer). No hosts here: callers pass
 * their endpoint. The rule for a doubtful case is that no value is better than a wrong one.
 */
import { MAX_DEPTH, tooDeep } from "./depth.ts";
import { decode } from "./xml.ts";
import { localName } from "./xml-name.ts";
import { attributes, parseXml, type XmlNode } from "./xml-tree.ts";

export type WmsCrs = "EPSG:28992" | "CRS:84" | "EPSG:4326" | "EPSG:3857";

export interface WmsLayer {
  name: string;
  title: string;
  /** Whitespace collapsed, at most 600 characters. */
  abstract?: string;
  /** Inherited; false by default. */
  queryable: boolean;
  /** A group: the names of its first 30 named descendants. */
  children?: string[];
  /** A group: how many named descendants it has. */
  childCount?: number;
  /** The usable ones, in the order of `WmsCrs`; inherited and own. */
  crs: WmsCrs[];
  /** West, south, east, north in degrees; inherited unless the layer has its own. */
  extent?: [number, number, number, number];
  /** MinScaleDenominator (inherited): the server draws nothing below it. */
  minScale?: number;
  dimensions?: { name: string; default?: string }[];
}

export interface WmsService {
  version: "1.3.0" | "1.1.1";
  title: string;
  jsonFormat?: string;
  infoFormats: string[];
  layers: WmsLayer[];
}

/** RD metres and WGS84. */
export interface WmsPoint {
  x: number;
  y: number;
  lat: number;
  lon: number;
  /** Which pair the caller had: the other one comes from our formula, which is up to some 0.3 m off. */
  given: "rd" | "wgs84";
}

const CRS_ORDER: readonly WmsCrs[] = ["EPSG:28992", "CRS:84", "EPSG:4326", "EPSG:3857"];
const USABLE_CRS: ReadonlySet<string> = new Set(CRS_ORDER);
/** Which CRS to ask in: the one the point was given in first, so that the server does any conversion. */
const PREFERENCE: Record<WmsPoint["given"], readonly WmsCrs[]> = {
  rd: CRS_ORDER,
  wgs84: ["CRS:84", "EPSG:4326", "EPSG:28992", "EPSG:3857"],
};
const ABSTRACT_CHARS = 600;
const MESSAGE_CHARS = 300;
const CODE_CHARS = 100;
const TEXT_CHARS = 300;
const DIMENSION_CHARS = 100;
const MAX_LAYERS = 5_000;
const MAX_CHILDREN = 30;
const MAX_DIMENSIONS = 10;
const MAX_FORMATS = 50;
const EXTENT_MARGIN_DEG = 0.01;
const WS_RE = /\s+/g;

/** The pixel size (mm) a WMS scale denominator is about. */
const PIXEL_MM_M = 0.00028;
const WIDTH = 101;
const CENTRE = 50;
const DEGREE_WIDTH = 201;
const MICRO = 1e6;
/** A server takes what lies within a few pixels of the point, so the pixel is kept small: MapServer reaches 3. */
const PIXEL_M = 0.001;
/** Room for a server that counts at 72 dpi (0.353 mm a pixel) instead of 0.28 mm. */
const MINSCALE_MARGIN = 1.3;
const FEATURE_COUNT = 50;
export const CUT_RASTER = "more raster cells at this point than the server returns at this layer's scale: no single value";
const M_PER_DEGREE = 111_320;
const MERCATOR_R = 6_378_137;
const RAD = Math.PI / 180;

// ---------------------------------------------------------------------------------------------------------- URLs

// maxfeatures: a preview's limit for its drawing, which GeoServer applies to GetFeatureInfo too; we set feature_count
const OGC_PARAMS = new Set("service version request layers query_layers styles crs srs bbox width height format transparent info_format i j x y feature_count exceptions buffer maxfeatures".split(" "));
/** Kept parameters that change what the server answers; `dim_*` too. */
const ANSWER_PARAMS = new Set("time elevation cql_filter filter featureid viewparams sld sld_body env layerdefs propertyname featureversion".split(" "));

function paramName(pair: string): string {
  const eq = pair.indexOf("=");
  const raw = eq < 0 ? pair : pair.slice(0, eq);
  try {
    return decodeURIComponent(raw).toLowerCase();
  } catch {
    return raw.toLowerCase();
  }
}

function urlParts(endpoint: string): { path: string; pairs: string[] } {
  const url = endpoint.split("#", 1)[0] as string;
  const q = url.indexOf("?");
  if (q < 0) return { path: url, pairs: [] };
  return { path: url.slice(0, q), pairs: url.slice(q + 1).split("&").filter((p) => p !== "") };
}

/** The endpoint without the OGC parameters and the fragment; others (`map=`) stay as written. */
export function wmsBase(endpoint: string): string {
  const { path, pairs } = urlParts(endpoint);
  const kept = pairs.filter((p) => !OGC_PARAMS.has(paramName(p)));
  return kept.length ? `${path}?${kept.join("&")}` : path;
}

/** The names (lower case) of the endpoint's parameters that are kept and change the answer. */
export function answerParams(endpoint: string): string[] {
  return urlParts(endpoint)
    .pairs.map(paramName)
    .filter((n) => ANSWER_PARAMS.has(n) || n.startsWith("dim_"));
}

function withParams(endpoint: string, params: readonly (readonly [string, string])[]): string {
  const base = wmsBase(endpoint);
  const query = params.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
  return `${base}${base.includes("?") ? "&" : "?"}${query}`;
}

export function capabilitiesUrl(endpoint: string): string {
  return withParams(endpoint, [["service", "WMS"], ["version", "1.3.0"], ["request", "GetCapabilities"]]);
}

// -------------------------------------------------------------------------------------------------- capabilities

interface Reader {
  /** The namespace prefix of the root element ("" or "wms:"), which the elements of the document share. */
  prefix: string;
  version: WmsService["version"];
  layers: WmsLayer[];
  /** Named layers seen, those left out of `layers` included. */
  named: number;
}

function all(r: Reader, node: XmlNode, name: string): XmlNode[] {
  const want = `${r.prefix}${name}`;
  return node.children.filter((c) => c.name === want);
}

function child(r: Reader, node: XmlNode | undefined, name: string): XmlNode | undefined {
  const want = `${r.prefix}${name}`;
  return node?.children.find((c) => c.name === want);
}

function textOf(r: Reader, node: XmlNode | undefined, name: string): string {
  return (child(r, node, name)?.text ?? "").replace(WS_RE, " ").trim();
}

/** What a layer passes on to the layers it holds. */
interface Inherited {
  queryable: boolean;
  crs: ReadonlySet<string>;
  extent?: WmsLayer["extent"];
  minScale?: number;
  dimensions: ReadonlyMap<string, string | undefined>;
}

function ownCrs(r: Reader, node: XmlNode, from: ReadonlySet<string>): ReadonlySet<string> {
  const own = [...all(r, node, "CRS"), ...all(r, node, "SRS")];
  if (!own.length) return from;
  const out = new Set(from);
  for (const e of own) {
    for (const code of e.text.toUpperCase().split(WS_RE)) if (USABLE_CRS.has(code)) out.add(code);
  }
  return out;
}

function validExtent(e: number[]): WmsLayer["extent"] {
  const [w, s, east, n] = e as [number, number, number, number];
  return e.every(Number.isFinite) && w < east && s < n ? [w, s, east, n] : undefined;
}

const GEOGRAPHIC = ["westBoundLongitude", "southBoundLatitude", "eastBoundLongitude", "northBoundLatitude"] as const;
const LAT_LON = ["minx", "miny", "maxx", "maxy"] as const;

function ownExtent(r: Reader, node: XmlNode): WmsLayer["extent"] {
  const geo = child(r, node, "EX_GeographicBoundingBox");
  if (geo) return validExtent(GEOGRAPHIC.map((k) => Number.parseFloat(textOf(r, geo, k))));
  const box = child(r, node, "LatLonBoundingBox");
  if (!box) return undefined;
  const a = attributes(box.open);
  return validExtent(LAT_LON.map((k) => Number.parseFloat(a.get(k) ?? "")));
}

/** 1.3.0 states the denominator; 1.1.1's ScaleHint is the diagonal of a pixel in metres. */
function ownMinScale(r: Reader, node: XmlNode): number | undefined {
  const stated = Number.parseFloat(textOf(r, node, "MinScaleDenominator"));
  if (Number.isFinite(stated)) return stated;
  const hint = child(r, node, "ScaleHint");
  const min = Number.parseFloat(hint ? (attributes(hint.open).get("min") ?? "") : "");
  return Number.isFinite(min) ? min / Math.SQRT2 / PIXEL_MM_M : undefined;
}

/** 1.3.0 `<Dimension name default>`; 1.1.1 puts the default on a sibling `<Extent name default>`. */
function ownDimensions(r: Reader, node: XmlNode, from: Inherited["dimensions"]): Inherited["dimensions"] {
  const own = [...all(r, node, "Dimension"), ...all(r, node, "Extent")];
  if (!own.length) return from;
  const out = new Map(from);
  for (const e of own) {
    const a = attributes(e.open);
    const name = a.get("name")?.slice(0, DIMENSION_CHARS);
    if (!name || (!out.has(name) && out.size >= MAX_DIMENSIONS)) continue;
    out.set(name, a.get("default")?.slice(0, DIMENSION_CHARS) ?? out.get(name));
  }
  return out;
}

function ownQueryable(node: XmlNode, from: boolean): boolean {
  const v = attributes(node.open).get("queryable");
  return v === undefined ? from : v === "1" || v === "true";
}

function inherit(r: Reader, node: XmlNode, from: Inherited): Inherited {
  const extent = ownExtent(r, node) ?? from.extent;
  const minScale = ownMinScale(r, node) ?? from.minScale;
  return {
    queryable: ownQueryable(node, from.queryable),
    crs: ownCrs(r, node, from.crs),
    ...(extent ? { extent } : {}),
    ...(minScale === undefined ? {} : { minScale }),
    dimensions: ownDimensions(r, node, from.dimensions),
  };
}

/** A title or abstract: some services (PDOK's AHN) escape these twice. Never for a name. */
function proseOf(r: Reader, node: XmlNode | undefined, name: string): string {
  return decode(child(r, node, name)?.text ?? "").replace(WS_RE, " ").trim();
}

function toLayer(r: Reader, node: XmlNode, name: string, h: Inherited): WmsLayer {
  const abstract = proseOf(r, node, "Abstract").slice(0, ABSTRACT_CHARS).toWellFormed();
  const dimensions = [...h.dimensions].map(([n, d]) => (d === undefined ? { name: n } : { name: n, default: d }));
  return {
    name,
    title: proseOf(r, node, "Title").slice(0, TEXT_CHARS).toWellFormed(),
    ...(abstract ? { abstract } : {}),
    queryable: h.queryable,
    crs: CRS_ORDER.filter((c) => h.crs.has(c) && !(c === "CRS:84" && r.version === "1.1.1")),
    ...(h.extent ? { extent: h.extent } : {}),
    ...(h.minScale ? { minScale: h.minScale } : {}),
    ...(dimensions.length ? { dimensions } : {}),
  };
}

/** A name is asked for as it is written, so one that is too long or was not decoded is left out, never changed. */
function usableName(name: string): boolean {
  return name !== "" && name.length <= TEXT_CHARS && name.isWellFormed() && !name.includes("\ufffd");
}

/** Adds the named layers of `node` and below to `r.layers`, in document order. A nameless layer only passes on. */
function readLayer(r: Reader, node: XmlNode, from: Inherited): void {
  const h = inherit(r, node, from);
  const name = (child(r, node, "Name")?.text ?? "").trim();
  if (name) r.named++;
  const layer = usableName(name) && r.layers.length < MAX_LAYERS ? toLayer(r, node, name, h) : undefined;
  if (layer) r.layers.push(layer);
  const first = r.layers.length;
  const before = r.named;
  for (const sub of all(r, node, "Layer")) readLayer(r, sub, h);
  if (!layer || r.named === before) return;
  layer.childCount = r.named - before;
  layer.children = r.layers.slice(first, first + MAX_CHILDREN).map((l) => l.name);
}

const ROOTS: ReadonlyMap<string, WmsService["version"]> = new Map([
  ["WMS_Capabilities", "1.3.0"],
  ["WMT_MS_Capabilities", "1.1.1"],
]);

const JSON_FORMATS = ["application/json", "application/geojson", "application/geo+json"];

/** The JSON format to ask for; never JSONP. */
function jsonFormat(formats: readonly string[]): string | undefined {
  const exact = JSON_FORMATS.find((f) => formats.includes(f));
  return exact ?? formats.find((f) => f.includes("json") && !f.includes("jsonp") && f !== "text/javascript");
}

/** undefined: not a whole WMS capabilities document. */
export function parseCapabilities(xml: string): WmsService | undefined {
  const root = parseXml(xml);
  const version = root ? ROOTS.get(localName(root.name)) : undefined;
  if (!root || !version) return undefined;
  const r: Reader = { prefix: root.name.slice(0, root.name.indexOf(":") + 1), version, layers: [], named: 0 };
  const capability = child(r, root, "Capability");
  const info = child(r, child(r, capability, "Request"), "GetFeatureInfo");
  const infoFormats = info ? all(r, info, "Format").slice(0, MAX_FORMATS).map((f) => f.text.trim().slice(0, TEXT_CHARS)) : [];
  const start: Inherited = { queryable: false, crs: new Set(), dimensions: new Map() };
  for (const node of capability ? all(r, capability, "Layer") : []) readLayer(r, node, start);
  const json = jsonFormat(infoFormats);
  return { version, title: proseOf(r, child(r, root, "Service"), "Title").slice(0, TEXT_CHARS).toWellFormed(), ...(json ? { jsonFormat: json } : {}), infoFormats, layers: r.layers };
}

/** The first `ServiceException` (WMS) or `Exception` (OWS) of a report: code and text. */
function exceptionOf(root: XmlNode): { code: string | undefined; text: string } | undefined {
  const report = localName(root.name);
  if (report === "ServiceExceptionReport") {
    const e = root.children.find((c) => localName(c.name) === "ServiceException");
    return { code: e && attributes(e.open).get("code"), text: e?.text ?? "" };
  }
  if (report !== "ExceptionReport") return undefined;
  const e = root.children.find((c) => localName(c.name) === "Exception");
  return { code: e && attributes(e.open).get("exceptionCode"), text: e?.children.find((c) => localName(c.name) === "ExceptionText")?.text ?? "" };
}

/** "LayerNotDefined: message" of an XML exception report; undefined for any other body. */
export function serviceException(body: string): string | undefined {
  const root = parseXml(body);
  const e = root && exceptionOf(root);
  if (!e) return undefined;
  const text = e.text.replace(WS_RE, " ").trim().slice(0, MESSAGE_CHARS);
  return [e.code?.slice(0, CODE_CHARS), text].filter(Boolean).join(": ") || "a service exception without a message";
}

// ------------------------------------------------------------------------------------------------- layer, request

function only(layers: readonly WmsLayer[]): WmsLayer | undefined {
  return layers.length === 1 ? layers[0] : undefined;
}

/**
 * The layer asked for: exact, then ignoring case, then ignoring a workspace prefix that one of the two lacks ("ank:x"
 * is "x", not "other:x"). Every looser step must find exactly one.
 */
export function findLayer(service: WmsService, name: string): WmsLayer | undefined {
  const exact = service.layers.find((l) => l.name === name);
  if (exact) return exact;
  const lower = name.toLowerCase();
  const folded = service.layers.filter((l) => l.name.toLowerCase() === lower);
  if (folded.length) return only(folded);
  const prefixed = lower.includes(":");
  // one prefix at most: "a:b:c" is not "c"
  const short = (n: string): string | undefined => (n.indexOf(":") === n.lastIndexOf(":") ? localName(n) : undefined);
  const local = short(lower);
  return only(service.layers.filter((l) => l.name.includes(":") !== prefixed && local !== undefined && short(l.name.toLowerCase()) === local));
}

/** With a margin of 0.01 degree; true without a usable extent. */
export function insideExtent(layer: WmsLayer, p: WmsPoint): boolean {
  if (!layer.extent) return true;
  const [w, s, e, n] = layer.extent;
  const m = EXTENT_MARGIN_DEG;
  return p.lon >= w - m && p.lon <= e + m && p.lat >= s - m && p.lat <= n + m;
}

export interface WmsRequest {
  url: string;
  crs: WmsCrs;
  /** The point in the request's CRS, in x,y (lon,lat) order. */
  at: [number, number];
  pixelM: number;
  /** How far from the point, in metres, the server may have looked. */
  reachM: number;
}

/** MapServer takes what lies within 3 pixels of the pixel asked about, counted in the CRS's units. */
const SEARCH_PIXELS = 3;

interface Frame {
  at: [number, number];
  /** West, south, east, north. */
  box: [number, number, number, number];
  /** Of the square image, in pixels. */
  width: number;
  /** Column and row asked about. */
  pixel: [number, number];
  /** The larger side of a pixel on the ground. */
  pixelM: number;
  reachM: number;
}

/** A box in metres that has `at` as the centre of pixel (50, 50); `step` is a pixel in the CRS's units. */
function metres(at: [number, number], step: number, pixelM: number): Frame {
  const half = (WIDTH / 2) * step;
  const [x, y] = at;
  const box = [x - half, y - half, x + half, y + half].map((v) => Number(v.toFixed(4))) as Frame["box"];
  // the point is the pixel's centre; `pixelM` is a pixel on the ground in 3857 too, where `step` is 1/cos(lat) longer
  return { at, box, width: WIDTH, pixel: [CENTRE, CENTRE], pixelM, reachM: SEARCH_PIXELS * pixelM };
}

/**
 * One axis of a degree box. MapServer reads BBOX with 6 decimals, so the edges sit on whole micro-degrees, counted as
 * integers; `index` is the pixel that holds `v`, from the low edge, and `size` a pixel in degrees.
 */
function axis(v: number, step: number): { from: number; to: number; index: number; size: number } {
  const span = Math.max(2, Math.ceil(DEGREE_WIDTH * step * MICRO));
  const from = Math.round(v * MICRO - span / 2);
  const index = Math.floor(((v * MICRO - from) / span) * DEGREE_WIDTH);
  return { from: from / MICRO, to: (from + span) / MICRO, index: Math.min(DEGREE_WIDTH - 1, Math.max(0, index)), size: span / DEGREE_WIDTH / MICRO };
}

function degrees(p: WmsPoint, m: number): Frame {
  const lonM = M_PER_DEGREE * Math.cos(p.lat * RAD);
  const x = axis(p.lon, m / lonM);
  const y = axis(p.lat, m / M_PER_DEGREE);
  const pixelM = Math.max(x.size * lonM, y.size * M_PER_DEGREE);
  // the search radius is in degrees, so north-south it reaches further on the ground; the point is up to half a pixel off
  const reachM = SEARCH_PIXELS * Math.max(x.size, y.size) * M_PER_DEGREE + pixelM / 2;
  return { at: [p.lon, p.lat], box: [x.from, y.from, x.to, y.to], width: DEGREE_WIDTH, pixel: [x.index, DEGREE_WIDTH - 1 - y.index], pixelM, reachM };
}

const FRAMES: Record<WmsCrs, (p: WmsPoint, m: number) => Frame> = {
  "EPSG:28992": (p, m) => metres([p.x, p.y], m, m),
  "CRS:84": degrees,
  "EPSG:4326": degrees,
  "EPSG:3857": (p, m) => metres([MERCATOR_R * p.lon * RAD, MERCATOR_R * Math.log(Math.tan(Math.PI / 4 + (p.lat * RAD) / 2))], m / Math.cos(p.lat * RAD), m),
};

/** Latitude first for EPSG:4326 in 1.3.0. */
function bbox([w, s, e, n]: Frame["box"], latFirst: boolean): string {
  return (latFirst ? [s, w, n, e] : [w, s, e, n]).join(",");
}

function pixelFor(layer: WmsLayer): number {
  return Math.max(PIXEL_M, (layer.minScale ?? 0) * MINSCALE_MARGIN * PIXEL_MM_M);
}

/** undefined: no usable CRS or no JSON. */
export function featureInfoRequest(endpoint: string, service: WmsService, layer: WmsLayer, p: WmsPoint): WmsRequest | undefined {
  const old = service.version === "1.1.1";
  const crs = PREFERENCE[p.given].find((c) => layer.crs.includes(c) && !(old && c === "CRS:84"));
  if (!crs || !service.jsonFormat) return undefined;
  const { at, box, width, pixel, pixelM, reachM } = FRAMES[crs](p, pixelFor(layer));
  const url = withParams(endpoint, [
    ["service", "WMS"],
    ["version", service.version],
    ["request", "GetFeatureInfo"],
    ["layers", layer.name],
    ["query_layers", layer.name],
    ["styles", ""],
    [old ? "srs" : "crs", crs],
    ["bbox", bbox(box, crs === "EPSG:4326" && !old)],
    ["width", String(width)],
    ["height", String(width)],
    ["format", "image/png"],
    ["info_format", service.jsonFormat],
    ["feature_count", String(FEATURE_COUNT)],
    [old ? "x" : "i", String(pixel[0])],
    [old ? "y" : "j", String(pixel[1])],
  ]);
  return { url, crs, at, pixelM, reachM };
}

// ------------------------------------------------------------------------------------------------------- answer

export interface WmsBand {
  name: string;
  value: number | string | null;
  raw: number | string | null;
  status: "value" | "nodata" | "doubtful";
}

export type WmsReading =
  | { kind: "empty" }
  | { kind: "raster"; bands: WmsBand[]; label?: string; cell?: [number, number]; neighbours?: { cells: number; min: number; max: number } }
  | { kind: "features"; features: Record<string, unknown>[]; total: number; noData: string[] };

export type WmsAnswer = { ok: true; reading: WmsReading; cut: boolean } | { ok: false; reason: string };

type Props = Record<string, unknown>;

interface Feature {
  id?: unknown;
  geometry?: unknown;
  properties: Props;
}

const NODATA_EXACT = new Set([-32768, -32767, -2147483648, 2147483647, 4294967295]);
const HUGE = 1e20;
/** ArcGIS names a raster's value "Stretch.Pixel Value", "Classify.Pixel Value", … */
const PIXEL_KEY = /(^|\.)pixel value$/i;
const DOUBTFUL = new Set([255, -127, -128, -99, -999, 9999, 65535, 32767, 99999, 999999, -999999]);
const NUMERIC_RE = /^\s*[+-]?(\d+(\.\d*)?|\.\d+)(e[+-]?\d+)?\s*$/i;
/** How a number that is none is written: GeoServer puts NaN and Infinity in strings. */
const NOT_A_NUMBER = new Set(["", "nan", "-nan", "inf", "-inf", "infinity", "-infinity", "null", "nodata"]);

/** A number that stands for "no data" whatever the layer: huge, -9999(.x), -99999(.x)..-99990 and the type limits. */
function isNoData(v: number): boolean {
  if (!(Math.abs(v) < HUGE)) return true;
  if (v <= -9999 && v > -10_000) return true;
  if (v > -100_000 && v <= -99_990) return true;
  return NODATA_EXACT.has(v);
}

/** The number a value stands for, or undefined when it is not numeric. */
function numberOf(v: unknown): number | undefined {
  if (typeof v === "number") return v;
  return typeof v === "string" && NUMERIC_RE.test(v) ? Number(v) : undefined;
}

function missing(v: unknown): boolean {
  return v === null || (typeof v === "string" && NOT_A_NUMBER.has(v.trim().toLowerCase()));
}

function band(name: string, raw: unknown, single: boolean): WmsBand {
  const n = numberOf(raw);
  const kept = n ?? (typeof raw === "string" ? raw : null);
  if (missing(raw) || (n !== undefined && isNoData(n))) return { name, value: null, raw: kept, status: "nodata" };
  // text in a raster is not understood: better no value than a marker passed off as one
  if (n === undefined || (single && DOUBTFUL.has(n))) return { name, value: null, raw: kept, status: "doubtful" };
  return { name, value: n, raw: n, status: "value" };
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function toFeature(f: unknown): Feature {
  if (!isObject(f)) return { properties: {} };
  return { id: f.id, geometry: f.geometry, properties: isObject(f.properties) ? f.properties : {} };
}

function noGeometry(f: Feature): boolean {
  return f.geometry === null || f.geometry === undefined;
}

/** ArcGIS's raster answer: no geometry and a pixel value, as a string. */
function isArcGisRaster(f: Feature): boolean {
  const entries = Object.entries(f.properties);
  return noGeometry(f) && entries.some(([k]) => PIXEL_KEY.test(k)) && entries.some(([, v]) => v !== "Null");
}

function isGridValue(v: unknown): boolean {
  return typeof v === "number" || missing(v);
}

/** GeoServer's raster answer: no id, no geometry and nothing but numbers. */
function isGeoServerRaster(f: Feature): boolean {
  const values = Object.values(f.properties);
  return f.id === "" && noGeometry(f) && values.length > 0 && values.every(isGridValue);
}

function refused(reason: string): WmsAnswer {
  return { ok: false, reason };
}

function answer(reading: WmsReading, count: number): WmsAnswer {
  return { ok: true, reading, cut: count >= FEATURE_COUNT };
}

/**
 * A raster answer without positions: its properties, which every feature must agree on. Such a server (GeoServer,
 * ArcGIS) reads the pixel's centre, at most half a pixel from the point.
 */
function flatRaster(features: readonly Feature[], isBand: (key: string) => boolean): WmsAnswer {
  const distinct = new Set(features.map((f) => JSON.stringify(f.properties)));
  if (distinct.size > 1) return refused("different values for the same point");
  const entries = Object.entries((features[0] as Feature).properties);
  const values = entries.filter(([k]) => isBand(k));
  const label = entries.find(([k, v]) => !isBand(k) && typeof v === "string" && numberOf(v) === undefined && !missing(v))?.[1] as string | undefined;
  const bands = values.map(([name, v]) => band(name, v, values.length === 1));
  return answer({ kind: "raster", bands, ...(label ? { label: label.slice(0, TEXT_CHARS) } : {}) }, features.length);
}

interface Cell {
  values: string;
  label?: string;
  centre?: [number, number];
}

function centreOf(geometry: unknown): [number, number] | undefined {
  if (!isObject(geometry) || geometry.type !== "Point" || !Array.isArray(geometry.coordinates)) return undefined;
  const [x, y] = geometry.coordinates as unknown[];
  return typeof x === "number" && typeof y === "number" ? [x, y] : undefined;
}

/** The distinct cells, or why they can't be told apart. */
function cellsOf(features: readonly Feature[]): Cell[] | string {
  const cells = new Map<string, Cell>();
  for (const f of features) {
    const values = String(f.properties.value_list);
    const centre = centreOf(f.geometry);
    // without a centre only the values tell two cells apart
    const key = centre ? centre.join(",") : `?${values}`;
    const seen = cells.get(key);
    if (seen && seen.values !== values) return "different values for one raster cell";
    const label = f.properties.class;
    cells.set(key, { values, ...(centre ? { centre } : {}), ...(typeof label === "string" && label ? { label } : {}) });
  }
  return [...cells.values()];
}

/** Metres east and north from the request's point to a position in the request's CRS. */
function offset(req: WmsRequest, x: number, y: number): [number, number] {
  const [ax, ay] = req.at;
  if (req.crs === "EPSG:28992") return [x - ax, y - ay];
  if (req.crs === "EPSG:3857") {
    const k = Math.cos(2 * Math.atan(Math.exp(ay / MERCATOR_R)) - Math.PI / 2);
    return [(x - ax) * k, (y - ay) * k];
  }
  return [(x - ax) * M_PER_DEGREE * Math.cos(ay * RAD), (y - ay) * M_PER_DEGREE];
}

interface Placed {
  cell: Cell;
  east: number;
  north: number;
  m: number;
}

/** A cell centre's offset from the point: a server may answer a degree CRS in either axis order. */
function place(req: WmsRequest, cell: Cell, centre: [number, number]): Placed {
  const [a, b] = centre;
  let [east, north] = offset(req, a, b);
  if (req.crs === "EPSG:4326" || req.crs === "CRS:84") {
    const [e, n] = offset(req, b, a);
    if (Math.hypot(e, n) < Math.hypot(east, north)) [east, north] = [e, n];
  }
  return { cell, east, north, m: Math.hypot(east, north) };
}

/** Further than this a centre is not in the request's CRS. */
const MAX_CELL_M = 100_000;
const SAME_M = 0.001;
/** Room around half a cell: a CRS other than RD shows the grid turned by up to some 2 degrees, or scaled a little. */
const CELL_SLACK = 0.06;

/** The least value over `min` among those of every pair; `cells` is at most the feature count. */
function smallestGap(cells: readonly Placed[], gap: (a: Placed, b: Placed) => number, min: number): number | undefined {
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < cells.length; i++) {
    for (let j = i + 1; j < cells.length; j++) {
      const g = gap(cells[i] as Placed, cells[j] as Placed);
      if (g > min && g < best) best = g;
    }
  }
  return Number.isFinite(best) ? best : undefined;
}

/**
 * Whether the point lies in `best`, with the cell size per axis read from how far apart the centres are. An axis on
 * which they don't differ has an unknown size, which rules nothing out: cells need not be square. A server leaves
 * cells without data out, so the nearest centre can be a neighbour's.
 */
function holds(cells: readonly Placed[], best: Placed): boolean {
  const spacing = smallestGap(cells, (a, b) => Math.hypot(a.east - b.east, a.north - b.north), SAME_M);
  if (spacing === undefined) return true;
  const x = smallestGap(cells, (a, b) => Math.abs(a.east - b.east), spacing / 2);
  const y = smallestGap(cells, (a, b) => Math.abs(a.north - b.north), spacing / 2);
  const within = (off: number, size: number | undefined): boolean => size === undefined || Math.abs(off) <= (size / 2) * (1 + CELL_SLACK) + SAME_M;
  return within(best.east, x) && within(best.north, y);
}

const NO_POSITION = "raster cells without a usable position";

/**
 * The cell that holds the point: the nearest centre; of equally near ones (the point is on an edge) the one with the
 * largest x, then the smallest y, as a raster cell runs from its left edge up to and including its top edge. null:
 * the point's own cell is not among them. A string: why there is no telling.
 */
function pickCell(req: WmsRequest, cells: readonly Cell[]): Cell | string | null {
  const placed: Placed[] = [];
  for (const cell of cells) if (cell.centre) placed.push(place(req, cell, cell.centre));
  const min = placed.reduce((low, p) => Math.min(low, p.m), Number.POSITIVE_INFINITY);
  if (placed.length && !(min <= MAX_CELL_M)) return NO_POSITION;
  if (cells.length === 1) return cells[0] as Cell;
  if (placed.length !== cells.length) return NO_POSITION;
  const near = placed.filter((p) => p.m <= min + SAME_M).sort((a, b) => b.east - a.east || a.north - b.north);
  const best = near[0] as Placed;
  return holds(placed, best) ? best.cell : null;
}

function bandsOf(values: string): WmsBand[] {
  const parts = values.split(",");
  if (parts.length === 1) return [band("value_list", values, true)];
  return parts.map((v, i) => band(`band${i + 1}`, v.trim(), false));
}

/** The range of the first band over the cells that have a value. */
function neighbours(cells: readonly Cell[]): { cells: number; min: number; max: number } | undefined {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const c of cells) {
    const v = bandsOf(c.values)[0]?.value;
    if (typeof v !== "number") continue;
    min = Math.min(min, v);
    max = Math.max(max, v);
  }
  return cells.length > 1 && min <= max ? { cells: cells.length, min, max } : undefined;
}

function mapServerRaster(features: readonly Feature[], req: WmsRequest): WmsAnswer {
  // a cut answer may lack the point's own cell, which would read as no data
  if (features.length >= FEATURE_COUNT) return refused(CUT_RASTER);
  const cells = cellsOf(features);
  if (typeof cells === "string") return refused(cells);
  const cell = pickCell(req, cells);
  if (typeof cell === "string") return refused(cell);
  if (cell === null) return answer({ kind: "empty" }, features.length);
  const around = neighbours(cells);
  const reading: WmsReading = {
    kind: "raster",
    bands: bandsOf(cell.values),
    ...(cell.label ? { label: cell.label } : {}),
    ...(cell.centre && req.crs === "EPSG:28992" ? { cell: cell.centre } : {}),
    ...(around ? { neighbours: around } : {}),
  };
  return answer(reading, features.length);
}

function isGeometry(v: unknown): boolean {
  return isObject(v) && typeof v.type === "string" && (Array.isArray(v.coordinates) || Array.isArray(v.geometries));
}

/** As `isNoData`, but a string without a decimal point is not judged by its size: "25E31" and long ids are codes. */
function noDataAttribute(v: unknown): boolean {
  const n = numberOf(v);
  if (n === undefined) return false;
  if (typeof v === "string" && !v.includes(".") && Math.abs(n) >= HUGE) return false;
  return isNoData(n);
}

/** `Object.fromEntries`: a key such as `__proto__` stays an ordinary one. */
function attributesOf(props: Props, noData: Set<string>): Props {
  const entries: [string, unknown][] = [];
  for (const [k, v] of Object.entries(props)) {
    if (isGeometry(v)) continue;
    const none = noDataAttribute(v);
    if (none) noData.add(k);
    entries.push([k, none ? null : v]);
  }
  return Object.fromEntries(entries);
}

function vector(features: readonly Feature[]): WmsAnswer {
  const noData = new Set<string>();
  const rows = features.map((f) => attributesOf(f.properties, noData));
  return answer({ kind: "features", features: rows, total: rows.length, noData: [...noData].sort() }, features.length);
}

/** Why a body that is not JSON came back. */
function notJson(body: string): string {
  if (!body.trimStart().startsWith("<")) return "text that is not JSON";
  const report = serviceException(body);
  if (report) return report;
  return /<html[\s>]/i.test(body.slice(0, 1000)) ? "an HTML page" : "text that is not JSON";
}

/** What an answer says went wrong: an `error` or the first of `exceptions`. */
function serverError(json: Record<string, unknown>): string | undefined {
  const e: unknown = json.error || (Array.isArray(json.exceptions) ? json.exceptions[0] : json.exceptions);
  if (!e) return undefined;
  const text = isObject(e) ? (e.message ?? e.text ?? e.code) : e;
  return (typeof text === "string" && text.slice(0, MESSAGE_CHARS)) || "an error in the answer";
}

function featureList(body: string): unknown[] | string {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return notJson(body);
  }
  // attributes are stringified before the result is formatted
  if (tooDeep(json)) return `JSON nested very deeply (over ${MAX_DEPTH} levels)`;
  if (!isObject(json)) return "JSON without features";
  return serverError(json) ?? (Array.isArray(json.features) ? json.features : "JSON without features");
}

export function parseFeatureInfo(body: string, req: WmsRequest): WmsAnswer {
  const list = featureList(body);
  if (typeof list === "string") return refused(list);
  const features = list.map(toFeature);
  if (!features.length) return answer({ kind: "empty" }, 0);
  if (features.every(isArcGisRaster)) return flatRaster(features, (k) => PIXEL_KEY.test(k));
  if (features.every(isGeoServerRaster)) return flatRaster(features, () => true);
  if (features.every((f) => "value_list" in f.properties)) return mapServerRaster(features, req);
  return vector(features);
}
