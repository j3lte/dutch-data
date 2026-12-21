/**
 * Time for the lucht tools. Luchtmeetnet stamps an hourly mean with the END of its hour (UTC); a period (a, b] of
 * stamps equals the hours that START in [a, b). Inputs are local (Europe/Amsterdam) dates or date-times.
 */
import { inputError, type ToolInputError } from "../../core/errors.ts";
import { addDays, dayAt, isDay, localMs } from "../../lib/dates.ts";

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;
export const WEEK_MS = 7 * DAY_MS;
/** 1970-01-05T00:00Z, the first Monday after the epoch: blocks of 7 days count from here. */
const MONDAY_EPOCH = 4 * DAY_MS;
const BARE_DAY = /^\d{4}-\d{2}-\d{2}$/;

export const DEFAULT_SPAN_MS = DAY_MS;
export const MAX_DAYS = 31;

function toMs(tot: string): number {
  return BARE_DAY.test(tot) && isDay(tot) ? localMs(addDays(tot, 1), "tot") : localMs(tot, "tot");
}

function resolveBounds(van: string | undefined, tot: string | undefined, now: number): [number, number] {
  const b = tot === undefined ? now : toMs(tot);
  const a = van === undefined ? b - DEFAULT_SPAN_MS : localMs(van, "van");
  return [a, b];
}

/**
 * The period [a, b) in epoch ms. Default: the 24 hours up to `now`; `van` alone runs to now, `tot` alone starts 24 h
 * before it. A bare-date `tot` includes that day (the next local midnight). Fails for `tot` not after `van`, `van`
 * in the future and a span over `maxDays`.
 */
export function periodMs(van: string | undefined, tot: string | undefined, now: number, maxDays = MAX_DAYS): [number, number] {
  const [a, b] = resolveBounds(van, tot, now);
  if (a > now) throw future(van);
  if (a >= b) throw inputError("tot is not after van", "Give van earlier than tot.");
  if (b - a > maxDays * DAY_MS) throw inputError(`period too long: at most ${maxDays} days per call`, `Split it, or use samenvatting. Validated history: https://data.rivm.nl/data/luchtmeetnet/`);
  return [a, b];
}

function future(van: string | undefined): ToolInputError {
  return inputError(`van ${van ?? ""} is in the future`, "Luchtmeetnet has measurements up to about an hour ago; use lucht_forecast for the coming hours.");
}

/** A stamp is the end of its hour: it belongs to (a, b]. */
export function inPeriod(endMs: number, a: number, b: number): boolean {
  return a < endMs && endMs <= b;
}

export interface Block {
  start: number;
  end: number;
}

/**
 * Fixed 7-day blocks (UTC Monday 00:00 to the next) that hold every stamp of (a, b]. Fixed blocks give the same cache
 * key for every caller; stamps outside the period are trimmed locally with `inPeriod`.
 */
export function weekBlocks(a: number, b: number): Block[] {
  const first = MONDAY_EPOCH + Math.floor((a - MONDAY_EPOCH) / WEEK_MS) * WEEK_MS;
  const last = MONDAY_EPOCH + Math.floor((b - 1 - MONDAY_EPOCH) / WEEK_MS) * WEEK_MS;
  const out: Block[] = [];
  for (let start = first; start <= last; start += WEEK_MS) out.push({ start, end: start + WEEK_MS });
  return out;
}

/** The Amsterdam calendar day (YYYY-MM-DD) an hour belongs to, from the epoch ms of its START. */
export function localDay(startMs: number): string {
  return dayAt(startMs);
}

/** 23, 24 or 25: the hours in a local day (the clocks change on the last Sunday of March and October). */
export function hoursInLocalDay(day: string): number {
  return (localMs(addDays(day, 1), "dag") - localMs(day, "dag")) / HOUR_MS;
}
