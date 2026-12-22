/**
 * Local (Europe/Amsterdam) wall-clock time as if it were UTC, for period limits: differences count calendar days, so
 * the 25-hour day of a clock change does not push a full month over its limit.
 */
import { amsterdamIso } from "../../lib/dates.ts";

export function wallMs(ms: number): number {
  return Date.parse(`${amsterdamIso(ms).slice(0, 19)}Z`);
}
