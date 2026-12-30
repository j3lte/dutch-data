/**
 * What the national maps say at one point: the soil map (kaart), the groundwater depth model (model) and the ground and
 * surface height models of the AHN (meting). Each block stands on its own: a failure is its `fout`, a gap is null with a `reden`, and
 * neither is ever filled with a value from somewhere else.
 */
import { Effect, Result, Semaphore } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { UpstreamError, type SourceUnavailable, type ToolInputError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { round } from "../../lib/numbers.ts";
import { rdToWgs84 } from "../../lib/rd.ts";
import { findLayer, insideExtent, type WmsBand, type WmsPoint, type WmsReading } from "../../lib/wms.ts";
import type { Punt } from "../shared/point.ts";
import { wmsService, wmsValue, type WmsCaller } from "../shared/wms.ts";
import { HEAVY, MAPS_BREAKER, placeIn, SOURCE } from "./client.ts";
import { gtName } from "./gt.ts";
import type { BodemFn } from "./types.ts";

const SOIL_WMS = "https://service.pdok.nl/tno/bro-bodemkaart/wms/v1_0";
const GW_WMS = "https://service.pdok.nl/tno/bro-model-grondwaterspiegeldiepte/wms/v2_0";
const AHN_WMS = "https://service.pdok.nl/rws/ahn/wms/v1_0";

const BRON_BODEMKAART = "Wageningen Environmental Research (2025). Bodemkaart van Nederland. CC BY 4.0, via PDOK";
const BRON_MODEL = "Wageningen Environmental Research (2025). Model Grondwaterspiegeldiepte. CC BY 4.0, via PDOK";
const BRON_AHN = "Actueel Hoogtebestand Nederland (AHN), CC0 1.0, via PDOK";

const MAPS: WmsCaller = { source: SOURCE, spec: (url) => ({ source: SOURCE, url, breakerKey: MAPS_BREAKER, ...HEAVY }) };
/** Requests to the maps at one time. */
const AT_ONCE = 4;
/** The highest value of the model raster: everything deeper is stored as this. */
const CAP_CM = 254;
/** The no-data marker of the model raster. */
const NO_DEPTH = 255;
const RING_M = 25;

const OUTSIDE = "outside the area of the map";
const NOWHERE = "No data on any map: the point is outside the Netherlands or at sea.";
const NO_SOIL = "no unit of the soil map at this point";
const OFF_MAPS = "no data here: outside the Netherlands or at sea";
const CAUSES = "possible causes: paved or built-up, open water, groundwater too deep, verge, landfill (the model does not say which)";
const AHN_GAP = "no height at this point: the AHN ground model has none under buildings, bridges and dense trees, or on water";
const NOTE_LONG_TERM = "GHG and GLG are long-term averages of the three highest (GHG) or lowest (GLG) levels of a year, not extremes; GVG is the level in spring. A 50 m model, in cm below ground level: not a measurement.";
const NOTE_CAP = "254 is the highest value the model gives: read it as 254 cm or deeper.";
const NOTE_DRILLINGS = "For a measurement of the soil: bodem_nearby soort=boring lists drillings nearby (measured elsewhere, not at this point).";
const SURFACE_GAP = "no height at this point: the AHN surface model has none on water or where nothing was measured";
// the version and years are those of the WMS (its capabilities); a live test fails when PDOK moves to a newer AHN
const NOTE_SURFACE = "The height of one cell of 0.5 m, with buildings, trees and bridges: not the highest point of the building or tree. The model does not say what stands there. AHN4, flown in 2020-2022: what was built later is missing, what was demolished later is still in it.";
const NOTE_BELOW = "Below 0: the ground that was subtracted is higher than this surface, so this is not the height of what stands here.";
const NOTE_MIN_BELOW = "bovenMaaiveldMinM is below 0: the highest ground around the point is above this surface, so neither bound is a reliable height of what stands here.";
const NEXT_STEP = "bodem_place at a point in the street beside it gives a maaiveld.mNAP to subtract from mNAP.";
const NO_ABOVE = "No height above ground:";
const RING_TEXT = "Ground at 25 m north, east, south and west: around the point, not at it.";

export interface SoilUnit {
  code: string;
  naam: string;
  /** Name of the profile, only when it differs from naam. */
  profiel?: string;
  /** Only when the map gives the profile of another code than the unit's. */
  profielCode?: string;
  /** Set on every unit when the name belongs to only part of the code of one of them. */
  naamHoortBijCode?: string;
}

interface Block {
  soortGegeven: "kaart" | "model" | "meting";
  opmerkingen?: string[];
  fout?: string;
  bron: string;
  /** The WMS and its layers that were read at punt: a full request URL per value would be most of the answer. */
  dienst: string;
  lagen: readonly string[];
}

export interface SoilBlock extends Block {
  schaal: string;
  dieptebereikM: number;
  waarde?: SoilUnit[] | null;
  reden?: string;
}

export interface WaterBlock extends Block {
  celM: number;
  ghgCmOnderMaaiveld?: number | null;
  glgCmOnderMaaiveld?: number | null;
  gvgCmOnderMaaiveld?: number | null;
  grondwatertrap?: string | null;
  gtCode?: number;
  /** Keys whose value is the cap: that or deeper. */
  ofDieper?: string[];
  reden?: string;
}

export interface Around {
  afstandM: number;
  minMNAP?: number;
  maxMNAP?: number;
  /** Points with a height. */
  metWaarde: number;
  gevraagd: number;
  toelichting: string;
  fout?: string;
}

export interface GroundBlock extends Block {
  mNAP?: number | null;
  reden?: string;
  omgeving?: Around;
}

/** The surface model: the ground, or what stands on it. */
export interface SurfaceBlock extends Block {
  mNAP?: number | null;
  /** With ground at the point itself. */
  bovenMaaiveldM?: number;
  /** With ground around the point only: a range, as that ground differs. */
  bovenMaaiveldMinM?: number;
  bovenMaaiveldMaxM?: number;
  /** Which ground was subtracted. */
  maaiveldVan?: "punt" | "omgeving";
  reden?: string;
}

export interface PlaceResult {
  locatie: string;
  punt: Punt;
  melding?: string;
  bodem: SoilBlock;
  grondwater: WaterBlock;
  maaiveld: GroundBlock;
  oppervlak: SurfaceBlock;
  opmerkingen?: string[];
}

type Blocks = Pick<PlaceResult, "bodem" | "grondwater" | "maaiveld" | "oppervlak">;

type Failure = UpstreamError | SourceUnavailable;

interface Read {
  /** undefined: outside the area of the layer, so nothing was asked. */
  reading?: WmsReading;
}

type Ask = (endpoint: string, layer: string, p: WmsPoint, check: Check) => Effect.Effect<Result.Result<Read, Failure>, never, Upstream | Cache>;

/** A layer we name that the service no longer has, or cannot answer for: the service changed, which is a failure. */
function changed(endpoint: string, message: string): UpstreamError {
  return new UpstreamError({ source: SOURCE, status: 200, message: `the map service changed: ${message}`, url: endpoint, reason: "refused" });
}

/** What is wrong with an answer, or undefined: a shape we do not know must not read as a gap or as a value. */
type Check = (reading: WmsReading) => string | undefined;

/** The features of a map with polygons, each with the attributes we read. */
function withAttributes(...names: string[]): Check {
  return (r) => {
    if (r.kind === "empty") return undefined;
    if (r.kind !== "features") return "a raster value instead of features";
    return r.features.every((f) => names.every((n) => str(f[n]))) ? undefined : `a feature without ${names.join(" or ")}`;
  };
}

const oneNumber: Check = (r) => {
  if (r.kind === "empty") return undefined;
  if (r.kind !== "raster") return "features instead of one value";
  if (r.bands.length !== 1) return `${r.bands.length} bands instead of one`;
  const band = r.bands[0] as WmsBand;
  return band.status !== "nodata" && typeof band.raw === "string" ? "text instead of a number" : undefined;
};

const depth: Check = (r) => {
  const problem = oneNumber(r);
  if (problem || r.kind !== "raster") return problem;
  const { status, raw } = r.bands[0] as WmsBand;
  if (status === "nodata" || raw === NO_DEPTH) return undefined;
  return (raw as number) >= 0 && (raw as number) <= CAP_CM ? undefined : `${raw} is not a depth of 0 to ${CAP_CM} cm`;
};

/** The extent is read first, so that an input error left over from the reader is never about the point. */
const readLayer = Effect.fn("bodem.placeLayer")(function* (endpoint: string, layer: string, p: WmsPoint, check: Check): Effect.fn.Return<Read, Failure, Upstream | Cache> {
  const service = yield* wmsService(MAPS, endpoint);
  const found = findLayer(service, layer);
  if (!found) return yield* changed(endpoint, `no layer "${layer}"`);
  if (!insideExtent(found, p)) return {};
  const value = yield* wmsValue(MAPS, endpoint, layer, p).pipe(Effect.catchTag("ToolInputError", (e: ToolInputError) => Effect.fail(changed(endpoint, e.message))));
  const problem = check(value.reading);
  if (problem) return yield* new UpstreamError({ source: SOURCE, status: 200, message: `unexpected answer of the map service for layer "${layer}": ${problem}`, url: endpoint, reason: "refused" });
  return { reading: value.reading };
});

function failureText(e: Failure): string {
  return e._tag === "SourceUnavailable" ? "the map service is cut off for a moment after repeated failures" : e.message;
}

type Features = Record<string, unknown>[];

function featuresOf(r: Read): Features {
  return r.reading?.kind === "features" ? r.reading.features : [];
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function soilUnit(f: Record<string, unknown>, differs: boolean): SoilUnit {
  const code = str(f.soilcode);
  const naam = str(f.first_soilname);
  const first = str(f.first_soilcode);
  const profiel = str(f.normal_soilprofile_name);
  const profielCode = str(f.normal_soilprofile_code);
  return {
    code,
    naam,
    ...(profiel && profiel !== naam ? { profiel } : {}),
    ...(profielCode && profielCode !== code ? { profielCode } : {}),
    ...(differs && first ? { naamHoortBijCode: first } : {}),
  };
}

function units(features: Features): SoilUnit[] {
  const differs = features.some((f) => str(f.first_soilcode) && str(f.soilcode) !== str(f.first_soilcode));
  return features.map((f) => soilUnit(f, differs));
}

function unitNotes(list: readonly SoilUnit[]): string[] {
  const notes = list.filter((u) => u.naamHoortBijCode !== undefined && u.naamHoortBijCode !== u.code).map((u) => `The code ${u.code} has an addition or names two units: naam belongs to ${u.naamHoortBijCode} only.`);
  if (list.length > 1) notes.push(`The point is on the edge of ${list.length} map units: all are listed.`);
  return notes;
}

const SOIL = { soortGegeven: "kaart", schaal: "1:50.000", dieptebereikM: 1.2, bron: BRON_BODEMKAART, dienst: SOIL_WMS, lagen: ["soilarea"] } as const;
const WHY_LAYER = "areaofpedologicalinterest";

/** No soil unit here: the second layer says why, when the map knows. */
function soilGap(why: Read): Pick<SoilBlock, "waarde" | "reden" | "opmerkingen"> {
  const reasons = [...new Set(featuresOf(why).map((f) => str(f.pedologicalinterest)).filter(Boolean))];
  return {
    waarde: null,
    reden: reasons.join(", ") || NO_SOIL,
    ...(reasons.includes("Bebouwd gebied") ? { opmerkingen: [NOTE_DRILLINGS] } : {}),
  };
}

const soilBlock = Effect.fn("bodem.placeSoil")(function* (ask: Ask, p: WmsPoint): Effect.fn.Return<{ block: SoilBlock; failure?: Failure }, never, Upstream | Cache> {
  const area = yield* ask(SOIL_WMS, "soilarea", p, withAttributes("soilcode", "first_soilname"));
  if (Result.isFailure(area)) return { block: { ...SOIL, fout: failureText(area.failure) }, failure: area.failure };
  const list = units(featuresOf(area.success));
  if (list.length) {
    const notes = unitNotes(list);
    return { block: { ...SOIL, waarde: list, ...(notes.length ? { opmerkingen: notes } : {}) } };
  }
  if (!area.success.reading) return { block: { ...SOIL, waarde: null, reden: OUTSIDE } };
  const why = yield* ask(SOIL_WMS, WHY_LAYER, p, withAttributes("pedologicalinterest"));
  // without the reason an empty map would read as no data: the block fails
  const lagen = [...SOIL.lagen, WHY_LAYER];
  if (Result.isFailure(why)) return { block: { ...SOIL, lagen, fout: failureText(why.failure) }, failure: why.failure };
  return { block: { ...SOIL, lagen, ...soilGap(why.success) } };
});

/** The one number of a raster answer; null when it has none here (empty, no-data or a doubtful marker like 255). */
function numberOf(r: Read): number | null {
  if (r.reading?.kind !== "raster") return null;
  const band = r.reading.bands[0] as WmsBand | undefined;
  return band?.status === "value" && typeof band.value === "number" ? band.value : null;
}

/** The range of the cells around a point on an edge. None when they agree, or when the point's own cell has no value. */
function edgeNote(key: string, r: Read, show: (v: number) => string | undefined = (v) => String(round(v, 2))): string | undefined {
  const n = r.reading?.kind === "raster" ? r.reading.neighbours : undefined;
  if (!n || n.min === n.max || numberOf(r) === null) return undefined;
  const min = show(n.min);
  const max = show(n.max);
  return min && max ? `${key}: the point is on a cell edge; the cells there range from ${min} to ${max}.` : undefined;
}

const WATER_LAYERS = [
  { layer: "bro-grondwaterspiegeldieptemetingen-GHG", key: "ghgCmOnderMaaiveld", naam: "GHG" },
  { layer: "bro-grondwaterspiegeldieptemetingen-GLG", key: "glgCmOnderMaaiveld", naam: "GLG" },
  { layer: "bro-grondwaterspiegeldieptemetingen-GVG", key: "gvgCmOnderMaaiveld", naam: "GVG" },
  { layer: "bro-grondwaterspiegeldieptemetingen-GT", key: "grondwatertrap", naam: "Gt" },
] as const;

type WaterLayer = (typeof WATER_LAYERS)[number];
interface WaterRead {
  of: WaterLayer;
  result: Result.Result<Read, Failure>;
}

const WATER = { soortGegeven: "model", celM: 50, bron: BRON_MODEL, dienst: GW_WMS, lagen: WATER_LAYERS.map((l) => l.layer) } as const;

/** The values of the layers that answered; a failed layer has no key at all, so it cannot read as a gap. */
function waterValues(reads: readonly WaterRead[]) {
  const out: Partial<WaterBlock> = {};
  const gaps: string[] = [];
  const notes: string[] = [];
  const capped: string[] = [];
  for (const { of, result } of reads) {
    if (Result.isFailure(result)) continue;
    const n = numberOf(result.success);
    if (n === null) gaps.push(of.naam);
    const edge = edgeNote(of.key, result.success, of.key === "grondwatertrap" ? gtName : undefined);
    if (edge) notes.push(edge);
    if (of.key === "grondwatertrap") Object.assign(out, trap(n, notes));
    else {
      out[of.key] = n;
      if (n === CAP_CM) capped.push(of.key);
    }
  }
  return { out, gaps, notes, capped };
}

function trap(code: number | null, notes: string[]): Partial<WaterBlock> {
  if (code === null) return { grondwatertrap: null };
  const naam = gtName(code);
  if (naam === undefined) notes.push(`grondwatertrap: code ${code} is not in the legend, so no name is given.`);
  return { grondwatertrap: naam ?? null, gtCode: code };
}

/** The causes only fit a point where the whole model is empty: with a GHG the place is on the map, and only GVG lacks. */
function waterReason(reads: readonly WaterRead[], gaps: readonly string[]): string | undefined {
  if (!gaps.length) return undefined;
  if (reads.every((r) => Result.isSuccess(r.result) && !r.result.success.reading)) return OUTSIDE;
  const missing = `the model has no ${gaps.join(", ")} at this point`;
  return gaps.length === reads.length ? `${missing}; ${CAUSES}` : missing;
}

function waterFailures(reads: readonly WaterRead[]): { failures: Failure[]; fout?: string } {
  const failed = reads.flatMap(({ of, result }) => (Result.isFailure(result) ? [{ naam: of.naam, failure: result.failure }] : []));
  if (!failed.length) return { failures: [] };
  return { failures: failed.map((f) => f.failure), fout: failed.map((f) => `${f.naam}: ${failureText(f.failure)}`).join("; ") };
}

const waterBlock = Effect.fn("bodem.placeWater")(function* (ask: Ask, p: WmsPoint): Effect.fn.Return<{ block: WaterBlock; failure?: Failure }, never, Upstream | Cache> {
  const reads = yield* Effect.all(
    WATER_LAYERS.map((of) => ask(GW_WMS, of.layer, p, of.key === "grondwatertrap" ? oneNumber : depth).pipe(Effect.map((result): WaterRead => ({ of, result })))),
    { concurrency: AT_ONCE },
  );
  const { failures, fout } = waterFailures(reads);
  if (failures.length === reads.length) return { block: { ...WATER, fout: fout as string }, failure: failures[0] as Failure };
  const v = waterValues(reads);
  const reden = waterReason(reads, v.gaps);
  const long = v.out.ghgCmOnderMaaiveld != null || v.out.glgCmOnderMaaiveld != null;
  const notes = [...(long ? [NOTE_LONG_TERM] : []), ...(v.capped.length ? [NOTE_CAP] : []), ...v.notes];
  return {
    block: {
      ...WATER,
      ...v.out,
      ...(v.capped.length ? { ofDieper: v.capped } : {}),
      ...(reden ? { reden } : {}),
      ...(fout ? { fout } : {}),
      ...(notes.length ? { opmerkingen: notes } : {}),
    },
  };
});

/** North, east, south and west of the point, in RD metres. */
function ring(at: Punt): WmsPoint[] {
  const steps: [number, number][] = [
    [0, RING_M],
    [RING_M, 0],
    [0, -RING_M],
    [-RING_M, 0],
  ];
  return steps.map(([east, north]) => {
    const x = at.x + east;
    const y = at.y + north;
    return { x, y, ...rdToWgs84(x, y), given: "rd" };
  });
}

const around = Effect.fn("bodem.placeAround")(function* (ask: Ask, at: Punt): Effect.fn.Return<Around, never, Upstream | Cache> {
  const reads = yield* Effect.all(
    ring(at).map((p) => ask(AHN_WMS, "dtm_05m", p, oneNumber)),
    { concurrency: AT_ONCE },
  );
  const heights = reads.flatMap((r) => {
    const n = Result.isSuccess(r) ? numberOf(r.success) : null;
    return n === null ? [] : [round(n, 2)];
  });
  const failed = reads.filter(Result.isFailure);
  return {
    afstandM: RING_M,
    ...(heights.length ? { minMNAP: Math.min(...heights), maxMNAP: Math.max(...heights) } : {}),
    metWaarde: heights.length,
    gevraagd: reads.length,
    toelichting: RING_TEXT,
    ...(failed.length ? { fout: `${failed.length} of ${reads.length} points could not be read: ${failureText(failed[0]?.failure as Failure)}` } : {}),
  };
});

const GROUND = { soortGegeven: "meting", bron: BRON_AHN, dienst: AHN_WMS, lagen: ["dtm_05m"] } as const;

const groundBlock = Effect.fn("bodem.placeGround")(function* (ask: Ask, p: WmsPoint, at: Punt): Effect.fn.Return<{ block: GroundBlock; failure?: Failure }, never, Upstream | Cache> {
  const here = yield* ask(AHN_WMS, "dtm_05m", p, oneNumber);
  if (Result.isFailure(here)) return { block: { ...GROUND, fout: failureText(here.failure) }, failure: here.failure };
  if (!here.success.reading) return { block: { ...GROUND, mNAP: null, reden: OUTSIDE } };
  const n = numberOf(here.success);
  const edge = edgeNote("mNAP", here.success);
  const rest = edge ? { opmerkingen: [edge] } : {};
  if (n !== null) return { block: { ...GROUND, mNAP: round(n, 2), ...rest } };
  return { block: { ...GROUND, mNAP: null, reden: AHN_GAP, omgeving: yield* around(ask, at), ...rest } };
});

const SURFACE = { soortGegeven: "meting", bron: BRON_AHN, dienst: AHN_WMS, lagen: ["dsm_05m"] } as const;

type Above = Pick<SurfaceBlock, "bovenMaaiveldM" | "bovenMaaiveldMinM" | "bovenMaaiveldMaxM" | "maaiveldVan">;

/** How thin the range is: at most four points, and only those with ground count. */
function aroundNote({ metWaarde, gevraagd, fout }: Around): string {
  const rest = fout ? "not all others could be read" : "the others have none";
  return `No ground height at the point: minus the highest (Min) and lowest (Max) ground at ${metWaarde} of ${gevraagd} points ${RING_M} m around it${metWaarde < gevraagd ? `; ${rest}` : ""}.`;
}

/** The surface minus the ground, from the rounded heights of the answer, so that a reader gets the same difference. */
function aboveGround(surface: number, ground: GroundBlock): { above: Above; notes: string[] } {
  if (typeof ground.mNAP === "number") {
    const height = round(surface - ground.mNAP, 2);
    return { above: { bovenMaaiveldM: height, maaiveldVan: "punt" }, notes: height < 0 ? [NOTE_BELOW] : [] };
  }
  const near = ground.omgeving;
  if (near?.minMNAP !== undefined && near.maxMNAP !== undefined) {
    const min = round(surface - near.maxMNAP, 2);
    const max = round(surface - near.minMNAP, 2);
    return { above: { bovenMaaiveldMinM: min, bovenMaaiveldMaxM: max, maaiveldVan: "omgeving" }, notes: [aroundNote(near), ...(min < 0 ? [NOTE_MIN_BELOW] : [])] };
  }
  const why = ground.fout || near?.fout ? "the ground height could not be read." : `there is no ground height at the point or ${RING_M} m around it. ${NEXT_STEP}`;
  return { above: {}, notes: [`${NO_ABOVE} ${why}`] };
}

function surfaceBlock(here: Result.Result<Read, Failure>, ground: GroundBlock): SurfaceBlock {
  if (Result.isFailure(here)) return { ...SURFACE, fout: failureText(here.failure) };
  if (!here.success.reading) return { ...SURFACE, mNAP: null, reden: OUTSIDE };
  const n = numberOf(here.success);
  if (n === null) return { ...SURFACE, mNAP: null, reden: SURFACE_GAP };
  const mNAP = round(n, 2);
  const { above, notes } = aboveGround(mNAP, ground);
  const edge = edgeNote("mNAP", here.success);
  return { ...SURFACE, mNAP, ...above, opmerkingen: [NOTE_SURFACE, ...notes, ...(edge ? [above.maaiveldVan ? `${edge} The height above ground changes with it.` : edge] : [])] };
}

/** Every request succeeded and none found anything. */
function nothing({ bodem: soil, grondwater: water, maaiveld: ground, oppervlak: surface }: Blocks): boolean {
  if ([soil.fout, water.fout, ground.fout, ground.omgeving?.fout, surface.fout].some(Boolean)) return false;
  const noSoil = soil.waarde === null && (soil.reden === NO_SOIL || soil.reden === OUTSIDE);
  const noWater = [water.ghgCmOnderMaaiveld, water.glgCmOnderMaaiveld, water.gvgCmOnderMaaiveld, water.gtCode].every((v) => v == null);
  return noSoil && noWater && ground.mNAP === null && !ground.omgeving?.metWaarde && surface.mNAP === null;
}

/** Nothing on any map: paving, verge or buildings cannot be why, so every block says the same. */
function offMaps({ bodem, grondwater, maaiveld, oppervlak }: Blocks) {
  const { omgeving: _, ...rest } = maaiveld;
  const reden = OFF_MAPS;
  return { melding: NOWHERE, bodem: { ...bodem, reden }, grondwater: { ...grondwater, reden }, maaiveld: { ...rest, reden }, oppervlak: { ...oppervlak, reden } };
}

export const bodemPlace = Effect.fn("bodem.place")(function* (input: { locatie: string }): BodemFn<PlaceResult> {
  const place = yield* placeIn(input.locatie);
  // the unrounded point: 0.1 m can cross a cell edge
  const p: WmsPoint = { ...place.precise, given: place.given };
  const permits = yield* Semaphore.make(AT_ONCE);
  const ask: Ask = (endpoint, layer, at, check) => Effect.result(readLayer(endpoint, layer, at, check).pipe(Semaphore.withPermit(permits)));
  const [soil, water, ground, surface] = yield* Effect.all([soilBlock(ask, p), waterBlock(ask, p), groundBlock(ask, p, place.precise), ask(AHN_WMS, "dsm_05m", p, oneNumber)], { concurrency: 4 });
  if (soil.failure && water.failure && ground.failure && Result.isFailure(surface)) return yield* soil.failure;
  const blocks: Blocks = { bodem: soil.block, grondwater: water.block, maaiveld: ground.block, oppervlak: surfaceBlock(surface, ground.block) };
  return {
    locatie: place.naam,
    punt: place.punt,
    ...(nothing(blocks) ? offMaps(blocks) : blocks),
    ...(place.notes.length ? { opmerkingen: place.notes } : {}),
  };
});
