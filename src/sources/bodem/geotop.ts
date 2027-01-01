/**
 * TNO's model GeoTOP: the layers it expects under one point, read from the OPeNDAP server of dinodata.nl. Two small
 * GETs per 100 m cell: the .das (version and grid, which TNO says can shift) and one column. A model of 100 m cells, whose
 * file refers to terms that the rest of bodem does not have: every answer says both.
 */
import { Effect } from "effect";
import type { SourceUnavailable, UpstreamError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import type { Place, Punt } from "../shared/point.ts";
import { GEOTOP_BREAKER, GEOTOP_INFO_BREAKER, placeIn } from "./client.ts";
import { cachedCell, changed, citation, get, squareOf, type Model, type StoredCell } from "./dinodata.ts";
import { NAMES_VERSION } from "./geotop-codes.ts";
import { ARRAYS, LAYER_M, layersOf, parseColumn, parseMeta, type Column, type Meta, type Profile } from "./geotop-column.ts";
import { CELL_M, cellOf, type Cell } from "./tno-grid.ts";
import type { BodemFn } from "./types.ts";

const FILE = "https://www.dinodata.nl/opendap/GeoTOP/geotop.nc";
const MODEL: Model = { naam: "GeoTOP", key: "geotop", cited: { versie: "1.6.1", jaar: 2025 } };

const VOORWAARDEN =
  "Source: TNO Geologische Dienst Nederland. The file refers to www.dinoloket.nl for its terms; the disclaimer there allows personal, non-commercial use, otherwise prior written permission of TNO is needed: https://www.dinoloket.nl/disclaimer";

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

interface Stored extends StoredCell {
  meta: Meta;
  column?: Column;
}

/** The coordinates go along, so that the reply says which cell it is. */
function columnUrl(meta: Meta, cell: Cell): string {
  const voxels = `[0:1:${meta.nz - 1}]`;
  const data = ARRAYS.map((name) => `${name}.${name}[${cell.ix}][${cell.iy}]${voxels}`);
  return `${FILE}.ascii?${[`x[${cell.ix}]`, `y[${cell.iy}]`, `z${voxels}`, ...data].join(",")}`;
}

const fetchColumn = Effect.fn("bodem.geotopFetch")(function* (x: number, y: number): Effect.fn.Return<Stored, UpstreamError | SourceUnavailable, Upstream> {
  const meta = parseMeta(yield* get(`${FILE}.das`, "Attributes {", GEOTOP_INFO_BREAKER));
  if ("problem" in meta) return yield* changed(MODEL, `${FILE}.das`, meta.problem);
  const cell = cellOf(meta.value, x, y);
  if (!cell) return { meta: meta.value };
  const url = columnUrl(meta.value, cell);
  const column = parseColumn(yield* get(url, "Dataset:", GEOTOP_BREAKER), { x: cell.xVan, y: cell.yVan, z0: meta.value.z0, nz: meta.value.nz });
  if ("problem" in column) return yield* changed(MODEL, url, column.problem);
  return { meta: meta.value, cel: { xVan: cell.xVan, yVan: cell.yVan }, column: column.value };
});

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
  return { naam: "GeoTOP", versie: meta.versie, celM: CELL_M, laagM: LAYER_M, ...squareOf(cel), onderkantMNAP: meta.z0 };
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
    bron: citation(MODEL, stored.meta.versie),
  };
}

export const geotopProfile = Effect.fn("bodem.geotop")(function* (input: { locatie: string; diepteM: number }): BodemFn<GeotopResult> {
  const place = yield* placeIn(input.locatie);
  // the unrounded point: 0.1 m can cross a cell edge
  const { x, y } = place.precise;
  const stored = yield* cachedCell(MODEL, x, y, fetchColumn(x, y));
  return answerOf(place, stored, input.diepteM);
});
