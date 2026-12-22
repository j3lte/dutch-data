/**
 * `dutch_data_map`: a direct URL to a boundary map (GeoJSON or TopoJSON) of one Dutch region type and year, never the
 * file itself. The files are made by the cartomap project (github.com/cartomap/nl) from CBS's gebiedsindelingen and
 * published on GitHub Pages; the tool only links to them and says who made them. Two modes: a type (or an alias of one)
 * gives its URL, anything else lists the types, filtered on a word.
 */
import { Clock, Effect, Schema } from "effect";
import { inputError, isFallbackEligible, ToolInputError } from "../../core/errors.ts";
import { oneOfDefault, optInt, optStr } from "../../core/schema.ts";
import { defineTool } from "../../core/tool.ts";
import { fold, nearest } from "../../lib/closest.ts";
import { dayAt } from "../../lib/dates.ts";
import { headFile, loadCatalog, type Catalog, type Head } from "./catalog.ts";
import { CARTOMAP_BASE, compactYears, expandYears, fileUrl, type Formaat, type Projectie, type RecordedType } from "./index-csv.ts";
import { RECORDED, RECORDED_DATE } from "./recorded-index.ts";
import { JOIN_TEXT, REGIO_INFO, resolveRegio, type RegioInfo } from "./regions.ts";

export interface MapInput {
  regio?: string;
  jaar?: number;
  projectie: Projectie;
  formaat: Formaat;
}

const PROJECTIES = ["wgs84", "rd"] as const;
const FORMATEN = ["geojson", "topojson"] as const;

const NOT_DESCRIBED = "niet beschreven";

const ATTRIBUTIE =
  "Grenzen: CBS-gebiedsindelingen (postcode4: CBS-postcodestatistieken), op PDOK gepubliceerd onder CC BY 4.0. " +
  "Bestanden: cartomap (github.com/cartomap/nl), vereenvoudigd; de repository heeft geen licentiebestand, deze tool geeft alleen de link.";

/** The official, exacter route: PDOK's CBS gebiedsindelingen (layers exist from 2016), through overheid_query. */
const PDOK_OGC = "overheid_query dataset https://api.pdok.nl/cbs/gebiedsindelingen/ogc/v1";

function pdokRoute(regio: string, jaar: number | "<jaar>"): string {
  const info = REGIO_INFO[regio];
  if (info?.pdok) return info.pdok.replace("<jaar>", String(jaar));
  return `${PDOK_OGC}, layer ${regio}_gegeneraliseerd, filter jaarcode=${jaar}, geo true (vanaf 2016)`;
}

function kb(bytes: number): number {
  return Math.max(1, Math.round(bytes / 1024));
}

function newest(years: readonly number[]): number {
  return years[years.length - 1] as number;
}

interface Chosen {
  jaar: number;
  /** Set when the default was not simply the newest year. */
  opmerking?: string;
}

/**
 * The year when none is asked: the newest one in force, so not after the current year in Amsterdam. The index already
 * lists next year's division, which lacks gemeenten that still exist.
 */
function defaultYear(years: readonly number[], current: number): Chosen {
  const inForce = years.filter((y) => y <= current);
  if (inForce.length === 0) {
    const first = years[0] as number;
    return { jaar: first, opmerking: `Nog geen kaart voor ${current} of eerder: ${first} is de vroegste.` };
  }
  const later = years.slice(inForce.length);
  return { jaar: newest(inForce), ...(later.length > 0 ? { opmerking: `${compactYears(later)} bestaat ook (nog niet van kracht).` } : {}) };
}

// ---------- which type a word means ----------

/** A live type the word names exactly (a type regions.ts does not describe yet), else a described type or alias. */
function pickRegio(catalog: Catalog, word: string): string | undefined {
  const exact = word.trim().toLowerCase();
  if (catalog.years.has(exact)) return exact;
  const regio = resolveRegio(word);
  return regio !== undefined && catalog.years.has(regio) ? regio : undefined;
}

function unknownType(catalog: Catalog, word: string): ToolInputError {
  const near = nearest(word, [...catalog.years.keys()]);
  const hint = near.length > 0 ? `Did you mean ${near.join(" or ")}? ` : "";
  return inputError(`No region type matches "${word}".`, `${hint}Call without \`regio\` to list the types, or pass a search word (e.g. politie, zorg).`);
}

// ---------- list ----------

interface Typed {
  regio: string;
  info: RegioInfo | undefined;
  years: readonly number[];
}

function typesOf(catalog: Catalog): Typed[] {
  return [...catalog.years.keys()].sort().map((regio) => ({ regio, info: REGIO_INFO[regio], years: catalog.years.get(regio) ?? [] }));
}

/** Folded name and description of each type, built once per call: the word is folded once too. */
function matchesWord(t: Typed, needle: string): boolean {
  return fold(t.regio).includes(needle) || fold(t.info?.wat ?? "").includes(needle);
}

function codeOf(info: RegioInfo): string {
  return info.prefix === undefined ? `postcode (${info.voorbeeld})` : `${info.prefix} (${info.voorbeeld})`;
}

/** The recorded numbers, only when they are for the newest year the live index lists. */
function recordedFor(t: Typed): RecordedType | undefined {
  const r = RECORDED[t.regio];
  return r !== undefined && r.jaar === newest(t.years) ? r : undefined;
}

function rowOf(t: Typed): Record<string, unknown> {
  const rec = recordedFor(t);
  return {
    regio: t.regio,
    wat: t.info?.wat ?? NOT_DESCRIBED,
    ...(t.info ? { code: codeOf(t.info) } : {}),
    jaren: compactYears(t.years),
    ...(rec ? { features: rec.features, geojson_kb: kb(rec.bytes.wgs84.geojson), topojson_kb: kb(rec.bytes.wgs84.topojson) } : {}),
    ...(t.info ? { actueel: t.info.actueel } : {}),
  };
}

function indexNote(catalog: Catalog): string {
  return catalog.live ? `live, opgehaald ${catalog.datum}` : `opgenomen kopie van ${catalog.datum} (cartomap.github.io onbereikbaar)`;
}

function listWith(catalog: Catalog, word: string | undefined): Effect.Effect<Record<string, unknown>, ToolInputError> {
  const all = typesOf(catalog);
  const needle = word === undefined ? "" : fold(word);
  const shown = needle === "" ? all : all.filter((t) => matchesWord(t, needle));
  if (shown.length === 0) return Effect.fail(unknownType(catalog, word ?? ""));
  return Effect.succeed({
    index: indexNote(catalog),
    typen: shown.map(rowOf),
    gebruik: "dutch_data_map regio=<regio> [jaar] [projectie] [formaat] geeft de URL",
    ...(catalog.live ? {} : { pdok: `Exactere grenzen: ${pdokRoute("<regio>", "<jaar>")}` }),
    bron: `${CARTOMAP_BASE}/`,
    attributie: ATTRIBUTIE,
  });
}

// ---------- get ----------

/** The closest years below and above `jaar`, and the whole range, for the error of a year the type lacks. */
function yearError(regio: string, jaar: number, years: readonly number[]): ToolInputError {
  const below = years.filter((y) => y < jaar).at(-1);
  const above = years.find((y) => y > jaar);
  const near = [below, above].filter((y): y is number => y !== undefined).join(" and ");
  return inputError(`${regio} has no map for ${jaar}.`, `Nearest years: ${near}. Years available: ${compactYears(years)}.`);
}

function sleutelOf(info: RegioInfo | undefined): string {
  if (info?.prefix === undefined && info !== undefined) return "postcode (getal)";
  return `statcode, bv. ${info?.voorbeeld ?? "GM0014"}; jrstatcode = jaar + statcode; statnaam = naam`;
}

function koppelenOf(info: RegioInfo | undefined): string {
  const joins = (info?.koppelen ?? []).map((j) => JOIN_TEXT[j]);
  return joins.length > 0 ? joins.join("; ") : "geen tool van deze server";
}

const PROJECTIE_KEUZE = "wgs84 = EPSG:4326 lengte/breedte, voor webkaarten als Leaflet, MapLibre en D3; rd = EPSG:28992 Rijksdriehoeksstelsel, om te combineren met andere RD-data of GIS.";
const FORMAAT_KEUZE = "geojson werkt overal; topojson is kleiner maar heeft een TopoJSON-lezer nodig, zoals topojson-client.";
const JAAR_KEUZE = "Neem het jaar van je cijfers: gemeenten en codes veranderen met herindelingen.";
const LET = "Vereenvoudigd (mapshaper) voor kaarten van heel Nederland, niet om in te zoomen.";

/** What the HEAD told: the size, or a note when the site could not be asked. */
interface Seen {
  bytes?: number;
  opmerking?: string;
}

function recordedNote(): string {
  return `Bestaan en grootte niet gecontroleerd: cartomap.github.io gaf geen antwoord; de URL komt uit de opgenomen index van ${RECORDED_DATE}.`;
}

/** The file's recorded size, when the recorded numbers are for this very year. */
function recordedBytes(regio: string, jaar: number, p: Projectie, f: Formaat): number | undefined {
  const r = RECORDED[regio];
  return r !== undefined && r.jaar === jaar ? r.bytes[p][f] : undefined;
}

/** True when the recorded index lists this file's (type, year). */
function inRecorded(regio: string, jaar: number): boolean {
  const r = RECORDED[regio];
  return r !== undefined && expandYears(r.jaren).includes(jaar);
}

function notFound(path: string, regio: string, years: readonly number[]): ToolInputError {
  return inputError(`${path} does not exist.`, `${regio} years: ${compactYears(years)}. Try another jaar, projectie or formaat.`);
}

/** The HEAD of the file; a failure of the site falls back on the recorded index when it knows the file. */
function check(catalog: Catalog, regio: string, jaar: number, input: MapInput, years: readonly number[]) {
  const path = `${input.projectie}/${regio}_${jaar}.${input.formaat}`;
  const fromRecord = (): Seen => {
    const bytes = recordedBytes(regio, jaar, input.projectie, input.formaat);
    return { ...(bytes === undefined ? {} : { bytes }), opmerking: recordedNote() };
  };
  // the site is known to be down (the index came from the recorded copy): no request that will only fail
  if (!catalog.live) return Effect.succeed<Seen>({});
  return headFile(path).pipe(
    Effect.flatMap((head: Head) => (head.bestaat ? Effect.succeed<Seen>(head.bytes === undefined ? {} : { bytes: head.bytes }) : Effect.fail(notFound(path, regio, years)))),
    Effect.catchIf(
      (e) => isFallbackEligible(e) && inRecorded(regio, jaar),
      () => Effect.succeed(fromRecord()),
    ),
  );
}

function resultOf(catalog: Catalog, regio: string, { jaar, opmerking }: Chosen, input: MapInput, seen: Seen): Record<string, unknown> {
  const info = REGIO_INFO[regio];
  const rec = RECORDED[regio];
  const remarks = [opmerking, seen.opmerking].filter((r) => r !== undefined).join(" ");
  return {
    url: fileUrl(regio, jaar, input.projectie, input.formaat),
    regio,
    jaar,
    projectie: input.projectie,
    formaat: input.formaat,
    wat: info?.wat ?? NOT_DESCRIBED,
    ...(rec && rec.jaar === jaar ? { features: rec.features } : {}),
    ...(seen.bytes === undefined ? {} : { grootte_kb: kb(seen.bytes) }),
    sleutel: sleutelOf(info),
    koppelen: koppelenOf(info),
    ...(input.formaat === "topojson" ? { topojson_object: regio === "postcode4" ? `postcode4_${jaar}` : `${regio}_gegeneraliseerd` } : {}),
    projectie_keuze: PROJECTIE_KEUZE,
    formaat_keuze: FORMAAT_KEUZE,
    jaar_keuze: JAAR_KEUZE,
    let: `${LET} Exacter: ${pdokRoute(regio, jaar)}.`,
    ...(remarks ? { opmerking: remarks } : {}),
    ...(catalog.live ? {} : { index: indexNote(catalog) }),
    bron: `${CARTOMAP_BASE}/`,
    attributie: ATTRIBUTIE,
  };
}

const getWith = Effect.fn("app.map.getWith")(function* (catalog: Catalog, input: MapInput) {
  const regio = pickRegio(catalog, input.regio ?? "");
  if (regio === undefined) return yield* unknownType(catalog, input.regio ?? "");
  const years = catalog.years.get(regio) ?? [];
  const current = Number(dayAt(yield* Clock.currentTimeMillis).slice(0, 4));
  const chosen = input.jaar === undefined ? defaultYear(years, current) : { jaar: input.jaar };
  const { jaar } = chosen;
  if (!years.includes(jaar)) return yield* yearError(regio, jaar, years);
  const seen = yield* check(catalog, regio, jaar, input, years);
  return resultOf(catalog, regio, chosen, input, seen);
});

// ---------- entry points ----------

/** The list of types, filtered on a word (type name and description, case and accents ignored). */
export const mapList = Effect.fn("app.map.list")(function* (word: string | undefined) {
  return yield* listWith(yield* loadCatalog(), word);
});

/** The URL of one map. `regio` is a type or an alias of one; the year defaults to the one in force now. */
export const mapGet = Effect.fn("app.map.get")(function* (input: MapInput) {
  return yield* getWith(yield* loadCatalog(), input);
});

/** `regio` names a type: its URL. Otherwise (nothing, or a search word): the list. */
export const dutchDataMap = Effect.fn("app.map.dutchDataMap")(function* (input: MapInput) {
  const catalog = yield* loadCatalog();
  const word = input.regio?.trim();
  if (word !== undefined && word !== "" && pickRegio(catalog, word) !== undefined) return yield* getWith(catalog, input);
  return yield* listWith(catalog, word);
});

export const mapTool = defineTool({
  name: "dutch_data_map",
  title: "Boundary maps of the Netherlands",
  description:
    "Boundary map of the Netherlands (kaart, grenzen) as GeoJSON or TopoJSON: returns a direct download URL, never the file. " +
    "Gemeenten, provincies, wijken, buurten, COROP, veiligheids-, GGD-, politie-, arbeidsmarktregio's and more, 1995 to now. " +
    "Join `statcode` (GM0014) to cbs_query/politie codes. No `regio` lists every type and what it is.",
  parameters: Schema.Struct({
    regio: optStr("Region type, e.g. gemeente, provincie, wijk; a search word lists matching types.", { trim: true }),
    jaar: optInt("Year of the division; default this year. Take the year of your figures.", { min: 1990, max: 2100 }),
    projectie: oneOfDefault("wgs84 (lon/lat, web maps) or rd (EPSG:28992).", PROJECTIES, "wgs84"),
    formaat: oneOfDefault("geojson, or topojson (smaller).", FORMATEN, "geojson"),
  }),
  readOnly: true,
  alwaysLoad: true,
  positional: ["regio"],
  handler: (input) => dutchDataMap(input),
});

