/**
 * One CPT over depth, thinned to steps: cone resistance, friction and friction ratio, and the electrical conductivity,
 * a measurement of soil and pore water together. The notes say only what holds for this CPT: where its positions come from, which values are doubtful or missing.
 */
import { Effect } from "effect";
import { inputError, type UpstreamError } from "../../core/errors.ts";
import type { Punt } from "../shared/point.ts";
import { broObject, cptPage, objectUrl, unreadable } from "./bro.ts";
import { BRON_BRO } from "./client.ts";
import { between, coneValues, finer, m, napEdges, type Cone } from "./cpt-cone.ts";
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
  /** Null when the CPT holds none of cone resistance, friction and friction ratio, or its values cannot be read. */
  sondeerwaarden: Cone | null;
  geleidbaarheid: CptConductivity | null;
  reden?: string;
  stappen: CptStep[];
  pagina: string;
  link: string;
  opmerkingen: string[];
  bron: string;
}

const ID = /^CPT\d{12}$/;
/** Track length, depth and time say where and when, not what. */
const NOT_A_PARAMETER = new Set(["penetrationLength", "depth", "elapsedTime", "electricalConductivity"]);
const ACCURACY = 0.1;

const NOTE_SOIL = "This is the conductivity of soil and pore water together. Clay conducts too. So this alone does not show whether the water is fresh or salt.";
const NOTE_CONTROL = "A control reading before or after the test is at least half the median conductivity reading. The zero point may be off, so low values are uncertain.";
const NOTE_PAGE = "pagina is the page of TNO (DINOloket) for this CPT, with a tab for its graph. TNO does not document this address, so it may change. link is the XML of the BRO.";
const NO_EC = "This CPT did not measure electrical conductivity. Few do: bodem_nearby soort=sondering geleidbaarheid=true finds those.";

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
  return [...(hasValues ? [NOTE_SOIL] : []), NOTE_PAGE, ...heightNotes(f, "CPT"), ...(f.kwaliteitsregime === "IMBRO/A" ? [NOTE_IMBRO_A] : [])];
}

interface Cpt {
  id: string;
  xml: string;
  facts: Facts;
  measured: boolean[];
}

/** What was read of the values. */
interface Values {
  sondeerwaarden: Cone | null;
  geleidbaarheid: CptConductivity | null;
  stappen: CptStep[];
  reden?: string;
}

/** What `sondeerwaarden` holds is not also named as not read. */
const IN_SONDEERWAARDEN = new Set(["coneResistance", "localFriction", "frictionRatio"]);

function answer(c: Cpt, v: Values, notes: string[]): CptResult {
  const named = (element: string, i: number) => c.measured[i] && !NOT_A_PARAMETER.has(element) && !(v.sondeerwaarden && IN_SONDEERWAARDEN.has(element));
  return {
    cpt: c.id,
    soortGegeven: "meting",
    ...c.facts,
    ookGemeten: COLUMNS.filter(([element], i) => named(element, i)).map(([, name]) => name),
    sondeerwaarden: v.sondeerwaarden,
    geleidbaarheid: v.geleidbaarheid,
    ...(v.reden === undefined ? {} : { reden: v.reden }),
    stappen: v.stappen,
    pagina: cptPage(c.id),
    link: objectUrl("cpt", c.id),
    opmerkingen: [...withdrawnNotes(c.xml), ...notes, ...closingNotes(c.facts, v.geleidbaarheid !== null)],
    bron: BRON_BRO,
  };
}

function extent(p: readonly Point[]): string {
  const first = (p[0] as Point).mm;
  const last = (p.at(-1) as Point).mm;
  return first === last ? `at ${m(first)} m` : `from ${m(first)} to ${m(last)} m`;
}
/** "1 conductivity reading is" or "n conductivity readings are". */
const readings = (n: number) => (n === 1 ? "1 conductivity reading is" : `${n} conductivity readings are`);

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
  return [
    `${readings(zeros.length)} exactly 0, ${between((zeros[0] as Point).mm, (zeros.at(-1) as Point).mm)}: left out of gem, min and max, and counted in nulwaarden. Beside values of a few thousandths a 0 is probably a real reading below 0.0005 S/m, beside higher values probably a drop-out.`,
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

/** The conductivity stops above the end of the test. `to` is the asked end in mm. */
function conductivityEndNotes(p: Placed, to: number | undefined): string[] {
  const last = lastValueMm(p);
  const reaches = to === undefined || to > last;
  return p.endMm - last > 100 && reaches ? [tailNote(p, last)] : [];
}

/** Rows that are not there: said for every CPT whose rows are read, like where its positions come from. */
function positionNotes(f: Facts, p: Placed): string[] {
  const endsEarly = p.points.length > 0 && f.einddiepteM !== null && f.einddiepteM * 1000 - p.endMm > 1000;
  return [
    ...lengthNotes(f, p),
    ...(endsEarly ? [`The rows end at ${m(p.endMm)} m, above the end depth of ${f.einddiepteM} m.`] : []),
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
    ...(asked.hoogste && asked.hoogste.ec < ACCURACY ? [`All conductivity readings${part ? " in this range" : ""} are below ${ACCURACY} S/m. That is the accuracy the BRO requires, so small differences are uncertain.`] : []),
    ...(largest > 0 && largest >= median(whole.used) / 2 ? [NOTE_CONTROL] : []),
  ];
}

interface Asked {
  /** In whole mm. */
  from?: number;
  to?: number;
  step?: number;
}

/** For a range without a reading other than 0: where the nearest ones are, as the range can lie between two. */
function emptyRangeNote(range: Conductivity, whole: Conductivity, { from = -Infinity, to = Infinity }: Asked): string {
  const near = [whole.used.findLast((x) => x.mm < from), whole.used.find((x) => x.mm > to)].flatMap((x) => (x ? [`${m(x.mm)} m`] : []));
  // not "above 0": a reading below 0 is one too
  const not0 = (zeros: readonly Point[]) => (zeros.length ? " other than 0" : "");
  return `There is no conductivity reading${not0(range.zeros)} in the range asked. The nearest${not0(whole.zeros)} ${near.length === 1 ? "is" : "are"} at ${near.join(" and ")}.`;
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

function toRow(s: Step, height: number | undefined, zeros: boolean): CptStep {
  return {
    ...napEdges(s, height),
    gem: s.gem,
    min: s.min,
    max: s.max,
    metingen: s.metingen,
    ...(zeros ? { nulwaarden: s.zeros } : {}),
  };
}

/** One key set: `nulwaarden` is on every row as soon as one step has zeros, which keeps the rows a table. */
function toRows(stappen: readonly Step[], height: number | undefined): CptStep[] {
  const zeros = stappen.some((s) => s.zeros > 0);
  return stappen.map((s) => toRow(s, height, zeros));
}

function thinnedNote(metingen: number, { stappen, stapM }: Thinned, more: string): string[] {
  const filled = stappen.filter((s) => s.metingen > 0).length;
  if (metingen <= filled) return [];
  return [`${metingen} conductivity readings are thinned to ${filled} step${filled === 1 ? "" : "s"}${filled < stappen.length ? " with values" : ""}. min and max keep a thin layer visible.${more}`];
}

interface ConductivityPart {
  geleidbaarheid: CptConductivity | null;
  stappen: CptStep[];
  reden?: string;
  /** Stands before the notes on the positions. */
  rangeNotes: string[];
  notes: string[];
}

function without(reden: string): ConductivityPart {
  return { geleidbaarheid: null, stappen: [], reden, rangeNotes: [], notes: [] };
}

interface Shared {
  asked: Asked;
  height: number | undefined;
  /** The sentence on a finer step was already said. */
  saidFiner: boolean;
}

const conductivityPart = Effect.fn("bodem.cptMeasured")(function* (c: Cpt, p: Placed, { asked, height, saidFiner }: Shared): BodemFn<ConductivityPart> {
  const whole = conductivity(p.points);
  if (whole.used.length === 0) return without("BRO lists conductivity for this CPT, but it holds no usable reading: all are missing or exactly 0.");
  const inRange = p.points.filter((x) => x.mm >= (asked.from ?? -Infinity) && x.mm <= (asked.to ?? Infinity));
  const range = conductivity(inRange);
  const lastMm = lastValueMm(p);
  const gaps = inRange.filter((x) => x.ec === null && x.mm < lastMm).length;
  const thinned = yield* stepsOf(range, whole, asked);
  const control = controls(c.xml);
  const [gemetenVanM, gemetenTotM] = (whole.extent as [number, number]).map(m) as [number, number];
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
  return {
    geleidbaarheid,
    stappen: toRows(thinned.stappen, height),
    rangeNotes: range.used.length ? [] : [emptyRangeNote(range, whole, asked)],
    notes: [
      ...highNotes(range, gaps),
      ...leftOutNotes(range, gaps),
      ...conductivityEndNotes(p, asked.to),
      ...doubtNotes(range, asked.from !== undefined || asked.to !== undefined, whole, control),
      ...thinnedNote(range.used.length, thinned, saidFiner ? "" : finer(thinned.stapM, asked.step !== undefined)),
    ],
  };
});

const rowsAnswer = Effect.fn("bodem.cptRows")(function* (c: Cpt, p: Placed, asked: Asked): BodemFn<CptResult> {
  const height = hasNAP(c.facts, p) ? (c.facts.hoogteMNAP as number) : undefined;
  const cone = coneValues(p, c.measured, asked, height);
  const ec = c.measured[CONDUCTIVITY] ? yield* conductivityPart(c, p, { asked, height, saidFiner: cone.saidFiner }) : without(NO_EC);
  const notes = [...cone.rangeNotes, ...ec.rangeNotes, ...cone.first, ...positionNotes(c.facts, p), ...cone.notes, ...ec.notes, ...cone.standing];
  return answer(c, { sondeerwaarden: cone.sondeerwaarden, geleidbaarheid: ec.geleidbaarheid, stappen: ec.stappen, reden: ec.reden }, notes);
});

/** Without conductivity the facts are worth an answer on their own, as before these values were read. */
function unreadRows(c: Cpt, why: string): CptResult {
  return answer(c, { sondeerwaarden: null, geleidbaarheid: null, stappen: [], reden: NO_EC }, [`The values of this CPT could not be read: ${why}. So sondeerwaarden is null.`]);
}

const mmOf = (x: number | undefined) => (x === undefined ? undefined : Math.round(x * 1000));

const askedOf = Effect.fn("bodem.cptAsked")(function* (input: CptInput): BodemFn<Asked> {
  const asked = { from: mmOf(input.vanM), to: mmOf(input.totM), step: mmOf(input.stapM) };
  if (asked.from !== undefined && asked.to !== undefined && asked.from >= asked.to) return yield* inputError("vanM must be less than totM", "Both are depths in m below the reference point, for example vanM=2 totM=5.");
  return asked;
});

/** An FRD id is a BRO id as well, and models take it here (evals, route-280), so the hint names the tool that reads it. */
function idHint(id: string): string {
  // Only a whole id is promised to be readable there.
  if (/^FRD\d{12}$/.test(id)) return `An FRD id is a formation resistance dossier, not a CPT: bodem_resistivity reads it with frd=${id}.`;
  if (id.startsWith("FRD")) return "An FRD id is a formation resistance dossier, not a CPT, and has 12 digits: see bodem_resistivity.";
  return "A CPT id is CPT and 12 digits. Find one with bodem_nearby soort=sondering.";
}

export const cptValues = Effect.fn("bodem.cpt")(function* (input: CptInput): BodemFn<CptResult> {
  const id = input.cpt.trim().toUpperCase();
  if (!ID.test(id)) return yield* inputError(`not a CPT id: ${input.cpt}`, idHint(id));
  const asked = yield* askedOf(input);
  const xml = yield* broObject("cpt", id);
  if (xml === undefined) return yield* inputError(`${id} does not exist in the CPT register`, "Check the id. Find one with bodem_nearby soort=sondering.");
  const unknown = (why: string): UpstreamError => unreadable(objectUrl("cpt", id), `BRO gave ${id} in a shape that is not known: ${why}`);
  const measured = measuredColumns(xml);
  if (typeof measured === "string") return yield* unknown(measured);
  const c: Cpt = { id, xml, facts: facts(xml), measured };
  const rows = readRows(blocks(xml, "conePenetrationTest")[0] ?? "");
  if (typeof rows !== "string") return yield* rowsAnswer(c, place(rows, measured[1] as boolean), asked);
  if (measured[CONDUCTIVITY]) return yield* unknown(rows);
  return unreadRows(c, rows);
});
