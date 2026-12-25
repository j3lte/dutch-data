/**
 * How is a catalog dataset accessed, and does a sibling source (cbs_*, politie_*, tk_*, rechtspraak_* tools)
 * already wrap it? Pure: works on a CKAN record (package_search hit with `res_url`/`res_format`, or package_show
 * with `resources`). Each regex runs over the record's handful of URLs once.
 */
import { RDW_TOOLS_BY_ID } from "../rdw/datasets.ts";
import type { PdokApi } from "./pdok-index.ts";
import { sameData } from "./pdok-match.ts";
import { fmt } from "./text.ts";

export interface CkanResource {
  name?: string;
  format?: string;
  url?: string;
  description?: string;
  size?: string | number | null;
}

/** The DCAT-AP-DONL fields this source reads from a CKAN package. */
export interface CkanPackage {
  name: string;
  title?: string;
  identifier?: string;
  organization?: string | { name?: string } | null;
  authority?: string;
  publisher?: string;
  res_format?: string[];
  res_url?: string[];
  resources?: CkanResource[];
  theme?: string[];
  modified?: string;
  metadata_modified?: string;
  frequency?: string;
  high_value?: boolean | string;
  access_rights?: string;
  dataset_status?: string;
  license_id?: string;
  notes?: string;
  basis_register?: string;
  source_catalog?: string;
  contact_point_name?: string;
  contact_point_email?: string;
}

/** Access route. Same key set for every dataset (null when absent). */
export interface Toegang {
  /** cbs-odata | politie-odata | odata | tweede-kamer | rechtspraak | luchtmeetnet | tenderned | bekendmakingen | raad | rijksfin | bro | ogc-api | wfs | wms | wcs | atom | socrata | arcgis | sparql | download | webpagina | onbekend | vervallen (only services that no longer exist) */
  type: string;
  /** What to call: API base or the best download URL. */
  endpoint: string | null;
  /** StatLine table id or RDW 4x4 id. */
  tabel: string | null;
  /** Sibling skill + tools that cover it. */
  skill: string | null;
}

const CBS_TABLE = /(opendata|dataderden)\.cbs\.nl\/OData(?:Api|Feed)\/OData\/([0-9A-Za-z]+)/;
const POLITIE_AUTHORITY = /Politie$/i;
const POLITIE_VIEWER = /data\.politie\.nl/;
const TK_AUTHORITY = /Tweede_Kamer/i;
const TK_HOST = /tweedekamer\.nl/;
const TK_ODATA = /gegevensmagazijn\.tweedekamer\.nl/;
const RS_AUTHORITY = /raadvoorderechtspraak/i;
const RS_HOST = /(?:data|uitspraken)\.rechtspraak\.nl|rechtspraak\.nl\/uitspraken\/open-data/i;
const RDW = /opendata\.rdw\.nl\/(?:api\/(?:v3\/)?views|resource)\/([a-z0-9]{4}-[a-z0-9]{4})/i;
const LUCHT_HOST = /(?:api|iq)\.luchtmeetnet\.nl/i;
/** TenderNed's JSON API (the data.overheid.nl resource points at www.tenderned.nl/papi/tenderned-rs-tns/publicaties). */
const TENDERNED_API = /www\.tenderned\.nl\/papi\//i;
/** Rijksfinanciën's open-data API (budgettaire tabellen, financiële instrumenten); data.overheid.nl resources point at it. */
const RIJKSFIN_API = /rijksfinancien\.nl\/open-data\/api\//i;
const BEKENDMAKINGEN_HOST = /repository\.overheid\.nl\/frbr\/officielepublicaties\/(?:gmb|prb|wsb|bgr|stcrt|stb|trb)\b|officielebekendmakingen\.nl/i;
const RAAD_HOST = /(?:openbesluitvorming|openraadsinformatie)\.nl/i;
const BRO_HOST = /publiek\.broservices\.nl/i;
/** The BRO maps and wells at PDOK that the bodem_* tools read: these name the tools and keep their own access route. */
const BRO_PDOK = /(?:service|api)\.pdok\.nl\/(?:tno|bzk)\/bro-(?:bodemkaart|model-grondwaterspiegeldiepte|grondwatermonitoring-in-samenhang)/i;
const BRO_SKILL = "bodem: bodem_* tools (bodem_place, bodem_nearby, bodem_drilling, bodem_groundwater, bodem_geotop)";
const OGC = /\/ogc\/v\d/;
const QUERY_OR_HASH = /[?#].*$/;
const QUERY = /\?.*$/;
const WFS = /service=wfs|\/wfs\b/i;
const WMS = /service=wms|\/wms\b/i;
const WCS = /service=wcs|\/wcs\b/i;
const ATOM = /atom/i;
/** A WMS address by its URL; ArcGIS calls its WMS `WMSServer`. */
const WMS_ADDRESS = /service=wms|\/wms\b|\/wmsserver\b/i;
const HTTP_URL = /^https?:\/\//i;
const CSV_FILE = /\.csv($|\?)/i;
/** Formats and file names that are certainly no CSV file. */
const NOT_CSV_FORMATS: ReadonlySet<string> = new Set(["ZIP", "SHP", "GPKG", "TIFF", "GEOTIFF", "PDF", "XLSX", "XLS", "ODS", "JSON", "GEOJSON", "XML", "GML", "KML", "TAR XZ"]);
const NOT_CSV_FILE = /\.(zip|tiff?|gpkg|shp|pdf|xlsx?|ods|json|geojson|xml|gml|kml|7z|gz)($|\?)/i;
const LAYER_PARAM = /^(query_)?layers$/i;
const ARCGIS = /\/(FeatureServer|MapServer)\b/;
const SPARQL = /sparql/i;
const FILE_FORMAT = /^(CSV|XLSX|XLS|ODS|JSON|GEOJSON|GPKG|SHP|ZIP|XML|GML|KML|TAR XZ)$/;
const HTML_URL = /\.html?($|\?)/;

/** Services the catalog still links to that are gone, checked 2026-12-25: the host does not resolve, the path is a 404. */
const RETIRED: readonly [name: string, url: RegExp][] = [
  ["geodata.nationaalgeoregister.nl", /^https?:\/\/geodata\.nationaalgeoregister\.nl(?=[/:?#]|$)/i],
  ["test.geodata.nationaalgeoregister.nl", /^https?:\/\/test\.geodata\.nationaalgeoregister\.nl(?=[/:?#]|$)/i],
  ["service.pdok.nl/lvnl/drone-no-flyzones", /^https?:\/\/service\.pdok\.nl\/lvnl\/drone-no-flyzones(?=[/?#]|$)/i],
];

/** The name of the retired service a URL is on, if it is on one. */
export function goneService(url: string): string | undefined {
  return RETIRED.find(([, re]) => re.test(url))?.[0];
}

/** The retired services a record links to, each once. */
export function goneServices(d: CkanPackage): string[] {
  const names = new Set<string>();
  for (const u of [d.identifier ?? "", ...resourcesOf(d).map((r) => r.url)]) {
    const name = goneService(u);
    if (name) names.add(name);
  }
  return [...names];
}

export function organisationName(o: CkanPackage["organization"]): string | null {
  if (typeof o === "string") return o;
  return o?.name ?? null;
}

interface Res {
  name: string;
  format: string;
  url: string;
}

export function isWmsUrl(url: string): boolean {
  return WMS_ADDRESS.test(url);
}

/** A resource that is a map layer service, whether or not that service still exists. */
export interface WmsLink {
  /** 1-based resource number, as `resource` takes it. */
  nr: number;
  naam: string;
  url: string;
  /** The layers its URL names (`layers=`). */
  lagen: string[];
  /** The retired service it is on. */
  weg?: string;
}

function urlLayers(url: string): string[] {
  const query = url.split("#", 1)[0]?.split("?").slice(1).join("?");
  const out: string[] = [];
  for (const [k, v] of new URLSearchParams(query)) if (LAYER_PARAM.test(k)) out.push(...v.split(","));
  return out.map((x) => x.trim()).filter(Boolean);
}

function isWmsResource(x: Res): boolean {
  if (!HTTP_URL.test(x.url)) return false;
  return x.format === "WMS" || (isWmsUrl(x.url) && x.format !== "WFS" && x.format !== "WCS");
}

export function wmsLinks(d: CkanPackage): WmsLink[] {
  const out: WmsLink[] = [];
  for (const [i, x] of resourcesOf(d).entries()) {
    if (!isWmsResource(x)) continue;
    const weg = goneService(x.url);
    out.push({ nr: i + 1, naam: x.name, url: x.url, lagen: urlLayers(x.url), ...(weg ? { weg } : {}) });
  }
  return out;
}

/** Whether the download at `url` is certainly no CSV file, by its address or the format the record gives it. */
export function notCsv(d: CkanPackage, url: string): boolean {
  if (CSV_FILE.test(url)) return false;
  const format = resourcesOf(d).find((r) => r.url === url)?.format ?? "?";
  return format !== "CSV" && (NOT_CSV_FORMATS.has(format) || NOT_CSV_FILE.test(url));
}

/** What the rules look at: identifier, authority and resources of one record. */
interface Rec {
  id: string;
  auth: string;
  res: Res[];
  /** The identifier and every resource URL. */
  all: string[];
}

function resourcesOf(d: CkanPackage): Res[] {
  if (Array.isArray(d.resources)) return d.resources.map((r) => ({ name: (r.name ?? "").trim(), format: fmt(r.format), url: r.url ?? "" }));
  const fs = Array.isArray(d.res_format) ? d.res_format : [];
  const us = Array.isArray(d.res_url) ? d.res_url : [];
  return us.map((url, i) => ({ name: "", format: fmt(fs[i]), url }));
}

/** The record with only the links for which `keep` holds: by default those not on a retired service. */
function record(d: CkanPackage, keep: (url: string) => boolean = isLive): Rec {
  const identifier = d.identifier ?? "";
  const id = keep(identifier) ? identifier : "";
  const res = resourcesOf(d).filter((r) => keep(r.url));
  const all = [id];
  for (const r of res) all.push(r.url);
  return { id, auth: d.authority ?? "", res, all };
}

function isLive(url: string): boolean {
  return goneService(url) === undefined;
}

function toegang(type: string, endpoint?: string, tabel?: string, skill?: string): Toegang {
  return { type, endpoint: endpoint ?? null, tabel: tabel ?? null, skill: skill ?? null };
}

/** First URL (identifier or resource) matching `re`. */
function find(r: Rec, re: RegExp): string | undefined {
  for (const u of r.all) if (re.test(u)) return u;
  return undefined;
}

function hasFormat(x: Res, f: string, re: RegExp): boolean {
  return x.format === f || re.test(x.url);
}

/** First resource of format `f` or with a URL matching `re`. */
function byFormat(r: Rec, f: string, re: RegExp): Res | undefined {
  for (const x of r.res) if (hasFormat(x, f, re)) return x;
  return undefined;
}

function cbsTable(r: Rec): Toegang | undefined {
  const cbs = CBS_TABLE.exec(r.id);
  if (!cbs) return undefined;
  const tabel = cbs[2] as string;
  if (POLITIE_AUTHORITY.test(r.auth) || find(r, POLITIE_VIEWER))
    return toegang("politie-odata", `https://dataderden.cbs.nl/ODataApi/OData/${tabel}`, tabel, `politie-data: politie_* tools, tabel ${tabel}`);
  return toegang(
    "cbs-odata",
    cbs[1] === "opendata" ? `https://datasets.cbs.nl/odata/v1/CBS/${tabel}` : `https://dataderden.cbs.nl/ODataApi/OData/${tabel}`,
    tabel,
    `cbs-data: cbs_* tools, tabel ${tabel}`,
  );
}

function tweedeKamer(r: Rec): Toegang | undefined {
  if (!TK_AUTHORITY.test(r.auth) && !find(r, TK_HOST)) return undefined;
  const u = find(r, TK_ODATA);
  return toegang(u ? "odata" : "tweede-kamer", u ?? "https://gegevensmagazijn.tweedekamer.nl/OData/v5", undefined, "tweede-kamer: tk_* tools");
}

function rechtspraak(r: Rec): Toegang | undefined {
  if (!RS_AUTHORITY.test(r.auth) && !find(r, RS_HOST)) return undefined;
  return toegang("rechtspraak", "https://data.rechtspraak.nl/uitspraken/zoeken", undefined, "rechtspraak: rechtspraak_* tools");
}

function rdw(r: Rec): Toegang | undefined {
  const u = find(r, RDW);
  if (!u) return undefined;
  const four = (RDW.exec(u)?.[1] as string).toLowerCase();
  const rdwTools = RDW_TOOLS_BY_ID.get(four);
  return toegang("socrata", `https://opendata.rdw.nl/resource/${four}.json`, four, rdwTools ? `rdw: ${rdwTools}` : undefined);
}

function luchtmeetnet(r: Rec): Toegang | undefined {
  if (!find(r, LUCHT_HOST)) return undefined;
  return toegang("luchtmeetnet", "https://api.luchtmeetnet.nl/open_api", undefined, "luchtmeetnet: lucht_* tools (lucht_now, lucht_series, lucht_stations, lucht_forecast)");
}

function tenderned(r: Rec): Toegang | undefined {
  if (!find(r, TENDERNED_API)) return undefined;
  return toegang("tenderned", "https://www.tenderned.nl/papi/tenderned-rs-tns/v2", undefined, "tenderned: tenderned_* tools (tenderned_search, tenderned_tender, tenderned_count, tenderned_buyers)");
}

function rijksfin(r: Rec): Toegang | undefined {
  if (!find(r, RIJKSFIN_API)) return undefined;
  return toegang("rijksfin", "https://www.rijksfinancien.nl/open-data/api/json", undefined, "rijksfinancien: rijksfin_* tools (rijksfin_budget, rijksfin_instruments)");
}

function bekendmakingen(r: Rec): Toegang | undefined {
  if (!find(r, BEKENDMAKINGEN_HOST)) return undefined;
  return toegang("bekendmakingen", "https://repository.overheid.nl/sru", undefined, "bekendmakingen: bekendmakingen_* tools (bekendmakingen_search, bekendmakingen_text)");
}

function raad(r: Rec): Toegang | undefined {
  if (!find(r, RAAD_HOST)) return undefined;
  return toegang("raad", "https://openbesluitvorming.nl/api", undefined, "raad: raad_* tools (raad_search, raad_document, raad_sources)");
}

function bro(r: Rec): Toegang | undefined {
  if (!find(r, BRO_HOST)) return undefined;
  return toegang("bro", "https://publiek.broservices.nl", undefined, BRO_SKILL);
}

/** "csv" in the path or query; the host says nothing about the file. */
const CSV_ADDRESS = /^[a-z]+:\/\/[^/?#]*[/?][^#]*csv/i;

/**
 * A file download that is not a web page. A CSV, the one kind overheid_query reads as rows, passes over an earlier file
 * only when its address says so: a format label alone may sit on any endpoint.
 */
function fileUrl(r: Rec): string | undefined {
  const files = r.res.filter((x) => FILE_FORMAT.test(x.format) && !HTML_URL.test(x.url));
  return (files.find((x) => x.format === "CSV" && CSV_ADDRESS.test(x.url)) ?? files[0])?.url;
}

/** An Atom feed, but not the data.politie.nl viewer (its tables are cbs-odata). */
function atomUrl(r: Rec): string | undefined {
  const atom = byFormat(r, "ATOM", ATOM);
  return atom && !POLITIE_VIEWER.test(atom.url) ? atom.url : undefined;
}

/** Sources with their own tools (sibling skills) and RDW: checked first, in this order. */
const SIBLING_RULES: readonly ((r: Rec) => Toegang | undefined)[] = [cbsTable, tweedeKamer, rechtspraak, rdw, luchtmeetnet, tenderned, bekendmakingen, raad, rijksfin, bro];

/**
 * Then the access routes, in order of preference (OGC API over WFS, a file over a web service). The URL may be ""
 * (a resource of the right format without a URL): only undefined means "no match".
 */
const ROUTES: readonly [type: string, url: (r: Rec) => string | undefined][] = [
  ["ogc-api", (r) => find(r, OGC)?.replace(QUERY_OR_HASH, "")],
  ["wfs", (r) => byFormat(r, "WFS", WFS)?.url],
  ["arcgis", (r) => find(r, ARCGIS)?.replace(QUERY, "")],
  ["sparql", (r) => find(r, SPARQL)],
  ["download", fileUrl],
  ["atom", atomUrl],
  ["wcs", (r) => byFormat(r, "WCS", WCS)?.url],
  ["wms", (r) => byFormat(r, "WMS", WMS)?.url],
];

/** The sibling source or access route of a record's links. */
function routeOf(r: Rec): Toegang | undefined {
  for (const rule of SIBLING_RULES) {
    const t = rule(r);
    if (t) return t;
  }
  for (const [type, url] of ROUTES) {
    const u = url(r);
    if (u !== undefined) return toegang(type, u, undefined, BRO_PDOK.test(u) ? BRO_SKILL : undefined);
  }
  return undefined;
}

/**
 * Decide how a dataset is accessed and whether a sibling source wraps it. Links on a retired service give no route;
 * when only those would give one, the answer is `vervallen`. Pure (no network).
 */
export function classify(d: CkanPackage): Toegang {
  const r = record(d);
  const t = routeOf(r);
  if (t) return t;
  if (routeOf(record(d, (url) => !isLive(url)))) return toegang("vervallen");
  const page = r.res[0]?.url || r.id;
  if (page) return toegang("webpagina", page);
  return toegang(goneServices(d).length ? "vervallen" : "onbekend");
}

/** Access routes that already give exact counts, layers and fields: kept unless the record also has dead links. */
const KEPT_ROUTES: ReadonlySet<string> = new Set(["ogc-api", "wfs", "arcgis", "socrata"]);

/** A record of the Nationaal Georegister whose own route is worth replacing by the PDOK API of the same title. */
function isOutdated(d: CkanPackage, t: Toegang): boolean {
  if (t.skill || organisationName(d.organization) !== "nationaalgeoregister-nl") return false;
  return !KEPT_ROUTES.has(t.type) || goneServices(d).length > 0;
}

/** Whether the answer about this record can use the PDOK index: a swap, or an alternative for dead links only. */
export function needsPdok(d: CkanPackage): boolean {
  const t = classify(d);
  return t.type === "vervallen" || isOutdated(d, t);
}

/** `classify`, with an outdated record pointed at the PDOK OGC API that has its exact title. */
export function accessOf(d: CkanPackage, byTitle: ReadonlyMap<string, PdokApi>): Toegang {
  const t = classify(d);
  const api = isOutdated(d, t) ? sameData(d, byTitle) : undefined;
  return api ? toegang("ogc-api", api.endpoint) : t;
}

/** What a record says about the layers of its WFS resources. */
export interface WfsNames {
  /** Layer names given for the queried service, in record order. */
  namen: string[];
  /** Those of `namen` that a typeName in a URL gives: surely layer names, where a resource's name may be a title. */
  uitUrl: string[];
  /** The resources on other WFS services as "3=name", for `resource`: one name is often used on both services. */
  elders: string[];
}

const URL_PARTS = /^(?:[a-z][a-z0-9+.-]*:\/\/)?([^/?#]*)([^?#]*)/i;
const TRAILING_SLASH = /(?<!\/)\/+$/;
/** GeoServer answers one workspace at these paths alike. */
const GEOSERVER_ENDING = /\/(?:ows|wfs|wms)$/i;
const TYPE_PARAM = /^typenames?$/i;

/** Equal for two URLs of one service: host and path, without scheme, query and trailing slash. */
function serviceKey(url: string): string {
  const [, host = "", raw = ""] = URL_PARTS.exec(url) ?? [];
  const path = raw.replace(TRAILING_SLASH, "");
  return host.toLowerCase() + (path.includes("/geoserver/") ? path.replace(GEOSERVER_ENDING, "/ows") : path);
}

/** The layers a GetFeature link asks for. URLSearchParams decodes, and keeps a malformed escape as it is. */
function urlTypeNames(url: string): string[] {
  const query = url.split("#", 1)[0]?.split("?").slice(1).join("?");
  const out: string[] = [];
  for (const [k, v] of new URLSearchParams(query)) if (TYPE_PARAM.test(k)) out.push(...v.split(","));
  return out.map((x) => x.trim()).filter(Boolean);
}

/**
 * The layers a record names for the WFS service at `endpoint`: the typeName in a resource's URL, else the resource's
 * name (which may be a mere title: the capabilities decide). Pure.
 */
export function wfsNames(d: CkanPackage, endpoint: string): WfsNames {
  const service = serviceKey(endpoint);
  const namen = new Set<string>();
  const uitUrl = new Set<string>();
  const elders: string[] = [];
  for (const [i, x] of resourcesOf(d).entries()) {
    if (!x.url || !isLive(x.url) || !hasFormat(x, "WFS", WFS)) continue;
    if (serviceKey(x.url) !== service) {
      elders.push(`${i + 1}=${x.name}`);
      continue;
    }
    const asked = urlTypeNames(x.url);
    if (!asked.length) namen.add(x.name);
    for (const n of asked) {
      namen.add(n);
      uitUrl.add(n);
    }
  }
  namen.delete("");
  return { namen: [...namen], uitUrl: [...uitUrl], elders };
}
