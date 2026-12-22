/** Calendar-day helpers (YYYY-MM-DD strings), Europe/Amsterdam-aware where "today" or midnight matters. */
import { inputError, type ToolInputError } from "../core/errors.ts";

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
// Built on first use, not at module load: a time-zone formatter loads ICU zone data (~4 ms on Bun, ~11 ms on Node),
// which every process paid at startup although only a few tools format dates.
let offsetFmt: Intl.DateTimeFormat | undefined;
let dayFmt: Intl.DateTimeFormat | undefined;

function offsetFormat(): Intl.DateTimeFormat {
  offsetFmt ??= new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Amsterdam", timeZoneName: "shortOffset" });
  return offsetFmt;
}

function dayFormat(): Intl.DateTimeFormat {
  dayFmt ??= new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Amsterdam" });
  return dayFmt;
}

/** YYYY-MM-DD that is a real calendar date (2026-02-30 is not: Date would roll it over or fail). */
export function isDay(d: string): boolean {
  if (!DAY_RE.test(d)) return false;
  const t = new Date(`${d}T12:00:00Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d;
}

function badDay(d: string): ToolInputError {
  return inputError(`"${d}" is not a valid date`, "Use a real calendar date as YYYY-MM-DD, e.g. 2026-02-28.");
}

/** Today in Europe/Amsterdam, YYYY-MM-DD. */
export function today(): string {
  return dayAt(Date.now());
}

/** The Europe/Amsterdam calendar day (YYYY-MM-DD) of epoch-ms `ms`: for code that reads time from Effect's `Clock`. */
export function dayAt(ms: number): string {
  return dayFormat().format(new Date(ms));
}

/** Today in UTC, YYYY-MM-DD (one day behind Amsterdam between midnight and 01:00/02:00 local time). */
export function utcToday(): string {
  return new Date().toISOString().slice(0, 10);
}

/** `d` plus `n` days (negative goes back). Throws ToolInputError when `d` is not a real calendar day. */
export function addDays(d: string, n: number): string {
  if (!isDay(d)) throw badDay(d);
  const t = new Date(`${d}T12:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

/** YYYY-MM-DD → DateTimeOffset literal at Europe/Amsterdam midnight (+01:00 or +02:00); anything else passes through. */
export function nlDate(d: string): string {
  if (!DAY_RE.test(d)) return d;
  if (!isDay(d)) throw badDay(d);
  // Sample the offset at 00:00 UTC, 1–2 hours after local midnight: EU clocks change at 01:00 UTC, so no change
  // falls in between. Noon would give the wrong offset on the two change days (2026-03-29 midnight is +01:00).
  const off = offsetAt(new Date(`${d}T00:00:00Z`));
  const [h = "0", m = "00"] = off.slice(1).split(":");
  return `${d}T00:00:00${off[0]}${h.padStart(2, "0")}:${m}`;
}

/** Europe/Amsterdam's UTC offset at an instant, as Intl spells it without "GMT": "+1", "+2". */
function offsetAt(at: Date): string {
  for (const p of offsetFormat().formatToParts(at)) if (p.type === "timeZoneName") return p.value.replace("GMT", "") || "+0";
  return "+0";
}

const HOUR_MS = 3_600_000;
/** Before this Europe/Amsterdam had odd local mean time offsets (+00:17 until 1892); those instants take the plain path. */
const ARITHMETIC_FROM = Date.UTC(1900, 0, 1);

/** Intl's "+1", "-3:30" → minutes. */
function parseOffset(off: string): number {
  const [h = "0", m = "0"] = off.slice(1).split(":");
  return (off.startsWith("-") ? -1 : 1) * (Number(h) * 60 + Number(m));
}

/** Europe/Amsterdam's UTC offset at epoch-ms `ms`, in minutes (60 winter, 120 summer). */
export function amsterdamOffsetMinutes(ms: number): number {
  return parseOffset(offsetAt(new Date(ms)));
}

function isoAt(ms: number, minutes: number): string {
  const local = new Date(ms + minutes * 60_000).toISOString().slice(0, 19);
  const abs = Math.abs(minutes);
  return `${local}${minutes < 0 ? "-" : "+"}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

/** Epoch ms → Europe/Amsterdam ISO with its offset, whole seconds: "2026-12-18T13:30:00+01:00". */
export function amsterdamIso(ms: number): string {
  const off = offsetAt(new Date(ms));
  const h = Number(off.slice(1).split(":")[0] ?? "0");
  const local = new Date(ms + (off[0] === "-" ? -h : h) * 3_600_000).toISOString().slice(0, 19);
  return `${local}${off[0] ?? "+"}${String(h).padStart(2, "0")}:00`;
}

/**
 * Europe/Amsterdam wall-clock time as if it were UTC, for period limits: differences count calendar days, so the
 * 25-hour day of a clock change does not push a full month over its limit.
 */
export function wallMs(ms: number): number {
  return Date.parse(`${amsterdamIso(ms).slice(0, 19)}Z`);
}

/**
 * `amsterdamIso` for a loop over many points: the offset is read once per UTC hour (EU clocks change on the hour,
 * so it is constant within one) into a memo owned by this formatter. Same output as `amsterdamIso`.
 */
export function amsterdamFormatter(): (ms: number) => string {
  const offsets = new Map<number, number>();
  return (ms) => {
    if (ms < ARITHMETIC_FROM) return amsterdamIso(ms);
    const hour = Math.floor(ms / HOUR_MS);
    let minutes = offsets.get(hour);
    if (minutes === undefined) {
      minutes = amsterdamOffsetMinutes(hour * HOUR_MS);
      offsets.set(hour, minutes);
    }
    return isoAt(ms, minutes);
  };
}

const LOCAL_STAMP = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?$/;

/**
 * A Europe/Amsterdam wall-clock time without offset ("2026-12-09T14:02:55", as stenograms write it) with its offset
 * in the compact form Debat Direct uses: "2026-12-09T14:02:55+0100". In the repeated autumn hour the first (summer)
 * occurrence wins; a time in the skipped spring hour gets +0100. Fractional seconds are dropped (Debat Direct works in
 * whole seconds). Anything else, an impossible time like 25:00:00 included, is returned unchanged.
 */
export function amsterdamStamp(local: string): string {
  const base = LOCAL_STAMP.exec(local)?.[1];
  if (!base) return local;
  const wall = Date.parse(`${base}Z`);
  if (Number.isNaN(wall)) return local;
  // the right offset is the one in force at the instant it implies
  for (const h of [2, 1]) if (offsetAt(new Date(wall - h * 3_600_000)) === `+${h}`) return `${base}+0${h}00`;
  return `${base}+0100`;
}

const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
/** "+0200" → "+02:00" (amsterdamStamp's compact offset, which Date.parse does not read everywhere). */
const COMPACT_OFFSET = /([+-]\d{2})(\d{2})$/;

/** A calendar day and a clock time that exist (Date.parse would roll 02-30 over to 03-02, and 25:00 is NaN). */
function realDateTime(s: string): boolean {
  return isDay(s.slice(0, 10)) && Number(s.slice(11, 13)) <= 23 && Number(s.slice(14, 16)) <= 59;
}

/** YYYY-MM-DD (local midnight) or YYYY-MM-DDTHH:MM (local time) → epoch ms; ToolInputError for anything else. */
export function localMs(s: string, field: string): number {
  if (DAY_RE.test(s)) return Date.parse(nlDate(s));
  if (DATE_TIME.test(s) && realDateTime(s)) return Date.parse(amsterdamStamp(`${s}:00`).replace(COMPACT_OFFSET, "$1:$2"));
  throw inputError(`${field} '${s}' is not a real date or time`, "Use YYYY-MM-DD or YYYY-MM-DDTHH:MM (local time), e.g. 2026-02-28T14:30.");
}

const COMPACT_RE = /^(\d{4})(\d{2})(\d{2})(?:\d{6})?$/;

/**
 * A compact calendar day, `YYYYMMDD` or `YYYYMMDDhhmmss` (the time is dropped), as YYYY-MM-DD; null when it is not
 * that shape or not a real calendar date (the empty string, `0`, 20261340).
 */
export function compactDay(s: string): string | null {
  const m = COMPACT_RE.exec(s);
  if (!m) return null;
  const d = `${m[1]}-${m[2]}-${m[3]}`;
  return isDay(d) ? d : null;
}

/** Date part (YYYY-MM-DD) of an ISO timestamp or DateTimeOffset, as written (no time-zone shift); null for null. */
export function day(s?: string | null): string | null {
  return s ? s.slice(0, 10) : null;
}

const DAY_MS = 86_400_000;

export function isLeap(y: number): boolean {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

/** Days in month `m` (1-12) of year `y`. */
export function daysInMonth(y: number, m: number): number {
  if (m === 2) return isLeap(y) ? 29 : 28;
  return [4, 6, 9, 11].includes(m) ? 30 : 31;
}

/** Days from `a` to `b` (both YYYY-MM-DD): `b` − `a`, so 0 for the same day, negative when `b` is earlier. */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / DAY_MS);
}

/** Days from `a` to `b` with both included (`daysBetween` + 1). */
export function daysInclusive(a: string, b: string): number {
  return daysBetween(a, b) + 1;
}

const PART = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/;

/** First and last day of a period. */
export interface DayRange {
  van: string;
  tot: string;
}

function badPeriod(field: string, s: string): ToolInputError {
  return inputError(`${field} "${s}" is not a valid date`, "Use YYYY, YYYY-MM or YYYY-MM-DD, a real calendar date, e.g. 2025, 2025-12 or 2025-12-31.");
}

/** First and last day of a `YYYY`, `YYYY-MM` or `YYYY-MM-DD`; ToolInputError (naming `field`) for anything else. */
export function unitBounds(s: string, field: string): DayRange {
  const m = PART.exec(s.trim());
  if (!m) throw badPeriod(field, s);
  const y = Number(m[1]);
  if (m[3]) {
    const d = s.trim();
    if (!isDay(d)) throw badPeriod(field, s);
    return { van: d, tot: d };
  }
  if (m[2]) {
    const mo = Number(m[2]);
    if (mo < 1 || mo > 12) throw badPeriod(field, s);
    return { van: `${m[1]}-${m[2]}-01`, tot: `${m[1]}-${m[2]}-${String(daysInMonth(y, mo)).padStart(2, "0")}` };
  }
  return { van: `${m[1]}-01-01`, tot: `${m[1]}-12-31` };
}
