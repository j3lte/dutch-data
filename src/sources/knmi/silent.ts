/**
 * Which stations should have rows, and what to say when they have none. During a fault KNMI answers a valid CSV header
 * without rows (#183), which looks like a real absence of data. Measured at KNMI on 2026-12-25: `daggegevens` has a row
 * for every station open on a day, also for a variable it does not measure; `uurgegevens` lacks nearly all of them
 * before 1951 and `monv/reeksen` now and then lacks an open gauge, so the claim is "probably", never certain. Pure.
 */
import { addDays } from "../../lib/dates.ts";
import { RAIN_LAG_DAYS } from "./client.ts";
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
