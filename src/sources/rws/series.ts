/**
 * rws_water_series: a period (local dates, default span per kind), the DD-API series, and downsampling so a long
 * period stays readable: raw up to 300 points, else hourly buckets while there are at most 300 of them, else daily.
 * Buckets are local (Europe/Amsterdam) hours and days.
 */
import { inputError } from "../../core/errors.ts";
import { addDays, amsterdamIso, amsterdamStamp, isDay, nlDate } from "../../lib/dates.ts";

export type Soort = "meting" | "verwachting" | "astronomisch";

export interface Point {
  tijd: string;
  waarde: number | null;
}
export interface Bucket {
  tijd: string;
  min: number;
  gem: number;
  max: number;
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
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
/** "+0200" → "+02:00" (amsterdamStamp's compact offset, which Date.parse does not read everywhere). */
const COMPACT_OFFSET = /([+-]\d{2})(\d{2})$/;

/** A DD-API time: local, milliseconds, offset with a colon. */
export function ddapiTime(ms: number): string {
  const iso = amsterdamIso(ms);
  return `${iso.slice(0, 19)}.000${iso.slice(19)}`;
}

/** A calendar day and a clock time that exist (Date.parse would roll 02-30 over to 03-02, and 25:00 is NaN). */
function realDateTime(s: string): boolean {
  return isDay(s.slice(0, 10)) && Number(s.slice(11, 13)) <= 23 && Number(s.slice(14, 16)) <= 59;
}

/** YYYY-MM-DD (local midnight) or YYYY-MM-DDTHH:MM (local time) → epoch ms. */
export function localMs(s: string, field: string): number {
  if (DATE.test(s)) return Date.parse(nlDate(s));
  if (DATE_TIME.test(s) && realDateTime(s)) return Date.parse(amsterdamStamp(`${s}:00`).replace(COMPACT_OFFSET, "$1:$2"));
  throw inputError(`${field} '${s}' is not a real date or time`, "Use YYYY-MM-DD or YYYY-MM-DDTHH:MM (local time), e.g. 2026-02-28T14:30.");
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
  if (b - a > maxDays * 24 * HOUR_MS) {
    const hint = maxDays === MAX_SPAN_DAYS ? `At most ${MAX_SPAN_DAYS} days per call: split it, or use samenvatting (up to 366 days).` : `At most ${maxDays} days per call: split it.`;
    throw inputError("period too long", hint);
  }
  return [a, b];
}

export function seriesPeriod(soort: Soort, van: string | undefined, tot: string | undefined, now: Date): { van: string; tot: string } {
  const [a, b] = seriesBounds(soort, van, tot, now);
  return { van: ddapiTime(a), tot: ddapiTime(b) };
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

export function shapeSeries(points: readonly Point[]): Shaped {
  const valid = points.filter((p): p is { tijd: string; waarde: number } => p.waarde !== null);
  if (valid.length <= MAX_POINTS) return { resolutie: "raw", punten: valid };
  const timed = valid.map((p) => ({ ms: Date.parse(p.tijd), v: p.waarde }));
  const hours = bucket(timed, perHour(hourKey));
  return hours.length <= MAX_POINTS ? { resolutie: "uur", punten: hours } : { resolutie: "dag", punten: bucket(timed, perHour(dayKey)) };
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
