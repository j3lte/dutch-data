/**
 * The measured values of one CPT: cone resistance, friction, friction ratio and electrical conductivity per reading, where each reading lies, and the thinning
 * to steps. Pure: no requests. Only the `values` of the cone penetration test are read (a dissipation test has its
 * own), and a shape that is not the known one is refused, never guessed. Positions are whole mm, so that a step of
 * 0.1 m does not drift.
 */
import { attr } from "../../lib/xml-scan.ts";
import { blocks, value } from "./layers.ts";

/** The 25 columns in the order of the catalogue (6.3.13.1 to .25): the element in `parameters` and the Dutch name. */
export const COLUMNS = [
  ["penetrationLength", "sondeertrajectlengte"],
  ["depth", "diepte"],
  ["elapsedTime", "verlopen tijd"],
  ["coneResistance", "conusweerstand"],
  ["correctedConeResistance", "gecorrigeerde conusweerstand"],
  ["netConeResistance", "netto conusweerstand"],
  ["magneticFieldStrengthX", "magnetische veldsterkte x"],
  ["magneticFieldStrengthY", "magnetische veldsterkte y"],
  ["magneticFieldStrengthZ", "magnetische veldsterkte z"],
  ["magneticFieldStrengthTotal", "totale magnetische veldsterkte"],
  ["electricalConductivity", "elektrische geleidbaarheid"],
  ["inclinationEW", "helling oost-west"],
  ["inclinationNS", "helling noord-zuid"],
  ["inclinationX", "helling x"],
  ["inclinationY", "helling y"],
  ["inclinationResultant", "hellingresultante"],
  ["magneticInclination", "magnetische inclinatie"],
  ["magneticDeclination", "magnetische declinatie"],
  ["localFriction", "plaatselijke wrijving"],
  ["poreRatio", "poriënratio"],
  ["temperature", "temperatuur"],
  ["porePressureU1", "waterspanning u1"],
  ["porePressureU2", "waterspanning u2"],
  ["porePressureU3", "waterspanning u3"],
  ["frictionRatio", "wrijvingsgetal"],
] as const;

const LENGTH = 0;
const DEPTH = 1;
export const CONE_RESISTANCE = 3;
export const CONDUCTIVITY = 10;
const INCLINATION = 15;
export const FRICTION = 18;
export const FRICTION_RATIO = 24;
const MISSING = -999999;
/** The catalogue allows 0 to 200 m for the track length and the depth (6.3.13.1 and .2). */
const DEEPEST_M = 200;

const PARAMETER = /<(?:\w+:)?(\w+)>(ja|nee)<\//g;

/** Which columns the object says it measured; a text says why the shape is not known. */
export function measuredColumns(xml: string): boolean[] | string {
  const found = [...(blocks(xml, "parameters")[0] ?? "").matchAll(PARAMETER)];
  const same = found.length === COLUMNS.length && COLUMNS.every(([element], i) => found[i]?.[1] === element);
  return same ? found.map((m) => m[2] === "ja") : `its parameters are not the ${COLUMNS.length} known ones in the known order`;
}

/** Cone resistance (qc) and local friction (fs) in MPa and friction ratio (rf) in %; null when BRO gives no value. */
export interface ConeValues {
  qc: number | null;
  fs: number | null;
  rf: number | null;
}

/** One row of the values. Track length and depth in m, conductivity in S/m, inclination in degrees. */
export interface Reading extends ConeValues {
  l: number;
  d: number | null;
  ec: number | null;
  incl: number | null;
}

const ENCODING = /<(?:\w+:)?TextEncoding\s([^<>]*)>/;

function knownEncoding(test: string): boolean {
  const open = ENCODING.exec(test)?.[1] ?? "";
  return attr(open, "decimalSeparator") === "." && attr(open, "tokenSeparator") === "," && attr(open, "blockSeparator") === ";";
}

/** The number of a token: undefined when it is none. `Number("")` is 0, so an empty token is checked first. */
function numberOf(token: string): number | undefined {
  const n = token.trim() === "" ? Number.NaN : Number(token);
  return Number.isFinite(n) ? n : undefined;
}

/** A position BRO does not allow would give steps without end, or none to put the row in. */
function isPosition(n: number | null): boolean {
  return n === null || (n >= 0 && n <= DEEPEST_M);
}

function readingOf(row: string): Reading | undefined {
  const tokens = row.split(",");
  if (tokens.length !== COLUMNS.length) return undefined;
  const numbers = tokens.map(numberOf);
  if (numbers.includes(undefined) || numbers[LENGTH] === MISSING) return undefined;
  const at = (i: number) => (numbers[i] === MISSING ? null : (numbers[i] as number));
  if (!isPosition(at(LENGTH)) || !isPosition(at(DEPTH))) return undefined;
  return { l: numbers[LENGTH] as number, d: at(DEPTH), ec: at(CONDUCTIVITY), incl: at(INCLINATION), qc: at(CONE_RESISTANCE), fs: at(FRICTION), rf: at(FRICTION_RATIO) };
}

/** The rows of the `values` in the cone penetration test; a text says why the shape is not known. */
export function readRows(test: string): Reading[] | string {
  if (!knownEncoding(test)) return "its values are not encoded with the known separators";
  const text = value(test, "values");
  if (text === undefined) return "the cone penetration test holds no values";
  const rows = text.split(";");
  if (rows.at(-1) === "") rows.pop();
  const out: Reading[] = [];
  for (const row of rows) {
    const reading = readingOf(row);
    if (!reading) return `row ${out.length + 1} of its values is not ${COLUMNS.length} numbers with a track length and depth of 0 to ${DEEPEST_M} m`;
    out.push(reading);
  }
  return out;
}

export interface Point extends ConeValues {
  mm: number;
  /** S/m; null when BRO gives no value. */
  ec: number | null;
}

export interface Placed {
  langs: "diepte" | "sondeertrajectlengte";
  /** How far the delivered depth starts below the track length, when that is why the track length is used. */
  depthShortM?: number;
  /** Sorted by position: the rows of an object are not. */
  points: Point[];
  /** Rows without a depth. */
  dropped: number;
  /** By track length only: how much longer it is than the depth, by the recorded inclination. */
  tiltM: number | null;
  /** Position of the last row. */
  endMm: number;
}

/** A depth that starts further than this below the track length does not count from the reference point. */
const DEPTH_START_M = 0.1;

const toMm = (m: number) => Math.round(m * 1000);

/** The smallest (track length - depth), in whole mm: how far below the reference point the depth starts. */
function depthShort(rows: readonly Reading[]): number | undefined {
  let short: number | undefined;
  for (const r of rows) {
    if (r.d === null) continue;
    const d = toMm(r.l) - toMm(r.d);
    if (short === undefined || d < short) short = d;
  }
  return short === undefined ? undefined : short / 1000;
}

/** The largest part of the rows that may lack an inclination: often the first cm do. */
const MOST_WITHOUT_TILT = 0.05;

/** A row without an inclination takes that of the row above it, the first ones that of the first row that has it. */
function tilt(rows: readonly Reading[]): number | null {
  const sorted = rows.toSorted((a, b) => a.l - b.l);
  const lacking = sorted.filter((r) => r.incl === null).length;
  if (lacking === sorted.length || lacking > sorted.length * MOST_WITHOUT_TILT) return null;
  let incl = sorted.find((r) => r.incl !== null)?.incl as number;
  let loss = 0;
  for (const [i, r] of sorted.entries()) {
    incl = r.incl ?? incl;
    if (i > 0) loss += (r.l - (sorted[i - 1] as Reading).l) * (1 - Math.cos((incl * Math.PI) / 180));
  }
  return loss;
}

/** By depth when BRO delivers one that counts from the reference point, otherwise by track length. */
export function place(rows: readonly Reading[], depthMeasured: boolean): Placed {
  const short = depthMeasured ? depthShort(rows) : undefined;
  const byDepth = short !== undefined && short <= DEPTH_START_M;
  const points: Point[] = [];
  for (const r of rows) {
    const at = byDepth ? r.d : r.l;
    if (at !== null) points.push({ mm: toMm(at), ec: r.ec, qc: r.qc, fs: r.fs, rf: r.rf });
  }
  points.sort((a, b) => a.mm - b.mm);
  return {
    langs: byDepth ? "diepte" : "sondeertrajectlengte",
    ...(byDepth || short === undefined ? {} : { depthShortM: short }),
    points,
    dropped: rows.length - points.length,
    tiltM: byDepth ? null : tilt(rows),
    endMm: points.at(-1)?.mm ?? 0,
  };
}

/** From this on a reading is probably not the ground. */
const HIGH = 2;

export type Measured = Point & { ec: number };

export interface Conductivity {
  /** The readings that count: not missing and not exactly 0. */
  used: Measured[];
  zeros: Measured[];
  /** Readings of 2 S/m or more. */
  high: Measured[];
  zonderWaarde: number;
  /** Position of the first and last reading, a 0 included. */
  extent?: [number, number];
  /** The first of the lowest and of the highest. */
  laagste?: Measured;
  hoogste?: Measured;
}

/** `points` are sorted by position. */
export function conductivity(points: readonly Point[]): Conductivity {
  const out: Conductivity = { used: [], zeros: [], high: [], zonderWaarde: 0, laagste: undefined, hoogste: undefined };
  for (const p of points) {
    if (p.ec === null) {
      out.zonderWaarde++;
      continue;
    }
    const m = p as Measured;
    out.extent = [out.extent?.[0] ?? m.mm, m.mm];
    if (m.ec === 0) out.zeros.push(m);
    else {
      out.used.push(m);
      if (m.ec >= HIGH) out.high.push(m);
      if (!out.laagste || m.ec < out.laagste.ec) out.laagste = m;
      if (!out.hoogste || m.ec > out.hoogste.ec) out.hoogste = m;
    }
  }
  return out;
}

const STEPS_MM = [20, 50, 100, 200, 500, 1000, 2000, 5000] as const;
const MOST_STEPS = 60;
const MOST_OWN_STEPS = 300;

/** The first and last step (counted from `origin`) of the range a..b: [from, to), a reading on b stays below it. */
function stepIndexes(a: number, b: number, origin: number, step: number): [number, number] {
  const last = Math.max(Math.ceil((b - origin) / step) - 1, 0);
  return [Math.min(Math.floor((a - origin) / step), last), last];
}

function stepCount(a: number, b: number, origin: number, step: number): number {
  const [first, last] = stepIndexes(a, b, origin, step);
  return last - first + 1;
}

/** The smallest of the fixed steps that gives at most 60 of them; 5 m does for the deepest range. */
export function stepFor(a: number, b: number, origin: number): number {
  return STEPS_MM.find((s) => stepCount(a, b, origin, s) <= MOST_STEPS) ?? 5000;
}

/** The own step when it gives at most 300 steps, otherwise the smallest fixed one from it on that does. */
export function cappedStep(a: number, b: number, origin: number, step: number): number {
  if (stepCount(a, b, origin, step) <= MOST_OWN_STEPS) return step;
  return STEPS_MM.find((s) => s >= step && stepCount(a, b, origin, s) <= MOST_OWN_STEPS) ?? 5000;
}

/** Undefined when an own step gives at most 300 steps, otherwise the smallest step in mm that does. */
export function fittingStep(a: number, b: number, origin: number, step: number): number | undefined {
  if (stepCount(a, b, origin, step) <= MOST_OWN_STEPS) return undefined;
  let fits = Math.max(step + 1, Math.ceil((b - a) / MOST_OWN_STEPS));
  while (stepCount(a, b, origin, fits) > MOST_OWN_STEPS) fits++;
  return fits;
}

export interface Step {
  fromMm: number;
  toMm: number;
  gem: number | null;
  min: number | null;
  max: number | null;
  metingen: number;
  /** Readings of exactly 0, which the other numbers leave out. */
  zeros: number;
}

export interface Range {
  /** First and last position of the range. */
  a: number;
  b: number;
  /** The edges are multiples of the step from here. */
  origin: number;
  step: number;
  /** An asked end, which the last step does not pass. */
  end?: number;
}

export interface Grid {
  size: number;
  /** The step of a position within the range. */
  indexOf(mm: number): number;
  edges(i: number): { fromMm: number; toMm: number };
}

export function grid(r: Range): Grid {
  const [first, last] = stepIndexes(r.a, r.b, r.origin, r.step);
  return {
    size: last - first + 1,
    indexOf: (mm) => Math.min(Math.floor((mm - r.origin) / r.step), last) - first,
    edges: (i) => {
      const fromMm = r.origin + (first + i) * r.step;
      return { fromMm, toMm: Math.min(fromMm + r.step, r.end ?? Infinity) };
    },
  };
}

const decimals3 = (x: number) => Math.round(x * 1000) / 1000;

interface Bin {
  sum: number;
  min: number;
  max: number;
  n: number;
  zeros: number;
}

/** One row per step of the range, also where nothing was measured. The readings must lie within a..b. */
export function thin(c: Pick<Conductivity, "used" | "zeros">, r: Range): Step[] {
  const g = grid(r);
  const bins: Bin[] = Array.from({ length: g.size }, () => ({ sum: 0, min: Infinity, max: -Infinity, n: 0, zeros: 0 }));
  const binOf = (p: Point) => bins[g.indexOf(p.mm)] as Bin;
  for (const p of c.zeros) binOf(p).zeros++;
  for (const p of c.used) {
    const bin = binOf(p);
    bin.sum += p.ec;
    bin.min = Math.min(bin.min, p.ec);
    bin.max = Math.max(bin.max, p.ec);
    bin.n++;
  }
  return bins.map((bin, i) => {
    const filled = bin.n > 0;
    return {
      ...g.edges(i),
      gem: filled ? decimals3(bin.sum / bin.n) : null,
      min: filled ? decimals3(bin.min) : null,
      max: filled ? decimals3(bin.max) : null,
      metingen: bin.n,
      zeros: bin.zeros,
    };
  });
}
