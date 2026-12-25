/**
 * One drilling: what the object says about place, date, depth and height, and the layers of the log that covers most
 * depth. A BHR id does not tell its register, so without one the three are asked in turn.
 */
import { Effect, Result } from "effect";
import { inputError, type SourceUnavailable, type UpstreamError } from "../../core/errors.ts";
import { boundRows } from "../../lib/output.ts";
import { puntFromWgs84, type Punt } from "../shared/point.ts";
import { drillingObject, objectUrl } from "./bro.ts";
import { BRON_BRO } from "./client.ts";
import { blocks, chooseLog, mergeLayers, parseLogs, value, type Layer, type Log } from "./layers.ts";
import type { BodemFn } from "./types.ts";
import { NOTE_IMBRO_A, type Register } from "./objects.ts";

/** Spelled as bodem_nearby returns them. */
export const DRILLING_REGISTERS = ["BHR-GT", "BHR-P", "BHR-G"] as const;
export type DrillingRegister = (typeof DRILLING_REGISTERS)[number];

export interface DrillingInput {
  bhr: string;
  register?: DrillingRegister;
}

/** Long-term levels (GHG, GLG) that the describer of the shown profile read from the colour and rust stains of the profile. */
export interface ProfileWater {
  soortGegeven: "schatting";
  ghgMOnderReferentiepunt: number | null;
  glgMOnderReferentiepunt: number | null;
  grondwatertrap: string | null;
}

export interface DrillingResult {
  bhr: string;
  register: string;
  soortGegeven: "meting";
  punt: Punt | null;
  datum: string | null;
  einddiepteM: number | null;
  referentiepunt: string | null;
  hoogteMNAP: number | null;
  hoogteMethode: string | null;
  grondwaterTijdensBorenMOnderReferentiepunt: number | null;
  grondwaterInProfiel?: ProfileWater;
  kwaliteitsregime: string | null;
  inOnderzoek?: boolean;
  beschrijving: string | null;
  andereBeschrijvingen?: { beschrijving: string; lagen: number }[];
  /** Layers after merging, when not all of them are listed. */
  lagenTotaal?: number;
  lagen: Layer[];
  link: string;
  opmerkingen?: string[];
  bron: string;
}

const KEY: Record<DrillingRegister, Register> = { "BHR-GT": "bhrgt", "BHR-P": "bhrp", "BHR-G": "bhrg" };
const ID = /^BHR\d{12}$/;
/** About 500 layers; the longest sampled log had under 200. */
const LAYER_BYTES = 60_000;

interface Found {
  register: DrillingRegister;
  xml: string;
}

/** The first register that holds the id. A failure only counts when no other register has it: it might hold it. */
const find = Effect.fn("bodem.drillingFind")(function* (id: string, registers: readonly DrillingRegister[]): BodemFn<Found | undefined> {
  let failure: UpstreamError | SourceUnavailable | undefined;
  for (const register of registers) {
    const r = yield* Effect.result(drillingObject(KEY[register], id));
    if (Result.isFailure(r)) {
      // drillingObject has no input errors: every failure is BRO's
      failure ??= r.failure as UpstreamError | SourceUnavailable;
    } else if (r.success !== undefined) return { register, xml: r.success };
  }
  if (failure) return yield* failure;
  return undefined;
});

/** The first element `name` within the first `block`; "" keeps a missing block from matching elsewhere. */
function inBlock(xml: string, block: string, name: string): string | undefined {
  return value(blocks(xml, block)[0] ?? "", name);
}

function toNumber(s: string | undefined): number | null {
  const n = s === undefined ? Number.NaN : Number(s);
  return Number.isFinite(n) ? n : null;
}

function placeOf(xml: string): Punt | null {
  const [lat, lon] = (inBlock(xml, "standardizedLocation", "pos") ?? "").split(/\s+/).map(Number);
  return Number.isFinite(lat) && Number.isFinite(lon) ? puntFromWgs84(lat as number, lon as number) : null;
}

/** A BRO date block holds `date`, `yearMonth`, `year` or a void reason. */
function dateOf(xml: string, name: string): string | undefined {
  const block = blocks(xml, name)[0] ?? "";
  return value(block, "date") ?? value(block, "yearMonth") ?? value(block, "year");
}

function finalDepth(xml: string): number | null {
  return toNumber(value(xml, "finalDepthBoring") ?? inBlock(xml, "boredTrajectory", "endDepth"));
}

/** The GHG and GLG of the shown description; those of another one belong to other layers and are only mentioned. */
function profileWater(xml: string, log: Log | undefined, others: readonly Log[]): { water?: ProfileWater; notes: string[] } {
  const named = value(xml, "groundwaterTableClass");
  const gt = named === undefined || named === "onbekend" ? null : named;
  const w = log?.water;
  const notes = [...elsewhere(others), ...siteEstimate(xml)];
  if (!w && gt === null) return { notes };
  const about = ["grondwaterInProfiel is what the describer estimated from the soil profile (colour, rust stains): not a measured level, and not the model of bodem_place."];
  if (w?.missed) about.push("The mean highest groundwater level (GHG) was not reached in the described profile.");
  else if (w && w.ghgM !== null && w.glgM === null) about.push("The profile has no mean lowest level (GLG): usually it lies deeper than what was described.");
  return { water: { soortGegeven: "schatting", ghgMOnderReferentiepunt: w?.ghgM ?? null, glgMOnderReferentiepunt: w?.glgM ?? null, grondwatertrap: gt }, notes: [...about, ...notes] };
}

function elsewhere(others: readonly Log[]): string[] {
  return others.some((l) => l.water) ? ["Another description of this drilling, not shown here, also estimates a GHG or GLG: see the object link."] : [];
}

/** BHR-P: an estimate for the site when the profile itself did not show the level. */
function siteEstimate(xml: string): string[] {
  const ghg = toNumber(value(xml, "meanHighestGroundwaterTable"));
  const glg = toNumber(value(xml, "meanLowestGroundwaterTable"));
  const parts = [...(ghg === null ? [] : [`GHG ${ghg} m`]), ...(glg === null ? [] : [`GLG ${glg} m`])];
  return parts.length ? [`${parts.join(", ")}: estimated for the site from other information than this profile, such as a nearby drilling or the water in a ditch.`] : [];
}

function facts(xml: string) {
  const vertical = blocks(xml, "deliveredVerticalPosition")[0] ?? "";
  const datum = value(vertical, "verticalDatum");
  return {
    punt: placeOf(xml),
    datum: dateOf(xml, "boringStartDate") ?? dateOf(xml, "boringEndDate") ?? null,
    einddiepteM: finalDepth(xml),
    referentiepunt: value(vertical, "localVerticalReferencePoint") ?? null,
    // a height against another datum would be read as NAP: left out
    hoogteMNAP: datum === undefined || datum === "NAP" ? toNumber(value(vertical, "offset")) : null,
    hoogteMethode: value(vertical, "verticalPositioningMethod") ?? null,
    grondwaterTijdensBorenMOnderReferentiepunt: toNumber(value(xml, "groundwaterLevel")),
    kwaliteitsregime: value(xml, "qualityRegime") ?? null,
    ...(value(xml, "underReview") === "ja" ? { inOnderzoek: true } : {}),
  };
}

type Facts = ReturnType<typeof facts>;

function heightNotes(f: Facts): string[] {
  if (f.hoogteMNAP === null) return ["hoogteMNAP: BRO gives no height for this drilling."];
  const notes: string[] = [];
  if (f.hoogteMethode === "onbekend") notes.push("hoogteMNAP: the positioning method is unknown, so the value may be filled in and not measured.");
  if (f.hoogteMNAP === 0) notes.push("hoogteMNAP 0.00 can be a filled-in value and not a measured height.");
  return notes;
}

function factNotes(f: Facts): string[] {
  return [
    ...heightNotes(f),
    ...(f.grondwaterTijdensBorenMOnderReferentiepunt === null ? ["No groundwater level was recorded while drilling."] : ["The groundwater level is the one met while drilling, on that day only."]),
    ...(f.datum === null ? ["The date of the drilling is unknown."] : []),
    ...(f.einddiepteM === null ? ["The final depth is unknown."] : []),
    ...(f.kwaliteitsregime === "IMBRO/A" ? [NOTE_IMBRO_A] : []),
  ];
}

/** bodem_nearby drops these; asked for by id the object still comes, so say what it is. */
function withdrawnNotes(xml: string): string[] {
  return value(xml, "deregistered") === "ja" ? ["This record was withdrawn from the BRO (deregistered): bodem_nearby leaves it out, and it may be wrong or replaced."] : [];
}

interface Described {
  log: Log | undefined;
  beschrijving: string | null;
  others: Log[];
  total: number;
  lagen: Layer[];
  notes: string[];
}

function describe(xml: string): Described {
  const { log, others } = chooseLog(parseLogs(xml));
  if (!log?.layers.length) return { log, beschrijving: null, others, total: 0, lagen: [], notes: ["No layers are described for this drilling."] };
  const merged = mergeLayers(log.layers);
  const { rows, truncated } = boundRows(merged, LAYER_BYTES);
  const notes = truncated ? [`Cut: the first ${rows.length} of ${merged.length} layers are listed; the object link has all.`] : [];
  if (others.length) notes.push("The object holds more than one description; the one covering most depth is shown.");
  return { log, beschrijving: log.beschrijving, others, total: merged.length, lagen: rows, notes };
}

export const drillingLayers = Effect.fn("bodem.drillingLayers")(function* (input: DrillingInput): BodemFn<DrillingResult> {
  const id = input.bhr.trim().toUpperCase();
  if (!ID.test(id)) return yield* inputError(`not a drilling id: ${input.bhr}`, "A BRO drilling id is BHR and 12 digits (bodem_nearby soort=boring lists them).");
  const registers = input.register ? [input.register] : DRILLING_REGISTERS;
  const found = yield* find(id, registers);
  if (!found) {
    const names = registers.join(", ");
    return yield* inputError(`${id} does not exist in ${names}`, input.register ? "Leave register out to search all three, or check the id." : "Check the id: bodem_nearby soort=boring lists the drillings near a place.");
  }
  const f = facts(found.xml);
  const d = describe(found.xml);
  const profile = profileWater(found.xml, d.log, d.others);
  const notes = [...withdrawnNotes(found.xml), ...factNotes(f), ...profile.notes, ...d.notes];
  return {
    bhr: id,
    register: found.register,
    soortGegeven: "meting",
    ...f,
    ...(profile.water ? { grondwaterInProfiel: profile.water } : {}),
    beschrijving: d.beschrijving,
    ...(d.others.length ? { andereBeschrijvingen: d.others.map((l) => ({ beschrijving: l.beschrijving, lagen: l.layers.length })) } : {}),
    ...(d.total > d.lagen.length ? { lagenTotaal: d.total } : {}),
    lagen: d.lagen,
    link: objectUrl(KEY[found.register], id),
    ...(notes.length ? { opmerkingen: notes } : {}),
    bron: BRON_BRO,
  };
});
