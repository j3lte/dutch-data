/**
 * Cone resistance, local friction and friction ratio of one CPT: a summary per quantity over the range asked, steps
 * over depth, and the notes that hold for these values. Pure: no requests. One pass over the rows for the summaries and
 * one for the steps.
 */
import { cappedStep, CONE_RESISTANCE, FRICTION, FRICTION_RATIO, grid, stepFor, type Grid, type Placed, type Point } from "./cpt-values.ts";

interface Quantity {
  key: "qc" | "fs" | "rf";
  column: number;
  grootheid: "conusweerstand" | "plaatselijke wrijving" | "wrijvingsgetal";
  eenheid: "MPa" | "%";
  /** The name in a note that is written in English words. */
  english: "cone resistance" | "friction" | "friction ratio";
  /** 10 to the number of decimals of the catalogue. */
  scale: number;
}

/** In the order of the answer. */
const CONE: Quantity = { key: "qc", column: CONE_RESISTANCE, grootheid: "conusweerstand", english: "cone resistance", eenheid: "MPa", scale: 1000 };
const SLEEVE: Quantity = { key: "fs", column: FRICTION, grootheid: "plaatselijke wrijving", english: "friction", eenheid: "MPa", scale: 1000 };
const RATIO: Quantity = { key: "rf", column: FRICTION_RATIO, grootheid: "wrijvingsgetal", english: "friction ratio", eenheid: "%", scale: 10 };
const QUANTITIES = [CONE, SLEEVE, RATIO];

export interface ConeSummary {
  grootheid: Quantity["grootheid"];
  eenheid: Quantity["eenheid"];
  metingen: number;
  zonderWaarde: number;
  gem: number | null;
  laagste: number | null;
  laagsteOpM: number | null;
  hoogste: number | null;
  hoogsteOpM: number | null;
}

export interface ConeStep {
  vanM: number;
  totM: number;
  vanMNAP?: number;
  totMNAP?: number;
  conusGem: number | null;
  conusMin: number | null;
  conusMax: number | null;
  wrijvingGem: number | null;
  wrijvingsgetalGem: number | null;
  wrijvingsgetalMin: number | null;
  wrijvingsgetalMax: number | null;
}

export interface Cone {
  langs: Placed["langs"];
  gemetenVanM: number;
  gemetenTotM: number;
  stapM: number | null;
  grootheden: ConeSummary[];
  stappen: ConeStep[];
}

export interface ConeAnswer {
  sondeerwaarden: Cone | null;
  /** Stands before the notes on the positions. */
  rangeNotes: string[];
  notes: string[];
  /** What the numbers cannot tell. First of the notes: put last, models still gave a verdict on a foundation (evals, #238). */
  first: string[];
  /** What the values are. */
  standing: string[];
  /** `notes` holds the sentence on a finer step. */
  saidFiner: boolean;
}

/** The asked range and own step, in whole mm. */
export interface ConeAsked {
  from?: number;
  to?: number;
  step?: number;
}

export function m(mm: number): number {
  return mm / 1000;
}

export function between(first: number, last: number): string {
  return first === last ? `at ${m(first)} m` : `between ${m(first)} and ${m(last)} m`;
}

/** The edges of a step in m, and in m NAP when the height of the reference point is given. */
export function napEdges(s: { fromMm: number; toMm: number }, height: number | undefined): { vanM: number; totM: number; vanMNAP?: number; totMNAP?: number } {
  const nap = (mm: number) => (Math.round((height as number) * 1000) - mm) / 1000;
  return { vanM: m(s.fromMm), totM: m(s.toMm), ...(height === undefined ? {} : { vanMNAP: nap(s.fromMm), totMNAP: nap(s.toMm) }) };
}

/** What shows more, or nothing when the step is the smallest there is. */
export function finer(stapM: number | null, own: boolean): string {
  if (stapM === null || stapM <= 0.02) return "";
  return own ? " A smaller stapM shows more detail, if needed with a smaller range." : " A smaller range with vanM and totM shows more detail.";
}

/** Readings of one kind: how many and where. */
interface Span {
  n: number;
  first: number;
  last: number;
}

function noSpan(): Span {
  return { n: 0, first: 0, last: 0 };
}

function add(s: Span, mm: number): void {
  if (s.n === 0) s.first = mm;
  s.last = mm;
  s.n++;
}

function join(into: Span, more: Span): void {
  if (more.n === 0) return;
  if (into.n === 0) into.first = more.first;
  into.last = more.last;
  into.n += more.n;
}

interface Found {
  quantity: Quantity;
  /** First and last position with a value in the whole CPT. */
  whole: Span;
  /** Readings with a value in the range asked. */
  used: Span;
  zonderWaarde: number;
  sum: number;
  low?: { value: number; mm: number };
  high?: { value: number; mm: number };
  /** Readings of 0 or lower. */
  atOrBelow0: Span;
  /** How many of those have a friction ratio in the same row. */
  besideRatio: number;
  /** Missing in the range, between the first and the last value of the whole CPT. */
  gap: Span;
  /** Missing since the latest value: a gap only when another value follows. */
  open: Span;
}

function noneFound(quantity: Quantity): Found {
  return { quantity, whole: noSpan(), used: noSpan(), zonderWaarde: 0, sum: 0, atOrBelow0: noSpan(), besideRatio: 0, gap: noSpan(), open: noSpan() };
}

function addValue(f: Found, value: number, { mm, rf }: Point): void {
  add(f.used, mm);
  f.sum += value;
  if (!f.low || value < f.low.value) f.low = { value, mm };
  if (!f.high || value > f.high.value) f.high = { value, mm };
  if (value <= 0) {
    add(f.atOrBelow0, mm);
    if (rf !== null) f.besideRatio++;
  }
}

function take(f: Found, p: Point, inRange: boolean): void {
  const value = p[f.quantity.key];
  if (value === null) {
    if (!inRange) return;
    f.zonderWaarde++;
    if (f.whole.n > 0) add(f.open, p.mm);
    return;
  }
  add(f.whole, p.mm);
  join(f.gap, f.open);
  f.open = noSpan();
  if (inRange) addValue(f, value, p);
}

function inside(mm: number, asked: ConeAsked): boolean {
  return mm >= (asked.from ?? -Infinity) && mm <= (asked.to ?? Infinity);
}

/** `points` are sorted by position; three quantities, so the inner loop is a constant. */
function summarise(points: readonly Point[], quantities: readonly Quantity[], asked: ConeAsked): Found[] {
  const found = quantities.map(noneFound);
  for (const p of points) {
    const inRange = inside(p.mm, asked);
    for (const f of found) take(f, p, inRange);
  }
  return found;
}

function rounded(x: number, { scale }: Quantity): number {
  return Math.round(x * scale) / scale;
}

function toSummary(f: Found): ConeSummary {
  const n = f.used.n;
  return {
    grootheid: f.quantity.grootheid,
    eenheid: f.quantity.eenheid,
    metingen: n,
    zonderWaarde: f.zonderWaarde,
    gem: n ? rounded(f.sum / n, f.quantity) : null,
    laagste: f.low?.value ?? null,
    laagsteOpM: f.low ? m(f.low.mm) : null,
    hoogste: f.high?.value ?? null,
    hoogsteOpM: f.high ? m(f.high.mm) : null,
  };
}

interface Bin {
  sum: number;
  min: number;
  max: number;
  n: number;
}

interface Binned {
  /** Per quantity of QUANTITIES, one bin per step. */
  bins: Bin[][];
  /** Readings with at least one value, and the steps that hold them. */
  readings: number;
  filled: number;
}

function addToBin(bin: Bin, value: number): void {
  bin.sum += value;
  bin.min = Math.min(bin.min, value);
  bin.max = Math.max(bin.max, value);
  bin.n++;
}

/** A row with a value in the range lies within the grid; one without any value may not, and is skipped. */
function fill(points: readonly Point[], measured: readonly Quantity[], asked: ConeAsked, g: Grid): Binned {
  const bins = QUANTITIES.map(() => Array.from({ length: g.size }, (): Bin => ({ sum: 0, min: Infinity, max: -Infinity, n: 0 })));
  const used = new Uint8Array(g.size);
  let readings = 0;
  for (const p of points) {
    if (!inside(p.mm, asked) || measured.every((q) => p[q.key] === null)) continue;
    const i = g.indexOf(p.mm);
    readings++;
    used[i] = 1;
    for (const q of measured) {
      const value = p[q.key];
      if (value !== null) addToBin(bins[QUANTITIES.indexOf(q)]?.[i] as Bin, value);
    }
  }
  return { bins, readings, filled: used.reduce((n, x) => n + x, 0) };
}

interface Numbers {
  gem: number | null;
  min: number | null;
  max: number | null;
}

function numbers(bin: Bin, q: Quantity): Numbers {
  if (bin.n === 0) return { gem: null, min: null, max: null };
  return { gem: rounded(bin.sum / bin.n, q), min: rounded(bin.min, q), max: rounded(bin.max, q) };
}

function toStep(binned: Binned, g: Grid, i: number, height: number | undefined): ConeStep {
  const [cone, sleeve, ratio] = QUANTITIES.map((q, k) => numbers(binned.bins[k]?.[i] as Bin, q)) as [Numbers, Numbers, Numbers];
  return {
    ...napEdges(g.edges(i), height),
    conusGem: cone.gem,
    conusMin: cone.min,
    conusMax: cone.max,
    wrijvingGem: sleeve.gem,
    wrijvingsgetalGem: ratio.gem,
    wrijvingsgetalMin: ratio.min,
    wrijvingsgetalMax: ratio.max,
  };
}

interface Thinned {
  stapM: number | null;
  stappen: ConeStep[];
  readings: number;
  filled: number;
}

/** The steps over the part of the asked range that was measured; `extent` is that of the whole CPT. */
function thinned(points: readonly Point[], measured: readonly Quantity[], asked: ConeAsked, extent: [number, number], height: number | undefined): Thinned {
  const a = Math.max(asked.from ?? 0, extent[0]);
  const b = Math.min(asked.to ?? Infinity, extent[1]);
  const origin = asked.from ?? 0;
  const step = asked.step === undefined ? stepFor(a, b, origin) : cappedStep(a, b, origin, asked.step);
  const g = grid({ a, b, origin, step, end: asked.to });
  const binned = fill(points, measured, asked, g);
  return { stapM: m(step), stappen: Array.from({ length: g.size }, (_, i) => toStep(binned, g, i, height)), readings: binned.readings, filled: binned.filled };
}

const NOTHING_THINNED: Thinned = { stapM: null, stappen: [], readings: 0, filled: 0 };

/** "a", "a and b" or "a, b and c", or the same with "or". */
function listed(words: readonly string[], last: "and" | "or" = "and"): string {
  return words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} ${last} ${words.at(-1)}`;
}

function notMeasuredNotes(measured: readonly Quantity[]): string[] {
  const names = QUANTITIES.filter((q) => !measured.includes(q)).map((q) => q.grootheid);
  return names.length ? [`This CPT did not measure ${listed(names)}.`] : [];
}

/** A quantity that the object lists as measured, but without a value in any row. */
function noReadingNotes(found: readonly Found[]): string[] {
  const names = found.filter((f) => f.whole.n === 0).map((f) => f.quantity.grootheid);
  return names.length ? [`BRO lists ${listed(names)} for this CPT, but it holds no reading of ${names.length === 1 ? "it" : "them"}.`] : [];
}

/** Not every reading has a friction ratio in its row, so "a" ratio is spoken of when there are several readings. */
function besideRatioClause({ atOrBelow0, besideRatio }: Found): string {
  if (besideRatio === 0) return "";
  return atOrBelow0.n === 1 ? "; the friction ratio beside it says little" : "; a friction ratio beside them says little";
}

/** The friction ratio is not a reading of its own, so a 0 of it says nothing more. */
function zeroNotes(found: readonly Found[], hasRatio: boolean): string[] {
  return found.flatMap((f) => {
    const { quantity, atOrBelow0: s } = f;
    if (quantity === RATIO || s.n === 0) return [];
    const one = s.n === 1;
    const beside = hasRatio ? besideRatioClause(f) : "";
    return [`${quantity.grootheid}: ${one ? "1 reading is" : `${s.n} readings are`} 0 or lower, ${between(s.first, s.last)}. ${one ? "It counts" : "They count"} as delivered${beside}.`];
  });
}

function gapNotes(found: readonly Found[]): string[] {
  return found.flatMap(({ quantity, gap }) =>
    gap.n === 0
      ? []
      : [
          `${quantity.grootheid}: ${gap.n === 1 ? "1 reading is" : `${gap.n} readings are`} missing ${between(gap.first, gap.last)}, not counting the start and end of the test. A mean there is of the readings that remain; null means there are none. Missing is not 0.`,
        ],
  );
}

function stepNotes(asked: number | undefined, stapM: number | null): string[] {
  if (asked === undefined || stapM === null || m(asked) === stapM) return [];
  return [`stapM ${m(asked)} gives more than 300 steps for sondeerwaarden, so those are per ${stapM} m.`];
}

/** What min and max are given of. */
function extremesOf(measured: readonly Quantity[]): string {
  const names = [...(measured.includes(CONE) ? ["the cone resistance"] : []), ...(measured.includes(RATIO) ? ["the friction ratio"] : [])];
  return names.length ? ` Min and Max of ${listed(names)} keep a thin layer visible.` : "";
}

/** Only a quantity with a reading in the range asked has a Min and Max to speak of. */
function thinnedNotes(t: Thinned, found: readonly Found[], more: string): string[] {
  if (t.readings <= t.filled) return [];
  const steps = `${t.filled} step${t.filled === 1 ? "" : "s"}${t.filled < t.stappen.length ? " with values" : ""}`;
  return [`sondeerwaarden: ${t.readings} readings are thinned to ${steps}.${extremesOf(found.filter((f) => f.used.n > 0).map((f) => f.quantity))}${more}`];
}

const NOTE_RATIO = "wrijvingsgetal is the friction ratio as BRO delivers it, not recalculated; wrijvingsgetalGem is the mean of those ratios.";
const NOTE_NUMBERS =
  "These are measurements. They do not say which soil this is, what it can bear or which foundation fits. Asked for that, give the numbers and no verdict, not even a probable one: a geotechnical engineer judges it, with the load and an investigation on the spot.";

function none(why: string): ConeAnswer {
  return { sondeerwaarden: null, first: [], rangeNotes: [], notes: [why], standing: [], saidFiner: false };
}

function extentOf(found: readonly Found[]): [number, number] | undefined {
  const spans = found.map((f) => f.whole).filter((s) => s.n > 0);
  if (spans.length === 0) return undefined;
  return [Math.min(...spans.map((s) => s.first)), Math.max(...spans.map((s) => s.last))];
}

/**
 * Says what the CPT does have. A quantity without any reading is not named, because the CPT holds it nowhere. A range
 * that overlaps what was measured lies between two readings: "from ... to" would then seem to contradict the note, so
 * it says "between ... but not in this range". It speaks of these quantities only: conductivity may have readings there.
 */
function outsideNote(found: readonly Found[], [first, last]: [number, number], { from = -Infinity, to = Infinity }: ConeAsked): string {
  const names = found.filter((f) => f.whole.n > 0).map((f) => f.quantity.english);
  const none = `There is no ${listed(names, "or")} in the range asked.`;
  const has = `${none} This CPT has ${names.length === 1 ? "it" : "them"}`;
  if (from <= last && to >= first) return `${has} between ${m(first)} and ${m(last)} m, but not in this range.`;
  const where = first === last ? `at ${m(first)} m` : `from ${m(first)} to ${m(last)} m`;
  return `${has} ${where}.`;
}

/** `flags` says per column what the object measured; `height` is that of the reference point, for m NAP. */
export function coneValues(placed: Placed, flags: readonly boolean[], asked: ConeAsked, height: number | undefined): ConeAnswer {
  const measured = QUANTITIES.filter((q) => flags[q.column]);
  if (measured.length === 0) return none(`This CPT did not measure ${listed(QUANTITIES.map((q) => q.grootheid))}, so sondeerwaarden is null.`);
  const found = summarise(placed.points, measured, asked);
  const extent = extentOf(found);
  if (!extent) return none("BRO lists cone resistance or friction for this CPT, but it holds no reading of them, so sondeerwaarden is null.");
  const inRange = found.some((f) => f.used.n > 0);
  const t = inRange ? thinned(placed.points, measured, asked, extent, height) : NOTHING_THINNED;
  const own = asked.step !== undefined && t.stapM === m(asked.step);
  const more = t.readings > t.filled ? finer(t.stapM, own) : "";
  const [gemetenVanM, gemetenTotM] = [m(extent[0]), m(extent[1])];
  return {
    sondeerwaarden: { langs: placed.langs, gemetenVanM, gemetenTotM, stapM: t.stapM, grootheden: found.map(toSummary), stappen: t.stappen },
    rangeNotes: inRange ? [] : [outsideNote(found, extent, asked)],
    notes: [...notMeasuredNotes(measured), ...noReadingNotes(found), ...zeroNotes(found, measured.includes(RATIO)), ...gapNotes(found), ...stepNotes(asked.step, t.stapM), ...thinnedNotes(t, found, more)],
    first: [NOTE_NUMBERS],
    standing: found.some((f) => f.quantity === RATIO && f.whole.n > 0) ? [NOTE_RATIO] : [],
    saidFiner: more !== "",
  };
}
