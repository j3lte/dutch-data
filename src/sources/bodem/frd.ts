/**
 * One formation resistance dossier of the BRO (formatieweerstandonderzoek, FRD): the XML to measurements, and those to
 * a profile with the course per depth, or a table of all of them. No XML parser: the answer is cut once at its measurements
 * and each piece is searched for a fixed set of fields, so it stays linear.
 *
 * `z` is a height, not a depth below ground. The FRD catalogue (5.3.17.1) takes it from the top of the tube, as the
 * positions of the electrodes are, and the GMW catalogue (6.3.14.4) gives those against the well's local vertical
 * reference point. That is NAP for a well that says so, which only the record of the well tells.
 * https://docs.geostandaarden.nl/bro/def-im-FRD-20210701/ and https://docs.geostandaarden.nl/bro/gmw/ (read 2027-01-01)
 */
import { field } from "./objects.ts";

export interface Value {
  /** Height in m against the reference point of the well. */
  z: number;
  /** Apparent formation resistance in ohm metre. */
  ohmm: number;
  /** goedgekeurd, afgekeurd, onbeslist or onbekend (FRD catalogue 6.6). */
  status: string;
}

export interface Measurement {
  datum: string;
  /** From the top down. */
  waarden: Value[];
}

export interface Frd {
  frd: string;
  gmw: string;
  buis: number | null;
  /** geoohmkabelBepaling or elektromagnetischeBepaling; null when BRO has none (yet), as in empty dossiers. */
  methode: string | null;
  regime: string | null;
  inOnderzoek: boolean;
  uitRegistratie: boolean;
  /** By date. Only those with a calculated formation resistance. */
  metingen: Measurement[];
  /** Measurements with only the resistance between two electrodes in ohm, which allows no comparison between depths. */
  zonderBerekening: number;
}

const ID = field("broId");
const TUBE = field("tubeNumber");
const KIND = field("determinationType");
const REGIME = field("qualityRegime");
const REVIEW = field("underReview");
const DEREGISTERED = field("deregistered");
const DATE = field("measurementDate");
const COUNT = field("value");
const VALUES = field("values");

/** Both kinds hold their result in the same element (frdcommon.xsd 1.0), so both are read the same way. */
const MEASUREMENT = /<(?:\w+:)?related(?:GeoElectric|Electromagnetic)Measurement(?:\s[^<>]*)?>/;
const TUBE_START = /<(?:\w+:)?MonitoringTube[\s>]/;
/** An electromagnetic measurement has an array of raw conductivities before this one. */
const SERIES_START = /<(?:\w+:)?apparentFormationResistanceSeries(?:\s[^<>]*)?>/;
/** A kind of measurement that this reader does not know: any other related…Measurement. */
const UNKNOWN_MEASUREMENT = /<(?:\w+:)?related(?!(?:GeoElectric|Electromagnetic)Measurement[\s/>])\w*Measurement(?=[\s/>])/;
/** BRO gives the first day of the research only when there are measurements. */
const RESEARCHED = /<(?:\w+:)?researchFirstDate[\s>]/;
const ENCODING = /<(?:\w+:)?TextEncoding\s[^<>]*>/;
const SEPARATORS = ['decimalSeparator="."', 'tokenSeparator=","', 'blockSeparator=" "'];
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const SPACE = /\s+/;

function numberOf(s: string | undefined): number {
  return s === undefined || s === "" ? Number.NaN : Number(s);
}

function valueOf(record: string): Value | undefined {
  const [z, ohmm, status, ...rest] = record.split(",");
  const v = { z: numberOf(z), ohmm: numberOf(ohmm), status: status ?? "" };
  return Number.isFinite(v.z) && Number.isFinite(v.ohmm) && v.status !== "" && rest.length === 0 ? v : undefined;
}

/** The values of one series, or undefined when it is not written as expected: a guess would give wrong numbers. */
function seriesOf(xml: string): Value[] | undefined {
  const encoding = ENCODING.exec(xml)?.[0] ?? "";
  if (!SEPARATORS.every((s) => encoding.includes(s))) return undefined;
  const records = VALUES(xml)?.split(SPACE) ?? [];
  if (numberOf(COUNT(xml)) !== records.length) return undefined;
  // BRO delivers some measurements with every record twice (FRD000000000002, 2021-02-03)
  const values = [...new Set(records)].map(valueOf);
  return values.every((v) => v !== undefined) ? values.toSorted((a, b) => b.z - a.z) : undefined;
}

/** The dossier, or undefined when a part of it cannot be read: then none of it is to be trusted. */
export function parseFrd(xml: string): Frd | undefined {
  // its values would be missing from the answer without a word
  if (UNKNOWN_MEASUREMENT.test(xml)) return undefined;
  const [head = "", ...pieces] = xml.split(MEASUREMENT);
  const frd = ID(head);
  const tubeAt = head.search(TUBE_START);
  const tube = tubeAt < 0 ? "" : head.slice(tubeAt);
  const gmw = ID(tube);
  if (frd === undefined || gmw === undefined) return undefined;
  // measured, yet none found: written in a way this reader does not know, which is not the same as empty
  if (pieces.length === 0 && RESEARCHED.test(head)) return undefined;
  const metingen: Measurement[] = [];
  let zonderBerekening = 0;
  for (const piece of pieces) {
    const datum = DATE(piece) ?? "";
    if (!DAY.test(datum)) return undefined;
    const at = piece.search(SERIES_START);
    if (at < 0) {
      zonderBerekening++;
      continue;
    }
    const waarden = seriesOf(piece.slice(at));
    if (!waarden) return undefined;
    metingen.push({ datum, waarden });
  }
  metingen.sort((a, b) => a.datum.localeCompare(b.datum));
  const buis = numberOf(TUBE(tube));
  return { frd, gmw, buis: Number.isFinite(buis) ? buis : null, methode: KIND(head) ?? null, regime: REGIME(head) ?? null, inOnderzoek: REVIEW(head) === "ja", uitRegistratie: DEREGISTERED(head) === "ja", metingen, zonderBerekening };
}

/** Not judged, as archive data often is: shown, and marked. */
const SHOWN = new Set(["goedgekeurd", "onbekend"]);

/**
 * Why a value is not to be used, or undefined when it can be. No ground has a resistance of 0: an approved 0.0 is a
 * failed reading (69 in the dossiers of 2027-01-01) and would read as the saltest water there is.
 */
export function unusable(v: Value): string | undefined {
  if (!SHOWN.has(v.status)) return v.status;
  return v.ohmm > 0 ? undefined : "nul";
}

export function usable(v: Value): boolean {
  return unusable(v) === undefined;
}

/** One depth: its latest usable value, and how it went over the measurements given. */
export interface ProfileRow {
  z: number;
  ohmm: number | null;
  /** 1000 / ohmm. */
  mSm: number | null;
  datum: string | null;
  /** Of the shown value; without one, why the latest value of the depth is left out. */
  status: string;
  markering: string | null;
  /** Number of usable values. */
  bruikbaar: number;
  mediaanEerste5Ohmm: number | null;
  jarenEerste5: string | null;
  mediaanLaatste5Ohmm: number | null;
  jarenLaatste5: string | null;
}

interface Dated {
  datum: string;
  v: Value;
}

interface Depth {
  usable: Dated[];
  /** The latest value left out, with its reason. */
  leftOut: string;
}

/** A value this low is below any ground with even the saltest water: marked, not hidden. */
const IMPLAUSIBLE_OHMM = 0.2;
const FACTOR = 3;
const GROUP = 5;

function statusOf(v: Value): string {
  return v.ohmm > 0 ? v.status : `${v.status}, 0 gemeten`;
}

/** No more significant digits than `ohmm` has; BRO gives it with one decimal. */
function conductivity(ohmm: number): number {
  const digits = ohmm.toFixed(1).replace(".", "").replace(/^0+/, "").length;
  return Number((1000 / ohmm).toPrecision(digits));
}

/** Of an odd number of values. */
function median(values: readonly Dated[]): number {
  return values.map((d) => d.v.ohmm).toSorted((a, b) => a - b)[values.length >> 1] as number;
}

function yearsOf(values: readonly Dated[]): string {
  return `${values[0]?.datum.slice(0, 4)}-${values.at(-1)?.datum.slice(0, 4)}`;
}

type Trend = Pick<ProfileRow, "mediaanEerste5Ohmm" | "jarenEerste5" | "mediaanLaatste5Ohmm" | "jarenLaatste5">;

/** Below twice the group size the first and the last group would share values. */
function trendOf(values: readonly Dated[]): Trend {
  if (values.length < 2 * GROUP) return { mediaanEerste5Ohmm: null, jarenEerste5: null, mediaanLaatste5Ohmm: null, jarenLaatste5: null };
  const first = values.slice(0, GROUP);
  const last = values.slice(-GROUP);
  return { mediaanEerste5Ohmm: median(first), jarenEerste5: yearsOf(first), mediaanLaatste5Ohmm: median(last), jarenLaatste5: yearsOf(last) };
}

/** More than FACTOR times off the median of the five before it: can be a fault or a real change. */
function jumps(ohmm: number, before: readonly Dated[]): boolean {
  if (before.length < GROUP) return false;
  const usual = median(before.slice(-GROUP));
  return ohmm > usual * FACTOR || ohmm * FACTOR < usual;
}

function markOf(ohmm: number, before: readonly Dated[]): string | null {
  const marks = [...(jumps(ohmm, before) ? ["afwijkend"] : []), ...(ohmm <= IMPLAUSIBLE_OHMM ? ["onwaarschijnlijk laag"] : [])];
  return marks.length ? marks.join(", ") : null;
}

/** The rows of one depth: one per usable value of its last date, or one that says why there is none. */
function rowsOf(z: number, { usable: values, leftOut }: Depth): ProfileRow[] {
  const trend = { bruikbaar: values.length, ...trendOf(values) };
  const datum = values.at(-1)?.datum;
  if (datum === undefined) return [{ z, ohmm: null, mSm: null, datum: null, status: leftOut, markering: null, ...trend }];
  let from = values.length - 1;
  while (from > 0 && values[from - 1]?.datum === datum) from--;
  const before = values.slice(Math.max(0, from - GROUP), from);
  return values.slice(from).map(({ v }) => ({ z, ohmm: v.ohmm, mSm: conductivity(v.ohmm), datum, status: v.status, markering: markOf(v.ohmm, before), ...trend }));
}

/** Every depth measured in `all` (by date), from the top down. */
export function profile(all: readonly Measurement[]): ProfileRow[] {
  const depths = new Map<number, Depth>();
  for (const { datum, waarden } of all) {
    for (const v of waarden) {
      let depth = depths.get(v.z);
      if (!depth) depths.set(v.z, (depth = { usable: [], leftOut: "" }));
      if (usable(v)) depth.usable.push({ datum, v });
      else depth.leftOut = statusOf(v);
    }
  }
  return [...depths].toSorted((a, b) => b[0] - a[0]).flatMap(([z, depth]) => rowsOf(z, depth));
}

export type MatrixRow = Record<string, string | number | null>;

export interface Matrix {
  reeks: MatrixRow[];
  /** Number of values left out per reason; `dubbel`: two different usable values at one depth and date. */
  weggelaten: Record<string, number>;
}

/** The column of a depth. Always two decimals: JavaScript moves a key like "3" to the front of every row. */
function column(z: number): string {
  return z.toFixed(2);
}

export function matrix(all: readonly Measurement[]): Matrix {
  const depths = [...new Set(all.flatMap((m) => m.waarden.map((v) => v.z)))].toSorted((a, b) => b - a).map(column);
  const weggelaten: Record<string, number> = {};
  const leaveOut = (reason: string) => {
    weggelaten[reason] = (weggelaten[reason] ?? 0) + 1;
  };
  const reeks = all.map(({ datum, waarden }) => {
    const row: MatrixRow = { datum };
    for (const d of depths) row[d] = null;
    const seen = new Set<string>();
    for (const v of waarden) {
      const reason = unusable(v);
      const key = column(v.z);
      if (reason !== undefined) leaveOut(reason);
      else if (seen.has(key)) {
        if (row[key] !== null) leaveOut("dubbel");
        row[key] = null;
      } else {
        seen.add(key);
        row[key] = v.ohmm;
      }
    }
    return row;
  });
  return { reeks, weggelaten };
}
