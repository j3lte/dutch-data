/**
 * Which stations should have rows, and what to say when they have none. During a fault KNMI answers a valid CSV header
 * without rows (#183), which looks like a real absence of data. Measured at KNMI on 2026-12-25: `daggegevens` has a row
 * for every station open on a day, also for a variable it does not measure; `uurgegevens` lacks nearly all of them
 * before 1951 and `monv/reeksen` now and then lacks an open gauge, so the claim is "probably", never certain. Pure.
 */
import { UpstreamError } from "../../core/errors.ts";
import { addDays } from "../../lib/dates.ts";
import { RAIN_LAG_DAYS, SOURCE } from "./client.ts";
import type { Period } from "./period.ts";
import { SEED_CHECKED, type RainStation } from "./rain-stations.ts";
import type { Station } from "./stations.ts";
import type { Kind, ProfileGroup } from "./vars.ts";

/** yes: there should be rows; unsure: cannot tell; no: none expected. */
export type Due = "yes" | "unsure" | "no";

/** Daily data runs about two days behind: days up to today minus this should be there. */
export const SETTLED_DAYS = 4;
export const FIRST_HOURLY_DAY = "1951-01-01";

function overlaps(p: Period, van: string, tot: string): boolean {
  return (p.van > van ? p.van : van) <= (p.tot < tot ? p.tot : tot);
}

/**
 * The days a station surely had data. The history table was probed on 15 January and 15 July of each year, so only
 * from the July probe of its first year to the January probe of its last is certain.
 */
function hadData(s: Station, sinds: number, kind: Kind, p: Period, today: string): boolean {
  const first = `${sinds}-07-15`;
  const van = kind === "hourly" && first < FIRST_HOURLY_DAY ? FIRST_HOURLY_DAY : first;
  const settled = addDays(today, -SETTLED_DAYS);
  const last = s.tot === null ? settled : `${s.tot}-01-15`;
  return overlaps(p, van, last < settled ? last : settled);
}

/** Should a weather station have rows for the days requested? `groups` = the profile groups of the variables. */
export function dueOf(s: Station, kind: Kind, groups: readonly ProfileGroup[], p: Period, today: string): Due {
  // not in the history table: nothing is known
  if (s.sinds === null || !hadData(s, s.sinds, kind, p, today)) return "no";
  if (!groups.length || s.profiel !== "actueel") return "unsure";
  if (s.actief) return groups.some((g) => s.meet.includes(g)) ? "yes" : "no";
  // closed but open in this period; without a closing year, "no recent data" says nothing about the past
  return s.tot !== null ? "yes" : "unsure";
}

/** Should a rain gauge have rows for the days requested? The seed knows its first and last day. */
export function gaugeDue(s: RainStation, p: Period, today: string): Due {
  const van = p.van > s.first ? p.van : s.first;
  const known = s.last ?? SEED_CHECKED;
  if (van <= (p.tot < known ? p.tot : known)) return van <= addDays(today, -RAIN_LAG_DAYS) ? "yes" : "unsure";
  // an open gauge after the seed date: it may have closed since
  return s.last === null && p.tot > SEED_CHECKED && van <= p.tot ? "unsure" : "no";
}

/** A station or gauge without rows that should, or might, have them. */
export interface Silent {
  station: { code: number; naam: string };
  due: Exclude<Due, "no">;
}

/** One message for all stations of the same kind of doubt; `gauges` have no station list to quote. */
function message(due: Silent["due"], silent: readonly Silent[], span: string, gauges: boolean): string {
  const names = silent.map((s) => `${s.station.code} ${s.station.naam}`).join(", ");
  const start = `KNMI returned no rows for ${names} (${span})`;
  if (due === "unsure") return `${start}: this can be a temporary fault at KNMI. Try again in a few minutes.`;
  const one = silent.length === 1;
  const open = one ? "it was open then" : "they were open then";
  const claim = gauges ? open : `the station list says ${open} and ${one ? "measures" : "measure"} this`;
  return `${start}, although ${claim}: probably a temporary fault at KNMI, not an absence of data. Try again in a few minutes; if it stays empty, KNMI has a gap here.`;
}

/** The notes of a result that has rows from others, or of one where nothing is sure. */
export function silentNotes(silent: readonly Silent[], span: string, gauges = false): string[] {
  return (["yes", "unsure"] as const).flatMap((due) => {
    const these = silent.filter((s) => s.due === due);
    return these.length ? [message(due, these, span, gauges)] : [];
  });
}

export function hasCertain(silent: readonly { due: Due }[]): boolean {
  return silent.some((s) => s.due === "yes");
}

/**
 * The failure of a call without any row while some should be there: zero rows without an error would read as a real
 * absence of data. Raised outside `Upstream`, so the breaker does not count it.
 */
export function silentError(silent: readonly Silent[], span: string, url: string, gauges = false): UpstreamError {
  const certain = silent.filter((s) => s.due === "yes");
  return new UpstreamError({ source: SOURCE, status: 0, reason: "network", url, message: message("yes", certain, span, gauges) });
}

export function spanOf(p: Period): string {
  return `${p.van}/${p.tot}`;
}

/** A part of the period without rows of one station or gauge (summary and rain are fetched in parts). */
export interface Missing {
  span: Period;
  due: Silent["due"];
}

/** Spans in order, adjacent or overlapping ones joined: "1991-01-01/2010-12-31, 2021-01-01/2026-12-19". */
function spansOf(missing: readonly Missing[]): string {
  const out: Period[] = [];
  for (const { span } of [...missing].sort((a, b) => (a.span.van < b.span.van ? -1 : 1))) {
    const last = out.at(-1);
    if (!last || span.van > addDays(last.tot, 1)) out.push({ van: span.van, tot: span.tot });
    else if (span.tot > last.tot) last.tot = span.tot;
  }
  return out.map(spanOf).join(", ");
}

/** The notes of one station's missing parts. */
export function missingNotes(station: Silent["station"], missing: readonly Missing[], gauges = false): string[] {
  return (["yes", "unsure"] as const).flatMap((due) => {
    const these = missing.filter((m) => m.due === due);
    return these.length ? silentNotes([{ station, due }], spansOf(these), gauges).map((n) => `${n} Rows that touch these dates are left out.`) : [];
  });
}

/** `silentError` for parts: the stations and spans that certainly should have had rows. */
export function missingError(entries: readonly { station: Silent["station"]; missing: readonly Missing[] }[], url: string, gauges = false): UpstreamError {
  const certain = entries.filter((e) => hasCertain(e.missing));
  const spans = certain.flatMap((e) => e.missing.filter((m) => m.due === "yes"));
  return silentError(certain.map((e) => ({ station: e.station, due: "yes" })), spansOf(spans), url, gauges);
}

const NO_GAUGE_DATA = `KNMI returned no gauge data for the last ${RAIN_LAG_DAYS} days`;
/** The note when earlier days still answer: the whole network without a value for that long is always a fault. */
export const NETWORK_NOTE = `${NO_GAUGE_DATA}, probably a temporary fault at KNMI`;

export function networkError(url: string): UpstreamError {
  return new UpstreamError({ source: SOURCE, status: 0, reason: "network", url, message: `${NO_GAUGE_DATA}: probably a temporary fault at KNMI, not an absence of data. Try again in a few minutes.` });
}
