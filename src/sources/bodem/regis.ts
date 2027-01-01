/**
 * TNO's hydrogeological model REGIS II: the layers it expects under one point, with how well each lets water through,
 * read from the OPeNDAP server of dinodata.nl. Two small GETs per 100 m cell: the .das (version and grid) and one
 * column. All values are the file's own. What is said about them comes from TNO 2019 R11654 (Totstandkomingsrapport
 * REGIS II, read 2027-01-01): scale 2.4.2, standard deviation 2.3, kD, c and limestone 5.7.6, units without values 5.7.7.
 */
import { Effect } from "effect";
import type { SourceUnavailable, UpstreamError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import type { Place, Punt } from "../shared/point.ts";
import { placeIn, REGIS_BREAKER, REGIS_INFO_BREAKER } from "./client.ts";
import { cachedCell, changed, citation, get, squareOf, type Model, type StoredCell } from "./dinodata.ts";
import { NAMES_VERSION } from "./regis-codes.ts";
import { ARRAYS, layersOf, parseColumn, parseMeta, type Column, type Layer, type Meta, type Profile } from "./regis-column.ts";
import { CELL_M, cellOf, type Cell } from "./tno-grid.ts";
import type { BodemFn } from "./types.ts";

const FILE = "https://www.dinodata.nl/opendap/REGIS/REGIS.nc";
const MODEL: Model = { naam: "REGIS II", key: "regis", cited: { versie: "2.2.3", jaar: 2025 } };
/** That report. */
const ABOUT = "https://www.broloket.nl/sites/default/files/Totstandkomingsrapport-REGIS-II.pdf";

/** The file has the licence "cc-by-", cut off, and names dinoloket.nl as its source and as the publisher's address (read 2027-01-01). */
const VOORWAARDEN =
  'Source: TNO Geologische Dienst Nederland. Two statements on its use: the national register lists REGIS II as CC0 without restrictions; the file says only "cc-by-" and names www.dinoloket.nl as its source, whose disclaimer allows personal, non-commercial use, otherwise prior written permission of TNO is needed: https://www.dinoloket.nl/disclaimer';

const BOVENKANT = "Ground level or water bottom in this cell of the model: vanM and totM count from it.";
const OUTSIDE_GRID = "The point is outside the grid of the model, which covers the Netherlands.";
const NOT_MODELLED = "REGIS II has no layers here: the open North Sea and places abroad are not modelled.";

const NOTES = [
  `A regional model (scale about 1:100,000), not a measurement: kh, kv, kD and c are estimates per layer. TNO calls it unsuited for a neighbourhood, a street or a building site without other data (${ABOUT}).`,
  "These values say how well water flows through a layer. They are not electrical conductivity (bodem_cpt, bodem_resistivity) and say nothing about salt or fresh water.",
  "null means that the file gives no value, never 0 and never impermeable: a sum of c or kD misses those layers. Sandy units have kh and kD, clayey, peaty and lignite units kv and c, complex units all four.",
  "kD counts only the part of a layer below the model's own groundwater table (not the GHG of bodem_place); c (resistance to vertical flow, thickness / kv) counts the whole layer.",
  "khSd and kvSd are the standard deviation of the model's estimate, which leaves out errors in the drillings. For units with few data TNO gives one value for the whole unit, so it is no local estimate.",
] as const;

/** Why TNO gives a unit no values. */
const WHY: Readonly<Record<string, string>> = {
  NUhlc: "Holocene layers, which vary too much for the number of drillings",
  NUgsc: "layers pushed up by land ice, which cannot be given sound values with the data there is",
};

interface Stored extends StoredCell {
  meta: Meta;
  column?: Column;
}

/** The coordinates and the layer names go along, so that the reply says what it is; `*` is the last layer. */
function columnUrl(cell: Cell): string {
  const data = ARRAYS.map((name) => `${name}.${name}[0:1:*][${cell.iy}][${cell.ix}]`);
  return `${FILE}.ascii?${[`x[${cell.ix}]`, `y[${cell.iy}]`, "layer", ...data].join(",")}`;
}

const fetchColumn = Effect.fn("bodem.regisFetch")(function* (x: number, y: number): Effect.fn.Return<Stored, UpstreamError | SourceUnavailable, Upstream> {
  const meta = parseMeta(yield* get(`${FILE}.das`, "Attributes {", REGIS_INFO_BREAKER));
  if ("problem" in meta) return yield* changed(MODEL, `${FILE}.das`, meta.problem);
  const cell = cellOf(meta.value, x, y);
  if (!cell) return { meta: meta.value };
  const url = columnUrl(cell);
  const column = parseColumn(yield* get(url, "Dataset:", REGIS_BREAKER), { x: cell.xVan, y: cell.yVan });
  if ("problem" in column) return yield* changed(MODEL, url, column.problem);
  return { meta: meta.value, cel: { xVan: cell.xVan, yVan: cell.yVan }, column: column.value };
});

/** Limestone: kD only, and that only below the groundwater table. */
function isLimestone(code: string): boolean {
  return code.startsWith("CK") && code.endsWith("q");
}

function above(value: number | null, sd: number | null): boolean {
  return value !== null && sd !== null && sd > value;
}

function codes(lagen: readonly Layer[], which: (l: Layer) => boolean): string {
  return lagen.filter(which).map((l) => l.eenheid).join(", ");
}

/** What the file leaves out, and why as far as TNO says. */
function missingNotes({ lagen, zonderWaarden }: Profile): string[] {
  const known = zonderWaarden.filter((z) => WHY[z.eenheid]).map((z) => `${z.eenheid} (${z.dikteM} m: ${WHY[z.eenheid]})`);
  const unknown = zonderWaarden.filter((z) => !WHY[z.eenheid] && !isLimestone(z.eenheid)).map((z) => `${z.eenheid} (${z.dikteM} m)`);
  const dry = codes(lagen, (l) => (l.khMPerDag ?? 0) > 0 && !l.kDM2PerDag);
  const noSd = codes(lagen, (l) => (l.khMPerDag !== null && l.khSdMPerDag === null) || (l.kvMPerDag !== null && l.kvSdMPerDag === null));
  return [
    ...(known.length ? [`TNO gives no values for ${known.join(" and ")}. That is missing knowledge: such a layer can hold clay as well as sand.`] : []),
    ...(unknown.length ? [`The file gives no values for ${unknown.join(", ")}, and no reason.`] : []),
    ...(dry ? [`kh without kD, or with kD 0 (${dry}): next to nothing of the layer lies below the groundwater table of the model. It is not impermeable.`] : []),
    ...(lagen.some((l) => isLimestone(l.eenheid)) ? ["Limestone has kD only, for the part below the groundwater table: TNO derives it for the limestone as a whole, where cracks count for more than the rock."] : []),
    ...(noSd ? [`No standard deviation for ${noSd}: not given, not 0.`] : []),
  ];
}

function between(joints: Profile["naden"]): string {
  return joints.map((n) => `${n.vanMNAP} and ${n.totMNAP} m NAP`).join(", and between ");
}

/** What holds for this column only; each sentence once. */
function columnNotes(p: Profile, versie: string): string[] {
  const wide = codes(p.lagen, (l) => above(l.khMPerDag, l.khSdMPerDag) || above(l.kvMPerDag, l.kvSdMPerDag));
  const gaps = between(p.naden.filter((n) => n.vanMNAP > n.totMNAP));
  const overlaps = between(p.naden.filter((n) => n.vanMNAP < n.totMNAP));
  const extra: [boolean, string][] = [
    [wide !== "", `Very uncertain, the standard deviation is larger than the value: ${wide}.`],
    [p.omgekeerd.length > 0, `Left out: ${p.omgekeerd.join(", ")}, whose top is below its bottom in the file, a known fault of some cells.`],
    [gaps !== "", `The file has no layer between ${gaps}.`],
    [(p.lagen[0]?.vanM ?? 0) < 0, "The first layer starts above the top of the model in this cell: vanM is negative."],
    [overlaps !== "", `Two layers of the file overlap between ${overlaps}.`],
    [p.nietGetoond > 0, `Deeper layers not shown: ${p.nietGetoond}. Leave diepteM out for all of them. A layer that starts above diepteM is given whole.`],
    [p.lagen.some((l) => l.naam === null), "naam null: the names of this tool do not have that code."],
    [versie !== NAMES_VERSION, `Unit names are those of REGIS II ${NAMES_VERSION}; the file is version ${versie}.`],
  ];
  const end = `The model ends at ${p.basisMNAP} m NAP here. What lies below is not modelled, which does not mean impermeable.`;
  return [...NOTES, end, ...missingNotes(p), ...extra.flatMap(([holdsHere, note]) => (holdsHere ? [note] : []))];
}

export interface RegisResult {
  locatie: string;
  punt: Punt;
  soortGegeven: "model";
  model: {
    naam: "REGIS II";
    versie: string;
    celM: number;
    /** Absent outside the grid. */
    cel?: { xVan: number; xTot: number; yVan: number; yTot: number };
  };
  bovenkantMNAP: number | null;
  bovenkant?: string;
  /** Absent when the whole column was asked for. */
  gevraagdeDiepteM?: number;
  bereiktM: number;
  /** Why there is no column. */
  reden?: string;
  lagen: Layer[];
  opmerkingen?: string[];
  voorwaarden: string;
  bron: string;
  /** The column in the file. */
  bestand?: string;
}

function answerOf(place: Place, stored: Stored, diepteM: number | undefined): RegisResult {
  const { meta, cel, column } = stored;
  const profile = column && layersOf(column, diepteM);
  const notes = [...place.notes, ...(profile ? columnNotes(profile, meta.versie) : [])];
  const cell = cel && cellOf(meta, cel.xVan, cel.yVan);
  return {
    locatie: place.naam,
    punt: place.punt,
    soortGegeven: "model",
    model: { naam: "REGIS II", versie: meta.versie, celM: CELL_M, ...squareOf(cel) },
    bovenkantMNAP: profile?.bovenkantMNAP ?? null,
    ...(profile ? { bovenkant: BOVENKANT } : {}),
    ...(diepteM === undefined ? {} : { gevraagdeDiepteM: diepteM }),
    bereiktM: profile?.bereiktM ?? 0,
    ...(profile ? {} : { reden: cel ? NOT_MODELLED : OUTSIDE_GRID }),
    lagen: profile?.lagen ?? [],
    ...(notes.length ? { opmerkingen: notes } : {}),
    voorwaarden: VOORWAARDEN,
    bron: citation(MODEL, meta.versie),
    ...(cell ? { bestand: columnUrl(cell) } : {}),
  };
}

export const regisProfile = Effect.fn("bodem.regis")(function* (input: { locatie: string; diepteM?: number | undefined }): BodemFn<RegisResult> {
  const place = yield* placeIn(input.locatie);
  // the unrounded point: 0.1 m can cross a cell edge
  const { x, y } = place.precise;
  const stored = yield* cachedCell(MODEL, x, y, fetchColumn(x, y));
  return answerOf(place, stored, input.diepteM);
});
