/**
 * A groundwater series CSV of BRO as one value per day, and those days as day, month or year rows. Pure.
 */
import { splitCsvLine } from "../../lib/csv.ts";
import { daysBetween, daysInMonth } from "../../lib/dates.ts";
import { pushTo } from "../../lib/multimap.ts";
import { round } from "../../lib/numbers.ts";

export type Status = "beoordeeld" | "voorlopig" | "onbekend";
export type Per = "dag" | "maand" | "jaar";

export interface DayLevel {
  dag: string;
  mNAP: number;
  status: Status;
  /** The day's value is a bound: the real level lies below or above it. */
  grens: boolean;
}

export interface LevelRow {
  periode: string;
  gemMNAP: number;
  laagsteDagMNAP: number;
  hoogsteDagMNAP: number;
  dagen: number;
  dagenVoorlopig: number;
  /** Only when some day of the rows has an unknown quality status. */
  dagenOnbekend?: number;
  maanden?: number;
  onvolledig?: boolean;
  grenswaarde: "laagste" | "hoogste" | "beide" | null;
}

/** The value columns, best status first, with the column of each remark. Columns 5 and 6 (control) are never read. */
const COLUMNS: readonly { status: Status; value: number; note: number }[] = [
  { status: "beoordeeld", value: 3, note: 4 },
  { status: "voorlopig", value: 1, note: 2 },
  { status: "onbekend", value: 7, note: 8 },
];
const BOUNDS = new Set(["kleinerDanLimietwaarde", "groterDanLimietwaarde"]);
const DECIMALS = 3;
const DATED = /^\d{4}-\d{2}-\d{2}/;
/** How much later the unassessed copy of a measurement can stand: the summer time hour (GLD000000002796). */
const COPY_MS = 3_600_000;

interface Reading {
  rank: number;
  v: number;
  grens: boolean;
}

/** The best status that has a value in this row; a rejected value counts as none. */
function readingOf(cells: readonly string[]): Reading | undefined {
  for (const [rank, c] of COLUMNS.entries()) {
    const cell = cells[c.value];
    const note = cells[c.note] ?? "";
    if (!cell || note === "afgekeurd") continue;
    const v = Number(cell);
    if (Number.isFinite(v)) return { rank, v, grens: BOUNDS.has(note) };
  }
  return undefined;
}

/** The median of the day's values at its best status: provisional series hold raw spikes a mean would follow. */
function dayLevel(dag: string, readings: readonly Reading[]): DayLevel {
  let rank = COLUMNS.length;
  for (const r of readings) rank = Math.min(rank, r.rank);
  const used = readings.filter((r) => r.rank === rank).sort((a, b) => a.v - b.v);
  const high = used[Math.floor(used.length / 2)] as Reading;
  const low = used[Math.ceil(used.length / 2) - 1] as Reading;
  return { dag, mNAP: round((low.v + high.v) / 2, DECIMALS), status: (COLUMNS[rank] as (typeof COLUMNS)[number]).status, grens: low.grens || high.grens };
}

/** The rows of a series CSV after its header, one by one. */
function* csvRows(csv: string): Generator<string[]> {
  const lines = csv.split("\n");
  for (let i = 1; i < lines.length; i++) {
    // cells are trimmed: a cell of spaces would otherwise read as 0
    const cells = splitCsvLine((lines[i] as string).trimEnd(), ",").map((c) => c.trim());
    // without a real date there is no day to give the value to
    if (DATED.test(cells[0] as string) && !Number.isNaN(Date.parse(cells[0] as string))) yield cells;
  }
}

/** A value at one instant, as one key. */
function instantValue(instant: number, v: number): string {
  return `${instant} ${v}`;
}

/**
 * The instants with a value in the assessed column, and each value an hour after its instant. Asked of the CSV of
 * rejected and undecided values, these are the measurements to drop: the server's status filter only empties their
 * assessed cell and keeps the provisional one, which can stand in a row of its own an hour later, never earlier.
 */
export function assessedStamps(csv: string): Set<string> {
  const out = new Set<string>();
  for (const cells of csvRows(csv)) {
    const cell = cells[COLUMNS[0]?.value as number];
    if (!cell) continue;
    const instant = Date.parse(cells[0] as string);
    out.add(String(instant)).add(instantValue(instant + COPY_MS, Number(cell)));
  }
  return out;
}

/** The reading is one of the dropped measurements, or the unassessed copy of one. */
function isDropped(stamp: string, r: Reading, dropped: ReadonlySet<string>): boolean {
  if (dropped.size === 0) return false;
  const instant = Date.parse(stamp);
  return dropped.has(String(instant)) || (r.rank > 0 && dropped.has(instantValue(instant, r.v)));
}

/**
 * One value per day, oldest first, without the `dropped` measurements (see `assessedStamps`). The day is the first 10 characters
 * of the time stamp, which carries the Dutch offset; the rows may come in any order.
 */
export function dailyLevels(csv: string, dropped: ReadonlySet<string> = new Set()): DayLevel[] {
  const days = new Map<string, Reading[]>();
  for (const cells of csvRows(csv)) {
    const stamp = cells[0] as string;
    const reading = readingOf(cells);
    if (reading && !isDropped(stamp, reading, dropped)) pushTo(days, stamp.slice(0, 10), reading);
  }
  return [...days].map(([dag, rows]) => dayLevel(dag, rows)).sort((a, b) => a.dag.localeCompare(b.dag));
}

/** Days grouped by the first `length` characters of their date, in the order they come. */
function byPrefix(days: readonly DayLevel[], length: number): Map<string, DayLevel[]> {
  const out = new Map<string, DayLevel[]>();
  for (const d of days) pushTo(out, d.dag.slice(0, length), d);
  return out;
}

export function mean(values: readonly number[]): number {
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

function boundOf(low: boolean, high: boolean): LevelRow["grenswaarde"] {
  if (low && high) return "beide";
  if (low) return "laagste";
  return high ? "hoogste" : null;
}

/** Lowest and highest day of a period, and whether either of them is a bound. */
function extremes(days: readonly DayLevel[]): Pick<LevelRow, "laagsteDagMNAP" | "hoogsteDagMNAP" | "grenswaarde"> {
  let min = Infinity;
  let max = -Infinity;
  let minBound = false;
  let maxBound = false;
  for (const d of days) {
    if (d.mNAP < min) [min, minBound] = [d.mNAP, d.grens];
    else if (d.mNAP === min) minBound ||= d.grens;
    if (d.mNAP > max) [max, maxBound] = [d.mNAP, d.grens];
    else if (d.mNAP === max) maxBound ||= d.grens;
  }
  return { laagsteDagMNAP: min, hoogsteDagMNAP: max, grenswaarde: boundOf(minBound, maxBound) };
}

const PERIOD_LENGTH: Record<Per, number> = { dag: 10, maand: 7, jaar: 4 };

/** What decides whether a month or year is complete. */
export interface Coverage {
  van?: string;
  tot?: string;
  /** The Dutch date of today. */
  today: string;
  /** First and last day of the whole series. */
  first: string;
  last: string;
  /** Every day of the whole series, so the usual step does not change with van and tot; else the days of the rows. */
  series?: readonly DayLevel[];
}

/** A series may miss this many days at its start or end before the period there counts as incomplete. */
const EDGE_DAYS = 16;

/** First and last day of a month (YYYY-MM) or year (YYYY). */
function limits(periode: string): [string, string] {
  if (periode.length === 4) return [`${periode}-01-01`, `${periode}-12-31`];
  return [`${periode}-01`, `${periode}-${daysInMonth(Number(periode.slice(0, 4)), Number(periode.slice(5)))}`];
}

/** The period is cut by van or tot, is not over, or the series starts or ends well inside it. */
function partly(periode: string, c: Coverage): boolean {
  const [start, end] = limits(periode);
  const cut = (c.van !== undefined && c.van > start) || (c.tot !== undefined && c.tot < end);
  return cut || c.today <= end || daysBetween(start, c.first) > EDGE_DAYS || daysBetween(c.last, end) > EDGE_DAYS;
}

/** Months on each side of a month that show how often its well is read. */
const NEARBY_MONTHS = 3;

function monthNumber(month: string): number {
  return Number(month.slice(0, 4)) * 12 + Number(month.slice(5));
}

/** The median number of days between two days with a value; undefined with fewer than two days. */
function medianStep(days: readonly DayLevel[]): number | undefined {
  const gaps = gapsOf(days).sort((a, b) => a - b);
  if (!gaps.length) return undefined;
  return ((gaps[Math.floor(gaps.length / 2)] as number) + (gaps[Math.ceil(gaps.length / 2) - 1] as number)) / 2;
}

/**
 * Per month the usual step in the months around it: the larger of the step before and the step after, so the hand
 * readings before a well got a logger are not held against the daily values that follow. When neither is known the
 * month's own step counts; no entry without that.
 */
function usualSteps(days: readonly DayLevel[]): Map<string, number> {
  const months = byPrefix(days, 7);
  const byNumber = new Map([...months].map(([month, group]) => [monthNumber(month), group]));
  const steps = new Map<string, number>();
  for (const [month, own] of months) {
    const at = monthNumber(month);
    const side = (from: number) => medianStep(Array.from({ length: NEARBY_MONTHS }, (_, i) => byNumber.get(from + i) ?? []).flat());
    const known = [side(at - NEARBY_MONTHS), side(at + 1)].filter((s) => s !== undefined);
    const step = known.length ? Math.max(...known) : medianStep(own);
    if (step !== undefined) steps.set(month, step);
  }
  return steps;
}

/** The days between each two days that follow each other. */
function gapsOf(days: readonly DayLevel[]): number[] {
  return days.slice(1).map((d, i) => daysBetween((days[i] as DayLevel).dag, d.dag));
}

/**
 * The month has fewer than half the days the usual step would give. Whole days: readings every two weeks give two a
 * month, not 2.2, so a month with one of them is half and not less.
 */
function thin(month: string, count: number, steps: ReadonlyMap<string, number>): boolean {
  const step = steps.get(month);
  return step !== undefined && count < Math.floor((daysInMonth(Number(month.slice(0, 4)), Number(month.slice(5))) as number) / step) / 2;
}

function countOf(days: readonly DayLevel[], status: Status): number {
  let n = 0;
  for (const d of days) if (d.status === status) n++;
  return n;
}

/** A year is not whole when a month is missing, or when there is a hole in or between its months. */
function yearPartly(days: readonly DayLevel[], months: ReadonlyMap<string, readonly DayLevel[]>, steps: ReadonlyMap<string, number>): boolean {
  return months.size < 12 || [...months].some(([month, group]) => thin(month, group.length, steps)) || gapsOf(days).some((gap) => gap > 2 * EDGE_DAYS);
}

/** The mean of the period, and for a month or year whether it is complete. */
function summary(periode: string, days: readonly DayLevel[], per: Per, cover: Coverage, steps: ReadonlyMap<string, number>): Pick<LevelRow, "gemMNAP" | "maanden" | "onvolledig"> {
  if (per !== "jaar") {
    const gemMNAP = round(mean(days.map((d) => d.mNAP)), DECIMALS);
    return per === "dag" ? { gemMNAP } : { gemMNAP, onvolledig: partly(periode, cover) || thin(periode, days.length, steps) };
  }
  // a year is the mean of its month means, so a month with many measuring days does not weigh more
  const months = byPrefix(days, 7);
  const gemMNAP = round(mean([...months.values()].map((m) => mean(m.map((d) => d.mNAP)))), DECIMALS);
  return { gemMNAP, maanden: months.size, onvolledig: partly(periode, cover) || yearPartly(days, months, steps) };
}

function row(periode: string, days: readonly DayLevel[], per: Per, cover: Coverage, steps: ReadonlyMap<string, number>, unknown: boolean): LevelRow {
  const { laagsteDagMNAP, hoogsteDagMNAP, grenswaarde } = extremes(days);
  const { gemMNAP, ...complete } = summary(periode, days, per, cover, steps);
  return {
    periode,
    gemMNAP,
    laagsteDagMNAP,
    hoogsteDagMNAP,
    dagen: days.length,
    dagenVoorlopig: countOf(days, "voorlopig"),
    ...(unknown ? { dagenOnbekend: countOf(days, "onbekend") } : {}),
    ...complete,
    grenswaarde,
  };
}

/** `days` (oldest first) as one row per day, month or year. */
export function buckets(days: readonly DayLevel[], per: Per, cover: Coverage): LevelRow[] {
  const unknown = countOf(days, "onbekend") > 0;
  const steps = usualSteps(cover.series ?? days);
  return [...byPrefix(days, PERIOD_LENGTH[per])].map(([periode, group]) => row(periode, group, per, cover, steps, unknown));
}
