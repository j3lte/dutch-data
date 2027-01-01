/**
 * The electrical conductivity over depth of one CPT: a measurement of soil and pore water together, thinned to steps.
 * The notes say only what holds for this CPT: where its positions come from, which values are doubtful or missing.
 */
import { Effect } from "effect";
import { inputError, type UpstreamError } from "../../core/errors.ts";
import type { Punt } from "../shared/point.ts";
import { broObject, objectUrl, unreadable } from "./bro.ts";
import { BRON_BRO } from "./client.ts";
import { COLUMNS, CONDUCTIVITY, conductivity, fittingStep, measuredColumns, place, readRows, stepFor, thin, type Conductivity, type Placed, type Point, type Step } from "./cpt-values.ts";
import { heightNotes, placeOf, withdrawnNotes } from "./drilling.ts";
import { blocks, value } from "./layers.ts";
import { heightNAP, NOTE_IMBRO_A, toNumber } from "./objects.ts";
import type { BodemFn } from "./types.ts";

export interface CptInput {
  cpt: string;
  /** m below the reference point. */
  vanM?: number;
  totM?: number;
  stapM?: number;
}

export interface CptConductivity {
  eenheid: "S/m";
  langs: Placed["langs"];
  gemetenVanM: number;
  gemetenTotM: number;
  metingen: number;
  zonderWaarde: number;
  nulwaarden: number;
  laagste: number | null;
  laagsteOpM: number | null;
  hoogste: number | null;
  hoogsteOpM: number | null;
  stapM: number | null;
  controleVoor?: number;
  controleNa?: number;
}

export interface CptStep {
  vanM: number;
  totM: number;
  vanMNAP?: number;
  totMNAP?: number;
  gem: number | null;
  min: number | null;
  max: number | null;
  metingen: number;
  /** Readings of exactly 0, left out of the rest; absent when there are none. */
  nulwaarden?: number;
}

export interface CptResult {
  cpt: string;
  soortGegeven: "meting";
  punt: Punt | null;
  datum: string | null;
  einddiepteM: number | null;
  voorgeboordTotM: number | null;
  referentiepunt: string | null;
  hoogteMNAP: number | null;
  hoogteMethode: string | null;
  kwaliteitsregime: string | null;
  inOnderzoek?: boolean;
  ookGemeten: string[];
  geleidbaarheid: CptConductivity | null;
  reden?: string;
  stappen: CptStep[];
  link: string;
  opmerkingen: string[];
  bron: string;
}

const ID = /^CPT\d{12}$/;
/** Track length, depth and time say where and when, not what. */
const NOT_A_PARAMETER = new Set(["penetrationLength", "depth", "elapsedTime", "electricalConductivity"]);
const ACCURACY = 0.1;

const NOTE_SOIL = "This is the conductivity of soil and pore water together. Clay conducts too. So this alone does not show whether the water is fresh or salt.";
const NOTE_RARE = "Electrical conductivity is rarely measured: 365 CPTs in the whole country on 2027-01-01. Find one near a place with bodem_nearby soort=sondering geleidbaarheid=true.";
const NOTE_CONTROL = "A control reading before or after the test is at least half the median reading. The zero point may be off, so low values are uncertain.";

type Facts = ReturnType<typeof facts>;

function facts(xml: string) {
  const vertical = blocks(xml, "deliveredVerticalPosition")[0] ?? "";
  const time = blocks(blocks(xml, "conePenetrationTest")[0] ?? "", "phenomenonTime")[0] ?? "";
  return {
    punt: placeOf(xml),
    datum: value(time, "timePosition")?.slice(0, 10) ?? null,
    einddiepteM: toNumber(value(xml, "finalDepth")),
    voorgeboordTotM: toNumber(value(xml, "predrilledDepth")),
    referentiepunt: value(vertical, "localVerticalReferencePoint") ?? null,
    hoogteMNAP: heightNAP(value(vertical, "verticalDatum"), value(vertical, "offset")),
    hoogteMethode: value(vertical, "verticalPositioningMethod") ?? null,
    kwaliteitsregime: value(xml, "qualityRegime") ?? null,
    ...(value(xml, "underReview") === "ja" ? { inOnderzoek: true } : {}),
  };
}

function controls(xml: string): { controleVoor?: number; controleNa?: number } {
  const before = toNumber(value(xml, "electricalConductivityBefore"));
  const after = toNumber(value(xml, "electricalConductivityAfter"));
  return { ...(before === null ? {} : { controleVoor: before }), ...(after === null ? {} : { controleNa: after }) };
}

/** The lines an answer ends with; what the values stand for only when there are any. */
function closingNotes(f: Facts, hasValues: boolean): string[] {
  return [...(hasValues ? [NOTE_SOIL] : []), ...heightNotes(f, "CPT"), ...(f.kwaliteitsregime === "IMBRO/A" ? [NOTE_IMBRO_A] : [])];
}

interface Cpt {
  id: string;
  xml: string;
  facts: Facts;
  measured: boolean[];
}

function answer(c: Cpt, geleidbaarheid: CptConductivity | null, stappen: CptStep[], notes: string[], reden?: string): CptResult {
  const ookGemeten = COLUMNS.filter(([element], i) => c.measured[i] && !NOT_A_PARAMETER.has(element)).map(([, name]) => name);
  return {
    cpt: c.id,
    soortGegeven: "meting",
    ...c.facts,
    ookGemeten,
    geleidbaarheid,
    ...(reden === undefined ? {} : { reden }),
    stappen,
    link: objectUrl("cpt", c.id),
    opmerkingen: [...withdrawnNotes(c.xml), ...notes, ...closingNotes(c.facts, geleidbaarheid !== null)],
    bron: BRON_BRO,
  };
}

const m = (mm: number) => mm / 1000;
function extent(p: readonly Point[]): string {
  const first = (p[0] as Point).mm;
  const last = (p.at(-1) as Point).mm;
  return first === last ? `at ${m(first)} m` : `from ${m(first)} to ${m(last)} m`;
}
/** "1 reading is" or "n readings are". */
const readings = (n: number, one = "is", many = "are") => (n === 1 ? `1 reading ${one}` : `${n} readings ${many}`);

/** NAP is given when the height is known and, by track length, the tilt can be judged. */
function hasNAP(f: Facts, p: Placed): boolean {
  return f.hoogteMNAP !== null && (p.langs === "diepte" || p.tiltM !== null);
}

function reasonForLength(f: Facts, p: Placed): string {
  const short = p.depthShortM;
  if (short === undefined) return "BRO delivered no depth for this CPT, so positions are the track length along the cone.";
  const predrilled = f.voorgeboordTotM !== null && Math.abs(f.voorgeboordTotM - short) <= 0.1;
  const why = predrilled ? "they count from the bottom of the predrilled hole" : "they do not count from the reference point";
  return `The delivered depth values are ${short.toFixed(2)} m too small, because ${why}. Positions are the track length along the cone.`;
}

function lengthNotes(f: Facts, p: Placed): string[] {
  if (p.langs === "diepte") return [];
  const reason = reasonForLength(f, p);
  if (f.hoogteMNAP === null) return [reason];
  if (p.tiltM === null) return [`${reason} The inclination is not recorded for enough readings, so no m NAP is given.`];
  const higher = p.tiltM < 0.005 ? "less than 0.01 m" : `up to ${p.tiltM.toFixed(2)} m`;
  return [`${reason} So m NAP is approximate: by the recorded tilt the real level is ${higher} higher.`];
}

function highNotes(c: Conductivity, gaps: number): string[] {
  if (c.high.length === 0) return [];
  const clipped = (c.hoogste?.ec ?? 0) >= 9 && gaps > 0 ? " BRO accepts 0 to 10 only, so missing readings beside them were probably higher." : "";
  return [
    `${readings(c.high.length)} 2 S/m or more, ${extent(c.high)}. That is probably not the ground: no contact, or a wrong scale. Sea water itself is about 4 to 5 S/m, and ground soaked with it stays well below that.${clipped}`,
  ];
}

/** The position of the last row with a value, a 0 included. What misses below it is the end of the test, not a rejected reading. */
function lastValueMm(p: Placed): number {
  return p.points.findLast((x) => x.ec !== null)?.mm ?? p.endMm;
}

/** A 0 is a drop-out, a filled-in value or a low reading rounded to 3 decimals: the values beside it tell which. */
function zeroNotes(zeros: readonly Point[]): string[] {
  if (zeros.length === 0) return [];
  const first = (zeros[0] as Point).mm;
  const last = (zeros.at(-1) as Point).mm;
  const between = first === last ? extent(zeros) : `between ${m(first)} and ${m(last)} m`;
  return [
    `${readings(zeros.length)} exactly 0, ${between}: left out of gem, min and max, and counted in nulwaarden. Beside values of a few thousandths a 0 is probably a real reading below 0.0005 S/m, beside higher values probably a drop-out.`,
  ];
}

function leftOutNotes(c: Conductivity, gaps: number): string[] {
  return [
    ...zeroNotes(c.zeros),
    ...(gaps ? [`${readings(gaps)} missing (rejected, not recorded or outside 0 to 10), the end of the test not counted. Missing is not 0.`] : []),
  ];
}

/** In nearly all CPTs the conductivity stops above the end: at most 0.64 m in the 48 read on 2027-01-01. */
function tailNote(p: Placed, last: number): string {
  const tail = p.endMm - last;
  if (tail > 1000) return `There is no conductivity below ${m(last)} m, although the test went on to ${m(p.endMm)} m.`;
  return `There is no conductivity in the last ${m(tail).toFixed(2)} m, as in most CPTs.`;
}

/** What the CPT lacks at its end. `to` is the asked end in mm. */
function endNotes(f: Facts, p: Placed, to: number | undefined): string[] {
  const last = lastValueMm(p);
  const tail = p.endMm - last;
  const reaches = to === undefined || to > last;
  return [
    ...(tail > 100 && reaches ? [tailNote(p, last)] : []),
    ...(f.einddiepteM !== null && f.einddiepteM * 1000 - p.endMm > 1000 ? [`The rows end at ${m(p.endMm)} m, above the end depth of ${f.einddiepteM} m.`] : []),
    ...(p.dropped ? [`${p.dropped === 1 ? "1 row has" : `${p.dropped} rows have`} no depth and ${p.dropped === 1 ? "is" : "are"} left out.`] : []),
  ];
}

function median(used: readonly { ec: number }[]): number {
  const sorted = Float64Array.from(used, (x) => x.ec).sort();
  const half = sorted.length >> 1;
  return sorted.length % 2 ? (sorted[half] as number) : ((sorted[half - 1] as number) + (sorted[half] as number)) / 2;
}

function doubtNotes(asked: Conductivity, part: boolean, whole: Conductivity, control: { controleVoor?: number; controleNa?: number }): string[] {
  const largest = Math.max(Math.abs(control.controleVoor ?? 0), Math.abs(control.controleNa ?? 0));
  return [
    ...(asked.hoogste && asked.hoogste.ec < ACCURACY ? [`All readings${part ? " in this range" : ""} are below ${ACCURACY} S/m. That is the accuracy the BRO requires, so small differences are uncertain.`] : []),
    ...(largest > 0 && largest >= median(whole.used) / 2 ? [NOTE_CONTROL] : []),
  ];
}

interface Asked {
  /** In whole mm. */
  from?: number;
  to?: number;
  step?: number;
}

interface Thinned {
  stappen: Step[];
  stapM: number | null;
}

/** The steps over the part of the asked range that was measured; an own step that gives too many is refused. */
const stepsOf = Effect.fn("bodem.cptSteps")(function* (range: Conductivity, whole: Conductivity, asked: Asked): BodemFn<Thinned> {
  if (!range.extent || !whole.extent) return { stappen: [], stapM: null };
  const a = Math.max(asked.from ?? 0, whole.extent[0]);
  const b = Math.min(asked.to ?? Infinity, whole.extent[1]);
  const origin = asked.from ?? 0;
  const step = asked.step ?? stepFor(a, b, origin);
  const fits = asked.step === undefined ? undefined : fittingStep(a, b, origin, step);
  if (fits !== undefined) return yield* inputError(`stapM ${m(step)} gives more than 300 steps over ${m(a)} to ${m(b)} m`, `Use stapM ${m(fits)} or more, or a smaller vanM/totM range.`);
  return { stappen: thin(range, { a, b, origin, step, end: asked.to }), stapM: m(step) };
});

function toRow(s: Step, height: number | undefined): CptStep {
  const nap = (mm: number) => (Math.round((height as number) * 1000) - mm) / 1000;
  return {
    vanM: m(s.fromMm),
    totM: m(s.toMm),
    ...(height === undefined ? {} : { vanMNAP: nap(s.fromMm), totMNAP: nap(s.toMm) }),
    gem: s.gem,
    min: s.min,
    max: s.max,
    metingen: s.metingen,
    ...(s.zeros ? { nulwaarden: s.zeros } : {}),
  };
}

/** What shows more, or nothing when the step is the smallest there is. */
function finer(stapM: number | null, own: boolean): string {
  if (stapM === null || stapM <= 0.02) return "";
  return own ? " A smaller stapM shows more detail, if needed with a smaller range." : " A smaller range with vanM and totM shows more detail.";
}

function thinnedNote(metingen: number, { stappen, stapM }: Thinned, own: boolean): string[] {
  const filled = stappen.filter((s) => s.metingen > 0).length;
  if (metingen <= filled) return [];
  return [`${metingen} readings are thinned to ${filled} step${filled === 1 ? "" : "s"}${filled < stappen.length ? " with values" : ""}. min and max keep a thin layer visible.${finer(stapM, own)}`];
}

const measuredAnswer = Effect.fn("bodem.cptMeasured")(function* (c: Cpt, p: Placed, asked: Asked): BodemFn<CptResult> {
  const whole = conductivity(p.points);
  if (whole.used.length === 0) return answer(c, null, [], [], "BRO lists conductivity for this CPT, but it holds no usable reading: all are missing or exactly 0.");
  const inRange = p.points.filter((x) => x.mm >= (asked.from ?? -Infinity) && x.mm <= (asked.to ?? Infinity));
  const range = conductivity(inRange);
  const lastMm = lastValueMm(p);
  const gaps = inRange.filter((x) => x.ec === null && x.mm < lastMm).length;
  const thinned = yield* stepsOf(range, whole, asked);
  const control = controls(c.xml);
  const [gemetenVanM, gemetenTotM] = (whole.extent as [number, number]).map(m) as [number, number];
  const notes = [
    ...(range.used.length ? [] : [`There is no reading above 0 in the range asked. This CPT has readings from ${gemetenVanM} to ${gemetenTotM} m.`]),
    ...lengthNotes(c.facts, p),
    ...highNotes(range, gaps),
    ...leftOutNotes(range, gaps),
    ...endNotes(c.facts, p, asked.to),
    ...doubtNotes(range, asked.from !== undefined || asked.to !== undefined, whole, control),
    ...thinnedNote(range.used.length, thinned, asked.step !== undefined),
  ];
  const geleidbaarheid: CptConductivity = {
    eenheid: "S/m",
    langs: p.langs,
    gemetenVanM,
    gemetenTotM,
    metingen: range.used.length,
    zonderWaarde: range.zonderWaarde,
    nulwaarden: range.zeros.length,
    laagste: range.laagste?.ec ?? null,
    laagsteOpM: range.laagste ? m(range.laagste.mm) : null,
    hoogste: range.hoogste?.ec ?? null,
    hoogsteOpM: range.hoogste ? m(range.hoogste.mm) : null,
    stapM: thinned.stapM,
    ...control,
  };
  const height = hasNAP(c.facts, p) ? (c.facts.hoogteMNAP as number) : undefined;
  return answer(c, geleidbaarheid, thinned.stappen.map((s) => toRow(s, height)), notes);
});

const mmOf = (x: number | undefined) => (x === undefined ? undefined : Math.round(x * 1000));

const askedOf = Effect.fn("bodem.cptAsked")(function* (input: CptInput): BodemFn<Asked> {
  const asked = { from: mmOf(input.vanM), to: mmOf(input.totM), step: mmOf(input.stapM) };
  if (asked.from !== undefined && asked.to !== undefined && asked.from >= asked.to) return yield* inputError("vanM must be less than totM", "Both are depths in m below the reference point, for example vanM=2 totM=5.");
  return asked;
});

export const cptConductivity = Effect.fn("bodem.cpt")(function* (input: CptInput): BodemFn<CptResult> {
  const id = input.cpt.trim().toUpperCase();
  const hint = "Find one with bodem_nearby soort=sondering geleidbaarheid=true.";
  if (!ID.test(id)) return yield* inputError(`not a CPT id: ${input.cpt}`, `A CPT id is CPT and 12 digits. ${hint}`);
  const asked = yield* askedOf(input);
  const xml = yield* broObject("cpt", id);
  if (xml === undefined) return yield* inputError(`${id} does not exist in the CPT register`, `Check the id. ${hint}`);
  const unknown = (why: string): UpstreamError => unreadable(objectUrl("cpt", id), `BRO gave ${id} in a shape that is not known: ${why}`);
  const measured = measuredColumns(xml);
  if (typeof measured === "string") return yield* unknown(measured);
  const c: Cpt = { id, xml, facts: facts(xml), measured };
  if (!measured[CONDUCTIVITY]) return answer(c, null, [], [NOTE_RARE], "This CPT did not measure electrical conductivity.");
  const rows = readRows(blocks(xml, "conePenetrationTest")[0] ?? "");
  if (typeof rows === "string") return yield* unknown(rows);
  return yield* measuredAnswer(c, place(rows, measured[1] as boolean), asked);
});
