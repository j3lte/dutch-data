/**
 * overheid_query `point`: the value of a WMS map layer at one place. Which service and which layer is decided here;
 * asking and reading is src/sources/shared/wms.ts. The rule is the one of src/lib/wms.ts: no value is better than a
 * wrong one, and whatever makes a value uncertain is said in `let`.
 */
import { Clock, Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { fromPure, inputError, UpstreamError, type SourceUnavailable, type ToolInputError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import type { ToolFailure } from "../../core/tool.ts";
import { dayAt } from "../../lib/dates.ts";
import { boundJson, uniformRows, MAX_OUTPUT_BYTES, type Cut } from "../../lib/output.ts";
import { closest } from "../../lib/closest.ts";
import { findLayer, wmsBase, type WmsBand, type WmsLayer, type WmsReading, type WmsService } from "../../lib/wms.ts";
import { isPostcodeOnly, placeOf, type Place } from "../shared/point.ts";
import { wmsService, wmsValue, type WmsCaller, type WmsValue } from "../shared/wms.ts";
import { classify, isWmsUrl, notCsv, wmsLinks, type CkanPackage, type WmsLink } from "./access.ts";
import { ckan } from "./catalog.ts";
import { OVERHEID_PDOK } from "./gebied.ts";
import { isNewer } from "./kaartversie.ts";
import type { QueryInput } from "./handlers.ts";
import { DAY, requestSpec, SOURCE } from "./http.ts";
import { accessFor, datasetId, directOf, ELSEWHERE_HINT, goneError, resourceList, scope, type Target } from "./query.ts";
import type { Row } from "./spec.ts";

const CALLER: WmsCaller = {
  source: SOURCE,
  // a map address comes from the caller or a catalog record: public-only, with a cutoff per host
  spec(url) {
    return requestSpec(url);
  },
};

const SIBLING_TYPE = /odata|tweede-kamer|rechtspraak/;
const SIBLING_TOOLS: Record<string, string> = { "cbs-data": "cbs_*", "politie-data": "politie_*", "tweede-kamer": "tk_*", rechtspraak: "rechtspraak_*" };

/** A sibling source wraps the dataset: an input error that names its tools. */
export function assertNotCovered(t: Pick<Target, "skill" | "type" | "dataset" | "tabel">, dataset: string): void {
  if (!t.skill || !SIBLING_TYPE.test(t.type)) return;
  const skill = t.skill.split(":")[0] ?? t.skill;
  throw inputError(
    `dataset ${t.dataset ?? dataset} is covered by skill ${skill}`,
    `Use the ${SIBLING_TOOLS[skill] ?? skill} tools${t.tabel ? ` (table ${t.tabel})` : ""} instead of overheid_query.`,
  );
}

// ---------- input ----------

/** Parameters that ask for rows. `limit` has a default, so it can't be told from a given one: ignored. */
const ROWS_ONLY = ["schema", "filter", "where", "select", "group", "agg", "order", "offset", "count", "bbox", "geo", "gebied", "type"] as const;

/** false, 0, "" and [] ask for nothing. */
function asked(v: unknown): boolean {
  return Array.isArray(v) ? v.length > 0 : Boolean(v);
}

function assertPointInput(i: QueryInput): void {
  const extra = ROWS_ONLY.filter((k) => asked(i[k]));
  if (extra.length) throw inputError(`point does not go with ${extra.map((k) => `\`${k}\``).join(", ")}`, "point reads one map value; ask rows without it.");
}

// ---------- which service ----------

/** One WMS service of the target, with what the record says about it. */
interface Dienst {
  endpoint: string;
  /** Layer names the record gives: resource names (which may be titles) and `layers=` of its URLs. */
  namen: string[];
  /** Those a URL names: surely meant as layer names. */
  uitUrl: string[];
  /** "nr=name" of the record's resources on this service, for `resource`. */
  resources: string[];
  /** `namen` over all the record's links to this service, whatever `resource` chose: what its description is about. */
  alle: string[];
  /** Those of `alle` that an address names. */
  alleUrl: string[];
  /** The layer names the record's links to other services give. */
  elders: string[];
}

interface MapTarget {
  diensten: Dienst[];
  record?: CkanPackage;
  /** The layer names the record's links to services that no longer exist give. */
  vervallen?: string[];
}

/** GeoServer answers one workspace at these paths alike. */
const OWS_OR_WMS = /\/(?:ows|wms)\/?(?=\?|$)/i;

/** The address without OGC parameters, the host in lower case, http as https. */
function address(endpoint: string): string {
  return URL.canParse(endpoint) ? new URL(endpoint).href.replace(/^http:/, "https:") : endpoint;
}

/** Equal for two links of one service. */
function serviceKey(endpoint: string): string {
  return URL.canParse(endpoint) ? address(endpoint).replace(OWS_OR_WMS, "/ows") : endpoint;
}

/** How clearly a link says which layer it is for: by its address, else by its name. */
function naming(l: WmsLink): number {
  if (l.lagen.length) return 2;
  return layerLike(l.naam) ? 1 : 0;
}

/** The layer names a link gives: those in its address, and its own name when that looks like one. */
function layerNames(l: WmsLink): string[] {
  return layerLike(l.naam) ? [l.naam, ...l.lagen] : l.lagen;
}

function addLink(d: Dienst, l: Pick<WmsLink, "naam" | "lagen">): void {
  if (l.naam && !d.namen.includes(l.naam)) d.namen.push(l.naam);
  for (const n of l.lagen) {
    if (!d.namen.includes(n)) d.namen.push(n);
    if (!d.uitUrl.includes(n)) d.uitUrl.push(n);
  }
}

/** The services behind `links`; each is read over https when one of the record's links (`known`) has that. */
function diensten(links: readonly WmsLink[], known: readonly WmsLink[] = links): Dienst[] {
  const https = known.map((l) => wmsBase(l.url)).filter((e) => /^https:/i.test(e));
  const merged = new Map(https.map((e) => [serviceKey(e), e]));
  const own = new Map(https.map((e) => [address(e), e]));
  const by = new Map<string, Dienst>();
  // the link that names its layer comes first: its address is the one read
  for (const l of [...links].sort((a, b) => naming(b) - naming(a))) {
    const given = wmsBase(l.url);
    const key = serviceKey(given);
    // by its own address first: the merged key stands for /ows as well as /wms
    const endpoint = own.get(address(given)) ?? merged.get(key) ?? given;
    const d = by.get(key) ?? { endpoint, namen: [], uitUrl: [], resources: [], alle: [], alleUrl: [], elders: [] };
    by.set(key, d);
    addLink(d, l);
    d.resources.push(`${l.nr}=${l.naam || "?"}`);
  }
  // links times services: a record has a few dozen of each at most
  for (const l of known) {
    const mine = by.get(serviceKey(wmsBase(l.url)));
    const names = layerNames(l);
    for (const d of by.values()) if (d !== mine) d.elders.push(...names);
    if (!mine) continue;
    mine.alle.push(...[l.naam, ...l.lagen].filter((n) => n && !mine.alle.includes(n)));
    mine.alleUrl.push(...l.lagen);
  }
  return [...by.values()];
}

const DIRECT_TYPES: ReadonlySet<string> = new Set(["wms", "wcs", "webpagina", "onbekend"]);

/** A direct address: read as a map service unless it is clearly something else. */
function directMap(t: Target, dataset: string): MapTarget {
  if (!isWmsUrl(t.endpoint) && !DIRECT_TYPES.has(t.type))
    throw inputError(
      `'${dataset.slice(0, 120)}' is no WMS address (access type ${t.type}): point reads a map layer`,
      "Leave out point to query its rows (schema, filter, gebied, bbox), or pass the address of a WMS service.",
    );
  const links = wmsLinks({ name: "", resources: [{ format: "WMS", url: t.endpoint }] });
  const [one] = diensten(links);
  return { diensten: [{ ...(one as Dienst), resources: [] }] };
}

/** How to ask for rows instead, for a record that has them. */
const ROWS_HINTS: Record<string, string> = { socrata: "`filter`", download: "`filter`", arcgis: "`gebied`, `bbox` or `filter`", "ogc-api": "`gebied`, `bbox` or `filter`", wfs: "`gebied`, `bbox` or `filter`" };

/** The call for the rows of an access type; undefined when that type has none. */
function rowsHint(type: string, dataset: string): string | undefined {
  const rows = ROWS_HINTS[type];
  return rows && `(${type}): leave out point and use ${rows}: overheid_query {dataset: "${dataset}", schema: true}`;
}

/**
 * For a map that gives no value: the rows the same record lists. A download that is no CSV has none to query, and an
 * ArcGIS address may be the map itself.
 */
function alsoRows(d: CkanPackage | undefined): string {
  if (!d) return "";
  const t = classify(d);
  const endpoint = t.endpoint ?? "";
  if ((t.type === "arcgis" && isWmsUrl(endpoint)) || (t.type === "download" && notCsv(d, endpoint))) return "";
  const hint = rowsHint(t.type, d.name);
  return hint ? ` The record also lists rows ${hint}.` : "";
}

/** The record has no map to read: say why, and the other way in. */
const noMap = Effect.fn("overheid.noMap")(function* (d: CkanPackage, scoped: CkanPackage, resource: string | undefined): Effect.fn.Return<never, ToolFailure, Upstream | Cache> {
  const list = resourceList(d.resources ?? []);
  const live = wmsLinks(d).filter((l) => !l.weg);
  const others = live.length ? `WMS resources (\`resource\`): ${live.map((l) => `${l.nr}=${l.naam || "?"}`).join(" · ")}` : undefined;
  const dead = wmsLinks(scoped).find((l) => l.weg);
  if (others && !dead) return yield* inputError(`resource ${resource} of ${d.name} is not a WMS map`, others);
  const { t } = yield* accessFor(scoped, !resource);
  if (!dead && t.type === "vervallen") return yield* goneError(d, scoped, list);
  const rows = rowsHint(t.type, d.name);
  const hint = rows ? `It has rows ${rows}` : `See its resources with overheid_dataset. ${ELSEWHERE_HINT}`;
  const what = dead ? `the WMS service of ${d.name} no longer exists (${dead.weg})` : `${d.name} has no WMS map layer to read a point from`;
  return yield* inputError(what, others ?? hint);
});

const recordMap = Effect.fn("overheid.recordMap")(function* (i: QueryInput): Effect.fn.Return<MapTarget, ToolFailure, Upstream | Cache> {
  const d = yield* ckan<CkanPackage>("package_show", { id: datasetId(i.dataset) }, DAY);
  const rs = Array.isArray(d.resources) ? d.resources : [];
  const scoped = yield* fromPure(() => scope(d, rs, i.resource, resourceList(rs)));
  const t = classify(scoped);
  yield* fromPure(() => assertNotCovered({ type: t.type, dataset: d.name, ...(t.skill ? { skill: t.skill } : {}), ...(t.tabel ? { tabel: t.tabel } : {}) }, i.dataset));
  // by the record's own number: resources often share one address
  const nr = i.resource ? rs.indexOf((scoped.resources ?? [])[0] as (typeof rs)[number]) + 1 : 0;
  const all = wmsLinks(d);
  const live = all.filter((l) => !l.weg);
  const links = live.filter((l) => !nr || l.nr === nr);
  if (!links.length) return yield* noMap(d, scoped, i.resource);
  return { diensten: diensten(links, live), record: d, vervallen: all.filter((l) => l.weg).flatMap(layerNames) };
});

function mapTarget(i: QueryInput): Effect.Effect<MapTarget, ToolFailure, Upstream | Cache> {
  return Effect.flatMap(
    fromPure(() => {
      const direct = directOf(i.dataset);
      return direct && directMap(direct, i.dataset);
    }),
    (direct) => (direct ? Effect.succeed(direct) : recordMap(i)),
  );
}

function names(d: Dienst, layer: string): boolean {
  const want = layer.toLowerCase();
  return d.namen.some((n) => n.toLowerCase() === want);
}

type Picked = { dienst: Dienst; service: WmsService };

const FILE_NAME = /\.(zip|gpkg|tiff?|shp|json|xml|gml|csv|pdf)$/i;
// "wms" as a part of the name: the service, a version of it or a workspace for it
const WMS_PART = /(?:^|[_.:-])wms(?:srvc|service)?(?:v?\d+)?(?=$|[_.:-])/i;
// what is said of a service, not of a map; a year behind "wms" stays
const SERVICE_WORDS = /(?<=^|[_.:-])(?:wms(?:srvc|service)?(?:v?\d{1,2}(?!\d))?|srvc|service|v\d+|ogc|inspire|geoserver|geo)(?=$|[_.:-]|\d{4})/gi;
const YEAR_PART = /(?:^|[_.:-])(?:19|20)\d\d(?:\d{4})?(?=$|[_.:-])/;
const LETTER = /\p{L}/u;

/** The service, not a layer; "noise_wms_2022" is a layer, for with a subject and a year it is one edition of a map. */
function genericName(name: string): boolean {
  if (!WMS_PART.test(name)) return false;
  const rest = name.replace(SERVICE_WORDS, "_");
  return !(YEAR_PART.test(rest) && LETTER.test(rest));
}

/** A resource name may be a title, "WMS" or a file name; only one like this is taken for a layer name. */
function layerLike(name: string): boolean {
  return !/\s/.test(name) && /[_\d]/.test(name) && !FILE_NAME.test(name) && !genericName(name);
}

/** The layer names the record gives for the service: those its addresses name, else resource names that look like one. */
function contents(d: Dienst): string {
  const namen = d.uitUrl.length ? d.uitUrl : d.namen.filter(layerLike);
  return [...new Set(namen.map((n) => n.toLowerCase()))].sort().join("\n");
}

const MAX_MAPS = 20;

/** Without `layer`, services not known to hold the same layers are a choice for the caller, not for the record's order. */
function assertOneMap(list: readonly Dienst[]): void {
  if (list.length < 2) return;
  const [held, ...rest] = list.map(contents);
  if (held && rest.every((h) => h === held)) return;
  const maps = list.flatMap((d) => d.resources);
  const shown = maps.slice(0, MAX_MAPS).map((m) => m.slice(0, 120).toWellFormed());
  const more = maps.length > shown.length ? ` (and ${maps.length - shown.length} more)` : "";
  throw inputError(
    "the dataset has several WMS maps that differ: pick one with `resource` (its number) or `layer` (its name)",
    `Maps: ${shown.join(" · ")}${more}`,
  );
}

/** Most services read to find one `layer`: a record can link dozens. */
const MAX_SERVICES = 5;

/** No service that was read has the layer: near names over all of them, and the services that were not read. */
function layerMissing(layer: string, services: readonly WmsService[], unread: readonly Dienst[]): ToolInputError {
  const all = [...new Set(services.flatMap((s) => s.layers.map((l) => l.name)))];
  const near = closest(layer, all, { max: MAX_LAYER_NAMES });
  const names = (near.length ? near : all.slice(0, MAX_LAYER_NAMES)).join(", ").slice(0, MAX_LIST_CHARS).toWellFormed();
  const rest = unread.flatMap((d) => d.resources).slice(0, MAX_MAPS);
  const more = rest.length ? `. Not read: ${rest.join(" · ")} (pick one with \`resource\`)` : "";
  return inputError(`the WMS service has no layer "${layer.slice(0, 100).toWellFormed()}"`, `${near.length ? "Near" : "Layers"}: ${names}${more}`);
}

/**
 * The one map of the record, or with `layer` the first that has it (those whose record names it first). A service that
 * fails is passed over; when none has the layer, its failure is the answer.
 */
const pickService = Effect.fn("overheid.pickService")(function* (list: readonly Dienst[], layer: string | undefined): Effect.fn.Return<Picked, ToolFailure, Upstream | Cache> {
  const first = list[0] as Dienst;
  if (!layer) yield* fromPure(() => assertOneMap(list));
  if (!layer || list.length === 1) return { dienst: first, service: yield* wmsService(CALLER, first.endpoint) };
  const ordered = [...list.filter((d) => names(d, layer)), ...list.filter((d) => !names(d, layer))];
  const failures: (UpstreamError | SourceUnavailable)[] = [];
  const read: WmsService[] = [];
  for (const dienst of ordered.slice(0, MAX_SERVICES)) {
    const service = yield* wmsService(CALLER, dienst.endpoint).pipe(
      Effect.catch((e) => Effect.sync(() => void failures.push(e))),
    );
    if (!service) continue;
    if (findLayer(service, layer)) return { dienst, service };
    read.push(service);
  }
  if (failures[0]) return yield* Effect.fail(failures[0]);
  return yield* layerMissing(layer, read, ordered.slice(MAX_SERVICES));
});

// ---------- which layer ----------

const MAX_LAYER_NAMES = 30;
const MAX_LIST_CHARS = 2_000;

/** "name (title), …", at most 30. */
function layerList(layers: readonly WmsLayer[]): string {
  const shown = layers.slice(0, MAX_LAYER_NAMES).map((l) => (l.title && l.title !== l.name ? `${l.name} (${l.title})` : l.name));
  const text = shown.join(", ").slice(0, MAX_LIST_CHARS).toWellFormed();
  return layers.length > shown.length ? `${text} (and ${layers.length - shown.length} more)` : text;
}

interface Named {
  /** A record name is a layer of the service. */
  found: boolean;
  layers: WmsLayer[];
  /** A group holds more layers than the service lists. */
  more: boolean;
}

/** The layers the record's names stand for: a group stands for its queryable layers. */
function namedLayers(service: WmsService, namen: readonly string[]): Named {
  const layers = new Map<string, WmsLayer>();
  let found = false;
  let more = false;
  for (const name of namen) {
    const l = findLayer(service, name);
    if (!l) continue;
    found = true;
    if (!l.childCount) {
      layers.set(l.name, l);
      continue;
    }
    more ||= l.childCount > (l.children?.length ?? 0);
    // at most 30 children per group
    for (const c of l.children ?? []) {
      const child = findLayer(service, c);
      if (child?.queryable && !child.childCount) layers.set(child.name, child);
    }
  }
  return { found, layers: [...layers.values()], more };
}

interface Choice {
  layer: string;
  note?: string;
}

function queryableLayers(service: WmsService): WmsLayer[] {
  return service.layers.filter((l) => l.queryable && !l.childCount);
}

/** Some of an address's layers gone means the map changed: which of the rest is meant is the caller's choice. */
function assertUrlNames(service: WmsService, d: Dienst): void {
  const gone = d.uitUrl.filter((n) => !findLayer(service, n));
  if (!gone.length || gone.length === d.uitUrl.length) return;
  const layers = new Set([...namedLayers(service, d.uitUrl).layers, ...queryableLayers(service)]);
  throw inputError(
    `the address names layers that the WMS service does not have: ${gone.join(", ").slice(0, 200)}`,
    layers.size ? `Pick one with \`layer\`: ${layerList([...layers])}` : "This service only draws maps.",
  );
}

/** The names of a record or address that the service does not have; a link's own name counts only when it looks like a layer. */
function lostNames(service: WmsService, names: readonly string[], fromUrl: readonly string[]): string[] {
  return names.filter((n) => (fromUrl.includes(n) || layerLike(n)) && !findLayer(service, n));
}

/** The layer to read, with a note when the record names a layer the service does not have. */
function withGone(service: WmsService, d: Dienst, layer: string, how: string): Choice {
  const gone = lostNames(service, d.namen, d.uitUrl);
  if (!gone.length) return { layer };
  return { layer, note: `de dienst mist "${gone.join(", ").slice(0, 100)}" uit het record of adres; ${how}` };
}

/** The record names none of the service's layers that can be read: only a service with one leaves no choice. */
function onlyLayer(service: WmsService, d: Dienst, found: boolean): Choice {
  const queryable = queryableLayers(service);
  // a name that was found but has nothing to read must not turn into some other layer
  if (found) throw inputError("the layer the dataset names has no queryable layer", queryable.length ? `Other layers (\`layer\`): ${layerList(queryable)}` : "This service only draws maps.");
  const [only, second] = queryable;
  if (!only) throw inputError("this WMS service has no queryable layer: it only draws maps", "Pick another resource, or a dataset with rows.");
  if (second) throw inputError("pick a layer with `layer`: the WMS service has several", `Layers: ${layerList(queryable)}`);
  return withGone(service, d, only.name, "gekozen is de enige bevraagbare laag");
}

/** `layer`, else the one layer the record names, else the only queryable layer of the service. */
function chooseLayer(service: WmsService, d: Dienst, layer: string | undefined): Choice {
  if (layer) return { layer };
  assertUrlNames(service, d);
  const named = namedLayers(service, d.namen);
  const [one, two] = named.layers;
  if (one && !two && !named.more) return withGone(service, d, one.name, `gelezen is "${one.name}"`);
  if (named.layers.length) throw inputError("the dataset names several layers of this WMS service: pick one with `layer`", `Layers: ${layerList(named.layers)}`);
  return onlyLayer(service, d, named.found);
}

// ---------- output ----------

const MAX_OBJECTS = 10;
const MAX_TEXT = 500;
const WS = /\s+/g;

function cut(v: unknown): unknown {
  return typeof v === "string" && v.length > MAX_TEXT ? `${v.slice(0, MAX_TEXT).toWellFormed()}…` : v;
}

function cutRow(row: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row).map(([k, v]) => [k, cut(v)]));
}

type Raster = Extract<WmsReading, { kind: "raster" }>;
type Features = Extract<WmsReading, { kind: "features" }>;

interface Body {
  fields: Row;
  notes: string[];
  /** There is something a unit and a year belong to. */
  value: boolean;
}

/** Why a band has no value. */
function bandNote(b: WmsBand): string | undefined {
  const raw = String(cut(b.raw));
  if (b.status === "nodata") return `geen data op dit punt: de kaart heeft hier de code voor geen waarde${b.raw === null ? "" : ` (${raw})`}; dit is geen 0`;
  if (b.status !== "doubtful") return undefined;
  return `twijfelachtige waarde ${raw} (${b.name}): vaak een code voor geen data, daarom niet als waarde gegeven; het kan ook echt zijn (ruweWaarde)`;
}

function singleBand(b: WmsBand): Body {
  const note = bandNote(b);
  return {
    fields: { waarde: cut(b.value), veld: cut(b.name), ...(b.raw === b.value ? {} : { ruweWaarde: cut(b.raw) }) },
    notes: note ? [note] : [],
    value: b.status !== "nodata",
  };
}

function manyBands(bands: readonly WmsBand[]): Body {
  const notes = ["meerdere banden: meestal de kleuren van het kaartbeeld, geen meting; controleer de omschrijving"];
  for (const b of bands) {
    const note = bandNote(b);
    if (note) notes.push(note);
  }
  return { fields: { waarden: Object.fromEntries(bands.slice(0, 50).map((b) => [b.name, cut(b.value)])) }, notes, value: bands.some((b) => b.value !== null) };
}

function rasterBody(r: Raster): Body {
  const [first, second] = r.bands;
  const body = first && !second ? singleBand(first) : manyBands(r.bands);
  if (r.label !== undefined) body.fields.klasse = r.label;
  if (r.cell) body.fields.cel = { x: r.cell[0], y: r.cell[1] };
  if (r.neighbours)
    body.notes.push(`het punt ligt op de rand van rastercellen: ${r.neighbours.cells} cellen, van ${r.neighbours.min} tot ${r.neighbours.max}; gegeven is de cel die het punt volgens de rasterregel bevat`);
  return body;
}

function featureBody(r: Features, atLimit: boolean): Body {
  const cuts: Cut[] = [];
  const rows = uniformRows(r.features.slice(0, MAX_OBJECTS).map(cutRow));
  const shown = boundJson(rows, MAX_OUTPUT_BYTES, cuts, "objecten") as Row[];
  const notes: string[] = [];
  if (atLimit) notes.push(`de kaartdienst stopt bij ${r.total} objecten: er kunnen er meer zijn`);
  if (shown.length < r.total) notes.push(`${shown.length} van ${r.total} objecten getoond`);
  if (cuts.length) notes.push("objecten ingekort: de uitvoer was te groot");
  if (r.noData.length) notes.push(`velden met een code voor geen data zijn null: ${r.noData.join(", ").slice(0, MAX_TEXT)}`);
  return { fields: { totaal: r.total, getoond: shown.length, objecten: shown }, notes, value: true };
}

function emptyBody(place: Place): Body {
  const notes = [
    "de kaartdienst geeft niets op dit punt: geen data of buiten het gebied van de kaart (geen 0)",
    "Lijnen en punten van een vectorlaag worden alleen precies op de plek gevonden; heeft de dataset rijen, gebruik dan bbox",
  ];
  if (!place.exact) notes.push("het adrespunt ligt vaak in een gebouw: sommige kaarten (maaiveldhoogte) hebben daar geen data");
  return { fields: { waarde: null }, notes, value: false };
}

function readingBody(v: WmsValue, place: Place): Body {
  if (v.reading.kind === "raster") return rasterBody(v.reading);
  if (v.reading.kind === "features") return featureBody(v.reading, v.cut);
  return emptyBody(place);
}

const UNIT_NOTE = "eenheid en jaar staan niet in het antwoord van de kaartdienst: haal ze uit titel/omschrijving of zeg dat ze onbekend zijn";

/** The default the server used for a dimension the address does not set. */
function dimensionNotes(v: WmsValue): string[] {
  const set = new Set(v.params);
  const out: string[] = [];
  for (const d of v.layer.dimensions ?? []) {
    const name = d.name.toLowerCase();
    if (set.has(name) || set.has(`dim_${name}`)) continue;
    out.push(`de laag heeft een dimensie "${d.name}"; gebruikt is de standaard van de dienst${d.default ? ` (${d.default})` : ""}`);
  }
  return out;
}

/** What makes the answer less exact than it looks. */
function requestNotes(v: WmsValue, place: Place, point: string): string[] {
  const notes = [...dimensionNotes(v)];
  if (v.pixelM > 0.01) notes.push(`grove schaal: ${v.reading.kind === "features" ? "objecten tot" : "de waarde kan van een cel tot"} ${v.reachM} m verderop${v.reading.kind === "features" ? " kunnen meetellen" : " zijn"}`);
  if (v.converted) notes.push(`het punt is omgerekend naar ${v.crs}: tot ongeveer 0,5 m afwijking`);
  if (v.params.length) notes.push(`het adres van de dienst heeft parameters die het antwoord veranderen: ${v.params.join(", ")}`);
  if (!place.exact && isPostcodeOnly(point)) notes.push(`een postcode omvat meer adressen; gelezen is één ervan: ${place.naam}`);
  if (!place.exact) notes.push(`point is het BAG-adrespunt van ${place.naam}, niet het hele pand of perceel`);
  notes.push(...place.notes);
  return notes;
}

function otherServices(t: MapTarget, used: Dienst): string[] {
  const rest = t.diensten.filter((d) => d !== used).flatMap((d) => d.resources);
  return rest.length ? [`het record heeft meer WMS-diensten, niet gebruikt: kies met resource: ${rest.slice(0, 10).join(" · ")}`] : [];
}

/** How far the record's description is about the layer that was read. */
type Fit = "same" | "version" | "dataset" | "other";

const FIT_NOTES = {
  other: "het record beschrijft deze laag niet: betekenis, eenheid en jaar zijn onbekend (zie laagTitel)",
  // the layer says itself what it is
  otherDescribed: "het record beschrijft een andere laag: titel en datum van het record zijn weggelaten",
  version: "titel (en omschrijving, als de laag er zelf geen heeft) zijn van het record, dat meer lagen noemt: ze kunnen over een andere versie of laag gaan",
  dataset: "de omschrijving is van de dataset als geheel, niet van deze laag",
  datasetDescribed: "titel en datum zijn van de dataset als geheel, niet van deze laag",
};

const WORKSPACE_PREFIX = /^[^:]*:/;

function bare(name: string): string {
  return name.replace(WORKSPACE_PREFIX, "").toLowerCase();
}

/**
 * Another service of the record has a layer that is neither this one nor an older version of it. Of a service that no
 * longer exists only a newer version counts: the record may still describe that one.
 */
function namedElsewhere(d: Dienst, gone: readonly string[], layer: string, year: number): boolean {
  const read = bare(layer);
  return d.elders.some((n) => bare(n) !== read && !isNewer(read, bare(n), year)) || gone.some((n) => isNewer(bare(n), read, year));
}

/** The one layer to read, and the service draws no newer version of it. */
function onlyVersion(service: WmsService, layer: WmsLayer, year: number): boolean {
  return queryableLayers(service).length < 2 && !service.layers.some((l) => isNewer(bare(l.name), bare(layer.name), year));
}

/**
 * By the names of this service first: a name it lost still says the record is about some layer. A lone newest version of
 * the named layers is what the record describes. A record that names none is about the dataset: nothing to say when the
 * layer has its own text and is the only one.
 */
function serviceFit(service: WmsService, d: Dienst, layer: WmsLayer, year: number): Fit {
  const lost = lostNames(service, d.alle, d.alleUrl).length > 0;
  const named = namedLayers(service, d.alle);
  const all = named.layers.map((l) => l.name);
  if (all.includes(layer.name)) return !lost && all.every((n) => n === layer.name || isNewer(layer.name, n, year)) ? "same" : "version";
  if (lost) return "other";
  if (!named.found) return layer.abstract && onlyVersion(service, layer, year) ? "same" : "dataset";
  // a group may hold layers the service does not list
  return named.more ? "version" : "other";
}

function recordFit(service: WmsService, d: Dienst, gone: readonly string[], layer: WmsLayer, year: number): Fit {
  const fit = serviceFit(service, d, layer, year);
  return fit !== "other" && namedElsewhere(d, gone, layer.name, year) ? "version" : fit;
}

function fitNote(fit: Fit, layer: WmsLayer): string | undefined {
  if (fit === "same") return undefined;
  if (fit === "version" || !layer.abstract) return FIT_NOTES[fit];
  return FIT_NOTES[`${fit}Described`];
}

/** The titles, description and date: the record's only when it is about this layer. */
function about(v: WmsValue, record: CkanPackage | undefined, fit: Fit): Row {
  const full = (v.layer.abstract ?? record?.notes ?? "").replace(WS, " ").trim();
  const text = full.length > MAX_TEXT ? `${full.slice(0, MAX_TEXT - 1).toWellFormed()}…` : full;
  const changed = (record?.modified ?? record?.metadata_modified)?.slice(0, 10);
  // of another layer's record only the layer's own text is left
  const own = fit !== "other" || Boolean(v.layer.abstract);
  return { ...(text && own ? { omschrijving: text } : {}), ...(changed && fit !== "other" ? { gewijzigd: changed } : {}) };
}

function pointOutput(t: MapTarget, used: Dienst, v: WmsValue, fit: Fit, place: Place, point: string, choice: Choice): Row {
  const body = readingBody(v, place);
  const note = fitNote(fit, v.layer);
  const notes = [
    // without the record and the layer's own text there is nothing to take a unit from
    ...(body.value && (fit !== "other" || v.layer.abstract) ? [UNIT_NOTE] : []),
    ...(note ? [note] : []),
    ...body.notes,
    ...requestNotes(v, place, point),
    ...(choice.note ? [choice.note] : []),
    ...otherServices(t, used),
  ];
  const { lat, lon, x, y } = place.punt;
  return {
    ...(t.record ? { dataset: t.record.name, ...(t.record.title && fit !== "other" ? { titel: t.record.title } : {}) } : {}),
    type: "wms",
    endpoint: used.endpoint,
    laag: v.layer.name,
    laagTitel: v.layer.title,
    punt: { naam: place.naam, lat, lon, x, y },
    request: v.request,
    ...body.fields,
    ...about(v, t.record, fit),
    ...(notes.length ? { let: notes } : {}),
  };
}

/** The caller can't ask for another format: only another service helps. */
function assertJson(t: MapTarget, used: Dienst, service: WmsService): void {
  if (service.jsonFormat) return;
  const rest = t.diensten.filter((d) => d !== used).flatMap((d) => d.resources);
  const others = rest.length ? ` Other WMS resources (\`resource\`): ${rest.slice(0, 10).join(" · ")}.` : "";
  const offered = service.infoFormats.join(", ").slice(0, 300) || "none (no GetFeatureInfo)";
  throw inputError("this WMS service cannot answer about a point in JSON", `GetFeatureInfo formats offered: ${offered}. Use another resource or dataset (overheid_route).${others}${alsoRows(t.record)}`);
}

/** A failing map service: say that nothing was read, and what else to try. */
function noValue(t: MapTarget): (e: UpstreamError | ToolInputError | SourceUnavailable) => Effect.Effect<never, UpstreamError | ToolInputError | SourceUnavailable> {
  const others = t.diensten.length > 1 ? ` Other WMS resources (\`resource\`): ${t.diensten.flatMap((d) => d.resources).slice(0, 10).join(" · ")}.` : "";
  const rows = alsoRows(t.record);
  return (e) => {
    if (!(e instanceof UpstreamError)) return Effect.fail(e);
    const message = `${e.message} — no value was read from the map. Try again later, another \`layer\` or resource, or another dataset (overheid_route).${others}${rows}`;
    return Effect.fail(new UpstreamError({ source: e.source, status: e.status, message, reason: e.reason, ...(e.url === undefined ? {} : { url: e.url }) }));
  };
}

const readMap = Effect.fn("overheid.readMap")(function* (t: MapTarget, i: QueryInput, place: Place): Effect.fn.Return<Row, ToolFailure, Upstream | Cache> {
  const { dienst, service } = yield* pickService(t.diensten, i.layer);
  yield* fromPure(() => assertJson(t, dienst, service));
  const choice = yield* fromPure(() => chooseLayer(service, dienst, i.layer));
  const value = yield* wmsValue(CALLER, dienst.endpoint, choice.layer, { ...place.precise, given: place.given });
  // a map of the year that has begun in Amsterdam is a version, of a later one a scenario (`isNewer`)
  const year = Number(dayAt(yield* Clock.currentTimeMillis).slice(0, 4));
  return yield* fromPure(() => {
    const fit = t.record ? recordFit(service, dienst, t.vervallen ?? [], value.layer, year) : "same";
    return pointOutput(t, dienst, value, fit, place, i.point ?? "", choice);
  });
});

/** Refusals first, then the target, then the place, then the map service: nothing is geocoded for a refused call. */
export const pointQuery = Effect.fn("overheid.pointQuery")(function* (i: QueryInput, point: string): Effect.fn.Return<Row, ToolFailure, Upstream | Cache> {
  yield* fromPure(() => assertPointInput(i));
  const t = yield* mapTarget(i);
  const place = yield* placeOf(OVERHEID_PDOK, point, "point");
  return yield* readMap(t, i, place).pipe(Effect.catch(noValue(t)));
});
