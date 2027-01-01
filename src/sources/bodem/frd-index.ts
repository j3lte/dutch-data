/**
 * Which wells have a formation resistance dossier (FRD). BRO's FRD API finds dossiers by id or by owner only, never by
 * place, so the places come with the tool: the committed output of scripts/bodem-frd.ts.
 */
import { Context } from "effect";
import { metres } from "../../lib/geo.ts";
import json from "./frd-seed.json" with { type: "json" };

/**
 * frd, gmw, tube, lat, lon, first and last measurement, number of measurements, highest and lowest measured height,
 * ground level and reference point of the well. Dates and heights are null without measurements; the last two are
 * null when PDOK does not give them.
 */
export type SeedRow = readonly [
  frd: string,
  gmw: string,
  buis: number | null,
  lat: number,
  lon: number,
  eerste: string | null,
  laatste: string | null,
  metingen: number,
  hoogste: number | null,
  laagste: number | null,
  maaiveld: number | null,
  referentie: string | null,
];

/**
 * Why PDOK gives no position for a well: the record of a deregistered well without one, another record without one,
 * or no record at all.
 */
export type GeenPlaats = "verwijderd" | "zonderPositie" | "geenGegevens";

export type Unplaced = readonly [frd: string, metingen: number, reden: GeenPlaats];

export interface FrdSeed {
  /** Day of the oldest answer that the rows were read from. */
  gecontroleerd: string;
  /** KvK numbers of the owners that have dossiers, to ask each for its ids. Not for an answer. */
  bronhouders: readonly string[];
  /** Dossiers of a well without a known position: they exist, but no search by place can find them. */
  zonderPlaats: readonly Unplaced[];
  /** Dossiers that BRO has deregistered: no rows, but known, so they are not reported as new. */
  uitRegistratie: readonly string[];
  dossiers: readonly SeedRow[];
}

/** A reference, so that tests can run on a seed of their own. */
export const FrdIndex = Context.Reference<FrdSeed>("dutch-data/bodem/FrdIndex", { defaultValue: () => json as unknown as FrdSeed });

export interface Dossier {
  frd: string;
  gmw: string;
  buis: number | null;
  afstandM: number;
  eersteMeting: string | null;
  laatsteMeting: string | null;
  metingen: number;
  hoogste: number | null;
  laagste: number | null;
  maaiveld: number | null;
  referentie: string | null;
}

/** Those with measurements first (more than half have none), then nearest. */
function order(a: Dossier, b: Dossier): number {
  return Number(b.metingen > 0) - Number(a.metingen > 0) || a.afstandM - b.afstandM || a.frd.localeCompare(b.frd);
}

/** All dossiers by usefulness and distance from a point. */
export function dossiersFrom(seed: FrdSeed, punt: { lat: number; lon: number }): Dossier[] {
  return seed.dossiers
    .map(([frd, gmw, buis, lat, lon, eersteMeting, laatsteMeting, metingen, hoogste, laagste, maaiveld, referentie]) => ({ frd, gmw, buis, afstandM: Math.round(metres(punt, { lat, lon })), eersteMeting, laatsteMeting, metingen, hoogste, laagste, maaiveld, referentie }))
    .toSorted(order);
}

/** Most dossiers that bodem_nearby lists. */
const LISTED = 10;

export type ListedDossier = Pick<Dossier, "frd" | "gmw" | "buis" | "afstandM" | "eersteMeting" | "laatsteMeting" | "metingen">;

const READ_FILLED = "The dates and numbers of measurements are as on that date. bodem_resistivity reads one: the electrical resistance over depth, for fresh or salt groundwater.";
const READ_EMPTY = "Dossiers are often filled long after registration: bodem_resistivity reads one by id for today's state.";

/** How many of the dossiers, as the subject and verb of the note. */
function measuredOnDate(filled: number, found: number): string {
  if (found === 1) return filled === 1 ? "it had" : "it had no";
  return `${filled === 0 ? "none" : filled} of them had`;
}

/** The dossiers in a circle for the well list of bodem_nearby, with the note that dates them; nothing when there are none. */
export function dossiersInCircle(seed: FrdSeed, punt: { lat: number; lon: number }, straalM: number): { formatieweerstand: ListedDossier[]; note: string } | undefined {
  const found = dossiersFrom(seed, punt).filter((d) => d.afstandM <= straalM);
  if (found.length === 0) return undefined;
  const formatieweerstand = found.slice(0, LISTED).map(({ frd, gmw, buis, afstandM, eersteMeting, laatsteMeting, metingen }) => ({ frd, gmw, buis, afstandM, eersteMeting, laatsteMeting, metingen }));
  const count = found.length === 1 ? "1 BRO formation resistance dossier (FRD) lies" : `${found.length} BRO formation resistance dossiers (FRD) lie`;
  const listed = found.length > LISTED ? `, formatieweerstand lists ${LISTED}` : "";
  const filled = found.filter((d) => d.metingen > 0).length;
  const note = `${count} in this circle, counted on ${seed.gecontroleerd}; ${measuredOnDate(filled, found.length)} measurements on that date${listed}. ${filled > 0 ? READ_FILLED : READ_EMPTY}`;
  return { formatieweerstand, note };
}
