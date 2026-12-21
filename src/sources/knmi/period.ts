/**
 * Periods for the knmi tools: `YYYY | YYYY-MM | YYYY-MM-DD` as real dates, defaults, caps, clamping to the latest
 * data and the decade chunks a long summary is fetched in. Pure: "today" is passed in (the caller reads it from
 * Effect's Clock). Bad input throws ToolInputError (run through `fromPure`).
 */
import { inputError } from "../../core/errors.ts";
import { addDays, daysInclusive, daysInMonth, isDay } from "../../lib/dates.ts";

export type PeriodKind = "daily" | "hourly" | "summary";

export interface Period {
  /** First day, YYYY-MM-DD. */
  van: string;
  /** Last day, inclusive. */
  tot: string;
}

/** KNMI's daily series start here (De Bilt); earlier days answer nothing. */
export const FIRST_DAY = "1901-01-01";
/** Daily data runs about two days behind (checked 2026-12-21: latest 12-19). */
export const LAG_DAYS = 2;
const HOURLY_DEFAULT_LAG = 3;
const DAILY_DEFAULT_DAYS = 31;
const MAX_DAYS: Readonly<Record<"daily" | "hourly", number>> = { daily: 366, hourly: 31 };
const PART = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/;

/** The last day KNMI has data for, given today. */
export function latestDay(today: string): string {
  return addDays(today, -LAG_DAYS);
}

function badPeriod(field: string, s: string): Error {
  return inputError(`${field} "${s}" is not a valid date`, "Use YYYY, YYYY-MM or YYYY-MM-DD, a real calendar date, e.g. 2025, 2025-12 or 2025-12-31.");
}

/** First and last day of a `YYYY`, `YYYY-MM` or `YYYY-MM-DD`. */
export function unitBounds(s: string, field: string): Period {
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
    const mm = m[2];
    return { van: `${m[1]}-${mm}-01`, tot: `${m[1]}-${mm}-${String(daysInMonth(y, mo)).padStart(2, "0")}` };
  }
  return { van: `${m[1]}-01-01`, tot: `${m[1]}-12-31` };
}

function defaultPeriod(kind: PeriodKind, today: string): Period {
  if (kind === "hourly") {
    const d = addDays(today, -HOURLY_DEFAULT_LAG);
    return { van: d, tot: d };
  }
  const tot = latestDay(today);
  return { van: addDays(tot, 1 - DAILY_DEFAULT_DAYS), tot };
}

function capDays(kind: PeriodKind, p: Period): void {
  if (kind === "summary") return;
  const max = MAX_DAYS[kind];
  const n = daysInclusive(p.van, p.tot);
  if (n <= max) return;
  const hint = kind === "daily" ? "At most 366 days per call: use knmi_summary for longer spans (per month or year), or split the period." : "At most 31 days per call: split the period.";
  throw inputError(`period of ${n} days is too long for ${kind} data`, hint);
}

/**
 * The period of a call. `tot` is inclusive and, when absent, the end of `van`'s unit (`2025-12` → 2025-12-31).
 * Nothing given → the default of the kind (daily: the 31 days ending two days ago, hourly: three days ago).
 * `summary` needs `van`. `tot` without `van` is refused rather than guessed.
 */
export function resolvePeriod(kind: PeriodKind, van: string | undefined, tot: string | undefined, today: string): Period {
  if (van === undefined && tot === undefined) {
    if (kind === "summary") throw inputError("van is required", "Give van, e.g. 1991 or 2025-12.");
    return defaultPeriod(kind, today);
  }
  if (van === undefined) throw inputError("tot given without van", "Give van too (the first day or month or year).");
  const start = unitBounds(van, "van");
  const end = tot === undefined ? start : unitBounds(tot, "tot");
  const p = { van: start.van, tot: end.tot };
  if (p.van > p.tot) throw inputError("van is after tot", "Give van before tot (both included).");
  capDays(kind, p);
  return p;
}

export interface Clamped {
  /** null when the whole period lies after the latest data. */
  period: Period | null;
  /** The end was cut back to the latest data day. */
  clamped: boolean;
  latest: string;
}

/** Cut the period end back to the latest data day: a period reaching into the lag is not an error. */
export function clampPeriod(p: Period, latest: string): Clamped {
  if (p.van > latest) return { period: null, clamped: true, latest };
  if (p.tot <= latest) return { period: p, clamped: false, latest };
  return { period: { van: p.van, tot: latest }, clamped: true, latest };
}

/** True when the period lies inside the station profile window (today-12 … today-2): no data request needed. */
export function inProfileWindow(p: Period, today: string): boolean {
  return p.van >= addDays(today, -12) && p.tot <= latestDay(today);
}

/** YYYY-MM-DD → KNMI's YYYYMMDD. */
export function compact(d: string): string {
  return d.replaceAll("-", "");
}

/** KNMI's YYYYMMDD → YYYY-MM-DD, by slicing. */
export function expand(s: string): string {
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
}

export interface Chunk extends Period {
  /** Ends before today-30 days: its data will not change, so it is cached long. */
  closed: boolean;
}

/** Calendar decades 1901-1910, 1911-1920, … clipped to the period (and to the first KNMI day). */
export function decadeChunks(p: Period, today: string): Chunk[] {
  const from = p.van < FIRST_DAY ? FIRST_DAY : p.van;
  if (from > p.tot) return [];
  const closedBefore = addDays(today, -30);
  const out: Chunk[] = [];
  const y0 = Number(from.slice(0, 4));
  for (let y = 1901 + Math.floor((y0 - 1901) / 10) * 10; `${y}-01-01` <= p.tot; y += 10) {
    const van = `${y}-01-01` < from ? from : `${y}-01-01`;
    const end = `${y + 9}-12-31`;
    const tot = end > p.tot ? p.tot : end;
    out.push({ van, tot, closed: tot < closedBefore });
  }
  return out;
}
