/**
 * rws_water_series: a period (local dates, default span per kind), the DD-API series, and downsampling so a long
 * period stays readable: raw up to 300 points, else hourly buckets while there are at most 300 of them, else daily.
 * Buckets are local (Europe/Amsterdam) hours and days.
 */
import { inputError } from "../../core/errors.ts";
import { addDays, amsterdamIso, isDay, localMs } from "../../lib/dates.ts";
import { wallMs } from "../shared/wall.ts";

export type Soort = "meting" | "verwachting" | "astronomisch";

export interface Point {
  tijd: string;
  waarde: number | null;
}
/** min and max are absent for a direction; gem is null when the directions cancel out. */
export interface Bucket {
  tijd: string;
  min?: number;
  gem: number | null;
  max?: number;
  n: number;
}
export interface Shaped {
  resolutie: "raw" | "uur" | "dag";
  punten: Point[] | Bucket[];
}

const HOUR_MS = 3_600_000;
const STEP_MS = 600_000;
const MAX_SPAN_DAYS = 93;
const MAX_POINTS = 300;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** A DD-API time: local, milliseconds, offset with a colon. */
export function ddapiTime(ms: number): string {
  const iso = amsterdamIso(ms);
  return `${iso.slice(0, 19)}.000${iso.slice(19)}`;
}

function defaultSpanMs(soort: Soort): number {
  return (soort === "meting" ? 24 : 48) * HOUR_MS;
}

function bounds(soort: Soort, van: string | undefined, tot: string | undefined, now: Date): [number, number] {
  const span = defaultSpanMs(soort);
  // tot is exclusive, so one day is van D, tot D+1; the same plain date twice means that day, not an empty period
  if (van !== undefined && tot !== undefined) return [localMs(van, "van"), localMs(van === tot && DATE.test(tot) && isDay(tot) ? addDays(tot, 1) : tot, "tot")];
  if (van !== undefined) return [localMs(van, "van"), localMs(van, "van") + span];
  if (tot !== undefined) return [localMs(tot, "tot") - span, localMs(tot, "tot")];
  // whole 10 minutes (the DD-API's own step): the period, and with it the cache key, holds for 10 minutes
  const t = Math.floor(now.getTime() / STEP_MS) * STEP_MS;
  return soort === "meting" ? [t - span, t] : [t, t + span];
}

/** The period in epoch ms: at most `maxDays` (93 for points or buckets, 366 for a summary, fetched in pieces). */
export function seriesBounds(soort: Soort, van: string | undefined, tot: string | undefined, now: Date, maxDays = MAX_SPAN_DAYS): [number, number] {
  const [a, b] = bounds(soort, van, tot, now);
  if (a >= b) throw inputError("van is not before tot", "Give van earlier than tot.");
  if (wallMs(b) - wallMs(a) > maxDays * 24 * HOUR_MS) {
    const hint = maxDays === MAX_SPAN_DAYS ? `At most ${MAX_SPAN_DAYS} days per call: split it, or use samenvatting (up to 366 days).` : `At most ${maxDays} days per call: split it.`;
    throw inputError("period too long", hint);
  }
  return [a, b];
}

export function seriesPeriod(soort: Soort, van: string | undefined, tot: string | undefined, now: Date): { van: string; tot: string } {
  const [a, b] = seriesBounds(soort, van, tot, now);
  return { van: ddapiTime(a), tot: ddapiTime(b) };
}

/**
 * The grootheden in `graad` that are a direction (DD-API catalog, 2026-12-22). WINDRTG_SD and S0BH are spreads in
 * degrees, and temperature is `oC`: those average like any number.
 */
const DIRECTIONS = new Set(["STROOMRTG", "TH0", "TH3", "WINDRTG", "WR1"]);
export function isDirection(grootheid: string): boolean {
  return DIRECTIONS.has(grootheid.toUpperCase());
}

export const DIRECTION_NOTE = "A direction in degrees: gem is the vector mean (null when they cancel out); min, max and percentiles are left out. North is 360 in a raw point and 0 in a mean.";

const RAD = Math.PI / 180;
/** Below this mean vector length the directions cancel out: there is no mean direction. */
const NO_DIRECTION = 1e-6;

export interface Vector {
  x: number;
  y: number;
}

export function addDirection(v: Vector, degrees: number, weight = 1): void {
  v.x += Math.cos(degrees * RAD) * weight;
  v.y += Math.sin(degrees * RAD) * weight;
}

/** The mean direction in [0, 360) of a vector sum over a total weight. */
export function meanDirection(v: Vector, weight: number): number | null {
  if (weight <= 0 || Math.hypot(v.x, v.y) / weight < NO_DIRECTION) return null;
  const degrees = Math.round((Math.atan2(v.y, v.x) / RAD) * 100) / 100;
  // add 360 only when negative: (x + 360) % 360 leaves float noise
  return (degrees < 0 ? degrees + 360 : degrees) % 360 || 0;
}

interface Acc {
  tijd: string;
  min: number;
  max: number;
  sum: number;
  n: number;
}

/** A key function that formats once per UTC hour (offsets change on the hour, so every point of an hour shares its key). */
function perHour(key: (ms: number) => string): (ms: number) => string {
  const seen = new Map<number, string>();
  return (ms) => {
    const hour = Math.floor(ms / HOUR_MS);
    let k = seen.get(hour);
    if (k === undefined) {
      k = key(hour * HOUR_MS);
      seen.set(hour, k);
    }
    return k;
  };
}

function hourKey(ms: number): string {
  const iso = amsterdamIso(ms);
  return `${iso.slice(0, 13)}:00:00${iso.slice(19)}`;
}

function dayKey(ms: number): string {
  return amsterdamIso(ms).slice(0, 10);
}

function directionBucket(points: readonly { ms: number; v: number }[], key: (ms: number) => string): Bucket[] {
  const acc = new Map<string, Vector & { n: number }>();
  for (const p of points) {
    const k = key(p.ms);
    let a = acc.get(k);
    if (!a) acc.set(k, (a = { x: 0, y: 0, n: 0 }));
    addDirection(a, p.v);
    a.n++;
  }
  return [...acc].map(([tijd, a]) => ({ tijd, gem: meanDirection(a, a.n), n: a.n }));
}

function bucket(points: readonly { ms: number; v: number }[], key: (ms: number) => string): Bucket[] {
  const acc = new Map<string, Acc>();
  for (const p of points) {
    const k = key(p.ms);
    const a = acc.get(k);
    if (!a) acc.set(k, { tijd: k, min: p.v, max: p.v, sum: p.v, n: 1 });
    else {
      a.min = Math.min(a.min, p.v);
      a.max = Math.max(a.max, p.v);
      a.sum += p.v;
      a.n++;
    }
  }
  return [...acc.values()].map((a) => ({ tijd: a.tijd, min: a.min, gem: Math.round((a.sum / a.n) * 100) / 100, max: a.max, n: a.n }));
}

export function shapeSeries(points: readonly Point[], direction = false): Shaped {
  const valid = points.filter((p): p is { tijd: string; waarde: number } => p.waarde !== null);
  if (valid.length <= MAX_POINTS) return { resolutie: "raw", punten: valid };
  const timed = valid.map((p) => ({ ms: Date.parse(p.tijd), v: p.waarde }));
  const group = direction ? directionBucket : bucket;
  const hours = group(timed, perHour(hourKey));
  return hours.length <= MAX_POINTS ? { resolutie: "uur", punten: hours } : { resolutie: "dag", punten: group(timed, perHour(dayKey)) };
}

export interface Quarter {
  from: number;
  to: number;
}

/** Local midnight of the first day of a quarter (`q` 0-3; 4 is the next year's first). */
function quarterStart(year: number, q: number): number {
  const y = year + Math.floor(q / 4);
  return localMs(`${y}-${String((q % 4) * 3 + 1).padStart(2, "0")}-01`, "van");
}

/**
 * The calendar quarters (local Europe/Amsterdam) that overlap `[a, b]`, as `[from, to]` (the DD-API includes both
 * ends). Fixed boundaries, so the same chunk is asked for again by the next call over any period inside it.
 */
export function quarterChunks(a: number, b: number): Quarter[] {
  const first = amsterdamIso(a);
  const year = Number(first.slice(0, 4));
  let q = Math.floor((Number(first.slice(5, 7)) - 1) / 3);
  const out: Quarter[] = [];
  for (let from = quarterStart(year, q); from < b; from = quarterStart(year, q)) {
    q++;
    out.push({ from, to: quarterStart(year, q) });
  }
  return out;
}
