/**
 * TNO's model GeoTOP: the layers it expects under one point, read from the OPeNDAP server of dinodata.nl. Two small
 * GETs per 100 m cell: the .das (version and grid, which TNO says can shift) and one column. A model of 100 m cells, whose
 * file refers to terms that the rest of bodem does not have: every answer says both.
 */
import { Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { SourceUnavailable, UpstreamError } from "../../core/errors.ts";
import { Upstream } from "../../core/http/upstream.ts";
import type { Place, Punt } from "../shared/point.ts";
import { DAY_S, GEOTOP, GEOTOP_BREAKER, GEOTOP_INFO_BREAKER, placeIn, SOURCE } from "./client.ts";
import { NAMES_VERSION } from "./geotop-codes.ts";
import { ARRAYS, CELL_M, cellOf, LAYER_M, layersOf, parseColumn, parseMeta, type Cell, type Column, type Meta, type Profile } from "./geotop-column.ts";
import type { BodemFn } from "./types.ts";

const FILE = "https://www.dinodata.nl/opendap/GeoTOP/geotop.nc";
const CACHE_DAYS = 7;
const SERVER = "GeoTOP server (dinodata.nl)";
const OTHERS = "the other bodem tools do not use it";

const VOORWAARDEN =
  "Source: TNO Geologische Dienst Nederland. The file refers to www.dinoloket.nl for its terms; the disclaimer there allows personal, non-commercial use, otherwise prior written permission of TNO is needed: https://www.dinoloket.nl/disclaimer";
/** The version TNO's citation form is known for, with its year. */
const CITED = { versie: "1.6.1", jaar: 2025 } as const;
const VIEWER = "https://www.dinoloket.nl/ondergrondmodellen/kaart";

const BOVENKANT = "Ground level or water bottom in this cell of the model, the mean of the cell: vanM and totM count from it.";
const OUTSIDE_GRID = "The point is outside the grid of the model, which does not reach South Limburg, the open North Sea or most places abroad.";
const NOT_MODELLED = "GeoTOP has no model here: parts of Flevoland, the east and the north, the open North Sea and abroad are not modelled.";

/** The BRO's own page on the model and its use. */
const ABOUT = "https://basisregistratieondergrond.nl/inhoud-bro/registratieobjecten/modellen/geotop-gtm/";

const NOTES = [
  `A model, not a measurement: without other data it is not suited for local use, such as one street or building (${ABOUT}).`,
  "grondsoort is assigned by TNO (Soares algorithm, which keeps the share of each class right), so it is not always the class with the highest chance. waarschijnlijker names another class when its mean chance over the layer is higher; null does not mean that every 0.5 m shows its likeliest class.",
  "Onzekerheid runs from 0 (certain) to 1, onzekerheidEenheid can exceed 1. 100 % or onzekerheid 0 is what the model gives, not proof: a drilling in the cell can differ.",
  "The ground at the point can differ from bovenkantMNAP by metres: compare with a drilling or bodem_place in m NAP, not in depth. Measured layers: bodem_nearby soort=boring, then bodem_drilling.",
] as const;
/** Said by TNO of v1.6.1. The file does not tell in which model area a cell lies. */
const QUALITY = { versie: "1.6.1", note: "The model areas Zuid-Holland, Noord-Holland and Rivierengebied do not yet meet the BRO's quality rules, says TNO (https://www.dinoloket.nl/detaillering-van-de-bovenste-lagen-met-geotop)." } as const;
/** The BRO catalogue's own limit of the lithology classes. */
const GOOD_TO_M = 30;

interface Stored {
  meta: Meta;
  /** Corner of the cell; absent outside the grid, where no column is asked. */
  cel?: { xVan: number; yVan: number };
  column?: Column;
}

/** A file we do not know: never counted and never answered from the cache, like a changed map service. */
function changed(url: string, problem: string): UpstreamError {
  return new UpstreamError({ source: SOURCE, status: 200, message: `the GeoTOP file changed: ${problem}`, url, reason: "refused" });
}

/** An OPeNDAP reply starts with `start`; its error bodies and web pages do not. */
const get = Effect.fn("bodem.geotopGet")(function* (url: string, start: string, breakerKey: string): Effect.fn.Return<string, UpstreamError | SourceUnavailable, Upstream> {
  const up = yield* Upstream;
  return yield* up.text({
    source: SOURCE,
    url,
    breakerKey,
    ...GEOTOP,
    acceptBody: (body) => body.startsWith(start),
    acceptBodyMessage: "not the OPeNDAP reply we know",
  });
});

/** The coordinates go along, so that the reply says which cell it is. */
function columnUrl(meta: Meta, cell: Cell): string {
  const voxels = `[0:1:${meta.nz - 1}]`;
  const data = ARRAYS.map((name) => `${name}.${name}[${cell.ix}][${cell.iy}]${voxels}`);
  return `${FILE}.ascii?${[`x[${cell.ix}]`, `y[${cell.iy}]`, `z${voxels}`, ...data].join(",")}`;
}

const fetchColumn = Effect.fn("bodem.geotopFetch")(function* (x: number, y: number): Effect.fn.Return<Stored, UpstreamError | SourceUnavailable, Upstream> {
  const meta = parseMeta(yield* get(`${FILE}.das`, "Attributes {", GEOTOP_INFO_BREAKER));
  if ("problem" in meta) return yield* changed(`${FILE}.das`, meta.problem);
  const cell = cellOf(meta.value, x, y);
  if (!cell) return { meta: meta.value };
  const url = columnUrl(meta.value, cell);
  const column = parseColumn(yield* get(url, "Dataset:", GEOTOP_BREAKER), { x: cell.xVan, y: cell.yVan, z0: meta.value.z0, nz: meta.value.nz });
  if ("problem" in column) return yield* changed(url, column.problem);
  return { meta: meta.value, cel: { xVan: cell.xVan, yVan: cell.yVan }, column: column.value };
});

/** The point lies in the stored corner's cell, or outside the stored grid: checked on every read of the cache. */
function holds(stored: Stored, x: number, y: number): boolean {
  if (!stored.cel) return cellOf(stored.meta, x, y) === undefined;
  return stored.cel.xVan === Math.floor(x / CELL_M) * CELL_M && stored.cel.yVan === Math.floor(y / CELL_M) * CELL_M;
}

/** An outage here must not read as "bodem is down": the failure names the server. */
function named(e: UpstreamError | SourceUnavailable): UpstreamError | SourceUnavailable {
  if (e._tag === "SourceUnavailable") return new SourceUnavailable({ source: `${SERVER.slice(0, -1)}; ${OTHERS})`, until: e.until });
  return new UpstreamError({ source: e.source, status: e.status, reason: e.reason, ...(e.url ? { url: e.url } : {}), message: `${SERVER}: ${e.message}; ${OTHERS}` });
}

function columnAt(x: number, y: number) {
  return Effect.gen(function* () {
    const cache = yield* Cache;
    const key = `geotop:${Math.floor(x / CELL_M)}:${Math.floor(y / CELL_M)}`;
    return yield* cache.cached({ source: SOURCE, key, ttlSeconds: CACHE_DAYS * DAY_S, valid: (s: Stored) => holds(s, x, y) }, fetchColumn(x, y)).pipe(Effect.mapError(named));
  });
}

function citation(versie: string): string {
  const year = versie === CITED.versie ? ` (${CITED.jaar})` : "";
  // a title we could not read a number from is given whole
  const named = /^\d/.test(versie) ? `v${versie}` : `(${versie})`;
  return `TNO - GDN${year} BRO GeoTOP ${named}, ${VIEWER}`;
}

/** What holds for this profile only; each sentence once. */
function profileNotes(p: Profile, versie: string, asked: number): string[] {
  const gaps = p.gaten.map((g) => `from ${g.vanMNAP} to ${g.totMNAP} m NAP`).join(" and ");
  const extra: [boolean, string][] = [
    [versie === QUALITY.versie, QUALITY.note],
    [p.bereiktM > GOOD_TO_M, `The BRO catalogue says that the quality of grondsoort drops strongly below ${GOOD_TO_M} m.`],
    [p.gaatDoor, "The last layer goes on below the cut."],
    [p.bereiktM < asked, `The model ends at ${p.basisMNAP} m NAP here.`],
    [p.gaten.length > 0, `No model data ${gaps}.`],
    [p.onbekend, "A number instead of a name: the names of this tool do not have it."],
    [versie !== NAMES_VERSION, `Unit names are those of GeoTOP ${NAMES_VERSION}; the file is version ${versie}.`],
  ];
  return [...NOTES, ...extra.flatMap(([holdsHere, note]) => (holdsHere ? [note] : []))];
}

export interface GeotopResult {
  locatie: string;
  punt: Punt;
  soortGegeven: "model";
  model: {
    naam: "GeoTOP";
    versie: string;
    celM: number;
    laagM: number;
    /** Absent outside the grid. */
    cel?: { xVan: number; xTot: number; yVan: number; yTot: number };
    onderkantMNAP: number;
  };
  bovenkantMNAP: number | null;
  bovenkant?: string;
  gevraagdeDiepteM: number;
  bereiktM: number;
  /** Why there is no column. */
  reden?: string;
  lagen: Profile["lagen"];
  eenheden: Profile["eenheden"];
  perGrondsoort: Profile["perGrondsoort"];
  opmerkingen?: string[];
  voorwaarden: string;
  bron: string;
}

function modelOf({ meta, cel }: Stored): GeotopResult["model"] {
  const square = cel ? { cel: { xVan: cel.xVan, xTot: cel.xVan + CELL_M, yVan: cel.yVan, yTot: cel.yVan + CELL_M } } : {};
  return { naam: "GeoTOP", versie: meta.versie, celM: CELL_M, laagM: LAYER_M, ...square, onderkantMNAP: meta.z0 };
}

const NO_PROFILE = { bovenkantMNAP: null, bereiktM: 0, lagen: [], eenheden: [], perGrondsoort: [] } as const;

function answerOf(place: Place, stored: Stored, diepteM: number): GeotopResult {
  const profile = stored.column && layersOf(stored.column, stored.meta.z0, diepteM);
  const notes = [...place.notes, ...(profile ? profileNotes(profile, stored.meta.versie, diepteM) : [])];
  const { bovenkantMNAP, bereiktM, lagen, eenheden, perGrondsoort } = profile ?? { ...NO_PROFILE, lagen: [], eenheden: [], perGrondsoort: [] };
  return {
    locatie: place.naam,
    punt: place.punt,
    soortGegeven: "model",
    model: modelOf(stored),
    bovenkantMNAP,
    ...(profile ? { bovenkant: BOVENKANT } : {}),
    gevraagdeDiepteM: diepteM,
    bereiktM,
    ...(profile ? {} : { reden: stored.cel ? NOT_MODELLED : OUTSIDE_GRID }),
    lagen,
    eenheden,
    perGrondsoort,
    ...(notes.length ? { opmerkingen: notes } : {}),
    voorwaarden: VOORWAARDEN,
    bron: citation(stored.meta.versie),
  };
}

export const geotopProfile = Effect.fn("bodem.geotop")(function* (input: { locatie: string; diepteM: number }): BodemFn<GeotopResult> {
  const place = yield* placeIn(input.locatie);
  // the unrounded point: 0.1 m can cross a cell edge
  const stored = yield* columnAt(place.precise.x, place.precise.y);
  return answerOf(place, stored, input.diepteM);
});
