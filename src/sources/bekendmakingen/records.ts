/**
 * SRU records of officiële bekendmakingen → compact rows. A record is 3 to 500 KB because `gebiedsmarkering` carries
 * RD and WGS84 geometries (a gemeente outline can be a big MULTIPOLYGON): the meta tags are read from the record
 * without them, and a geometry is parsed only when a distance is asked.
 */
import { distanceToGeometry, parseWkt } from "../../lib/geo.ts";
import { attr, elements, text } from "../../lib/xml-scan.ts";
import { splitRecords, tagReader } from "../shared/koop-sru.ts";
import { ZOEK_HOST } from "./notes.ts";

const TAGS = [
  "dcterms:identifier",
  "dcterms:title",
  "dcterms:creator",
  "dcterms:date",
  "overheidwetgeving:publicatienaam",
  "overheidwetgeving:organisatietype",
  "overheidwetgeving:activiteit",
  "overheidwetgeving:datumEindeReactietermijn",
  "overheidwetgeving:terinzageleggingBG",
  "overheidwetgeving:geometrie",
  "overheidwetgeving:geometrielabel",
  "overheidwetgeving:straatnaam",
  "overheidwetgeving:huisnummer",
  "overheidwetgeving:huisletter",
  "overheidwetgeving:woonplaats",
  "gzd:preferredUrl",
  "gzd:url",
] as const;
const { all, first } = tagReader(TAGS);

const MARK = "overheidwetgeving:gebiedsmarkering";
const MARK_END = `</${MARK}>`;
/** The marker kinds with a location of their own; Gemeente and Woonplaats only name an area (and can be huge). */
const KINDS = ["Punt", "Vlak", "Lijn", "Adres"] as const;
/** Labels the publisher fills in when it has none. */
const GENERIC = /^(gebiedsmarkering|locatie|punt|vlak|lijn)(\s+\d+)?$/i;
const MAX_LOCATIES = 3;
const ITEM_URL = /<gzd:itemUrl manifestation="(pdf|html|xml)">([^<]+)</g;
/** `gzd:url` of older records is the PDF; only a URL of the xml manifestation is the text. */
const XML_PATH = /\/xml\/|\.xml(?:[?#]|$)/i;
const RUBRIEK_SCHEME = "OVERHEIDop.Rubriek";

/** What a search shows per publication. */
export interface Row {
  id: string;
  blad: string | null;
  datum: string | null;
  titel: string | null;
  organisatie: string | null;
  soort: string | null;
  activiteit: string | null;
  locatie: string | null;
  /** Metres from the bij point to the nearest marker (0 inside an area); only with bij. */
  afstandM?: number | null;
  reactieTot: string | null;
  url: string;
}

/** A row plus what reading the text needs. */
export interface Detail extends Row {
  organisatietype: string | null;
  terInzage: string | null;
  /** Every `dcterms:type` value: records up to ~2023 carry an old label and the rubriek. */
  types: string[];
  /** XML manifestation (the text); null when the record has none (older ones link a PDF). */
  xml: string | null;
  /** PDF, else HTML manifestation. */
  itemUrl: string | null;
}

interface Marker {
  label: string | null;
  wkt: string | null;
}

/** The record without its geometries: the tags we read are in the rest. */
function withoutMarkers(rec: string): string {
  const a = rec.indexOf(`<${MARK}`);
  const b = rec.lastIndexOf(MARK_END);
  return a < 0 || b < 0 ? rec : rec.slice(0, a) + rec.slice(b + MARK_END.length);
}

function addressLabel(inner: string): string | null {
  const straat = first(inner, "overheidwetgeving:straatnaam");
  if (!straat) return null;
  const nr = `${first(inner, "overheidwetgeving:huisnummer") ?? ""}${first(inner, "overheidwetgeving:huisletter") ?? ""}`;
  const plaats = first(inner, "overheidwetgeving:woonplaats");
  return `${nr ? `${straat} ${nr}` : straat}${plaats ? `, ${plaats}` : ""}`;
}

function markerOf(inner: string): Marker {
  const label = first(inner, "overheidwetgeving:geometrielabel") ?? addressLabel(inner);
  return { label: label && !GENERIC.test(label) ? label : null, wkt: first(inner, "overheidwetgeving:geometrie") };
}

/** Label and RD geometry of every marker, paired (they sit in the same child element). */
export function markers(rec: string): Marker[] {
  const out: Marker[] = [];
  for (const g of elements(rec, MARK)) for (const kind of KINDS) for (const el of elements(g.inner, `overheidwetgeving:${kind}`)) out.push(markerOf(el.inner));
  return out;
}

/** The distinct labels, in order: "Oudegracht 119, 3511AH Utrecht; …; +2". */
export function locatie(ms: readonly Marker[]): string | null {
  const labels = [...new Set(ms.flatMap((m) => (m.label ? [m.label] : [])))];
  if (!labels.length) return null;
  const shown = labels.slice(0, MAX_LOCATIES).join("; ");
  return labels.length > MAX_LOCATIES ? `${shown}; +${labels.length - MAX_LOCATIES}` : shown;
}

/** Planar RD metres from a point to the nearest Punt, Adres, Vlak or Lijn (0 inside a polygon); null without geometry. */
export function distanceM(ms: readonly Marker[], rd: { x: number; y: number }): number | null {
  let best = Infinity;
  for (const m of ms) {
    const g = m.wkt ? parseWkt(m.wkt) : null;
    if (g) best = Math.min(best, distanceToGeometry(g, rd.x, rd.y));
  }
  return Number.isFinite(best) ? Math.round(best) : null;
}

/** The PDF (else HTML) manifestation, and the XML one when there is one. */
function manifestations(rec: string): { itemUrl: string | null; xml: string | null } {
  const by = new Map<string, string>();
  for (const m of rec.matchAll(ITEM_URL)) if (!by.has(m[1] as string)) by.set(m[1] as string, m[2] as string);
  return { itemUrl: by.get("pdf") ?? by.get("html") ?? null, xml: by.get("xml") ?? null };
}

/** The text manifestation: the xml itemUrl, else `gzd:url` when its path says xml. */
function xmlOf(meta: string, fromItems: string | null): string | null {
  if (fromItems) return fromItems;
  const url = first(meta, "gzd:url");
  return url && XML_PATH.test(url) ? url : null;
}

/** All `dcterms:type` values in order and the rubriek (scheme OVERHEIDop.Rubriek, else the first value). */
function typesOf(meta: string): { types: string[]; soort: string | null } {
  const found = elements(meta, "dcterms:type").map((e) => ({ scheme: attr(e.open, "scheme"), value: text(e.inner) }));
  const types = found.map((t) => t.value).filter(Boolean);
  const rubriek = found.find((t) => t.scheme === RUBRIEK_SCHEME && t.value);
  return { types, soort: rubriek?.value ?? types[0] ?? null };
}

/** Distinct values (a record repeats `activiteit` per marker), comma-joined. */
function joined(values: readonly string[]): string | null {
  return values.length ? [...new Set(values)].join(", ") : null;
}

/** One SRU record (the fragment after `<record>`). `rd` adds `afstandM`. */
export function parseRecord(rec: string, rd?: { x: number; y: number }): Detail {
  const meta = withoutMarkers(rec);
  const id = first(meta, "dcterms:identifier") ?? "";
  const ms = markers(rec);
  const { types, soort } = typesOf(meta);
  const items = manifestations(rec);
  const row: Row = {
    id,
    blad: first(meta, "overheidwetgeving:publicatienaam"),
    datum: first(meta, "dcterms:date"),
    titel: first(meta, "dcterms:title"),
    organisatie: first(meta, "dcterms:creator"),
    soort,
    activiteit: joined(all(meta, "overheidwetgeving:activiteit")),
    locatie: locatie(ms),
    ...(rd ? { afstandM: distanceM(ms, rd) } : {}),
    reactieTot: first(meta, "overheidwetgeving:datumEindeReactietermijn"),
    // trb- records have no preferredUrl
    url: first(meta, "gzd:preferredUrl") ?? `${ZOEK_HOST}/${id}.html`,
  };
  return { ...row, organisatietype: first(meta, "overheidwetgeving:organisatietype"), terInzage: first(meta, "overheidwetgeving:terinzageleggingBG"), types, xml: xmlOf(meta, items.xml), itemUrl: items.itemUrl };
}

export function parseRecords(xml: string, rd?: { x: number; y: number }): Detail[] {
  return splitRecords(xml).map((r) => parseRecord(r, rd));
}

/** The search row of a detail (what is cached and shown). */
export function toRow(d: Detail): Row {
  const { organisatietype: _t, terInzage: _i, types: _y, xml: _x, itemUrl: _u, ...row } = d;
  return row;
}
