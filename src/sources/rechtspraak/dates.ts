/** Date syntax of the tools: 2024 | 2024-03 | 2024-03-15 | a..b | 2024.. (open end = today). */
import { ToolInputError } from "../../errors.ts";
import { isDay, today } from "../../lib/dates.ts";

const YEAR = /^\d{4}$/;
const MONTH = /^\d{4}-\d\d$/;
const DMY = /^\d\d-\d\d-\d{4}$/;
const DATE_HINT = "Use 2024, 2024-03, 2024-03-15, a range a..b (2023-06..2024) or an open range (2024-05-01..).";

/** dd-mm-yyyy (feed titles) → yyyy-mm-dd; anything else unchanged. */
export function isoDate(d: string): string {
  return DMY.test(d) ? `${d.slice(6)}-${d.slice(3, 5)}-${d.slice(0, 2)}` : d;
}

function low(p: string): string {
  if (YEAR.test(p)) return `${p}-01-01`;
  if (MONTH.test(p)) return `${p}-01`;
  return p;
}

function high(p: string): string {
  if (YEAR.test(p)) return `${p}-12-31`;
  if (MONTH.test(p)) {
    const y = Number(p.slice(0, 4));
    const m = Number(p.slice(5, 7));
    if (m < 1 || m > 12) return `${p}-99`; // fails validation below
    return `${p}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, "0")}`;
  }
  return p;
}

/**
 * Inclusive [from, to] as YYYY-MM-DD; an open end is `now` (default: today in Europe/Amsterdam, the users' "today":
 * in UTC it is still yesterday until 01:00/02:00). Throws ToolInputError on bad or reversed input.
 */
export function dateRange(s: string, now?: string): [string, string] {
  const input = s.trim();
  const sep = input.indexOf("..");
  const a = sep >= 0 ? input.slice(0, sep).trim() : input;
  const b = sep >= 0 ? input.slice(sep + 2).trim() : input;
  // today() only for an open end: callers resolve closed ranges (one per count group) in loops
  const r: [string, string] = [a ? low(a) : "1900-01-01", b ? high(b) : (now ?? today())];
  if (!isDay(r[0]) || !isDay(r[1])) throw new ToolInputError(`bad date "${s}"`, DATE_HINT);
  if (r[0] > r[1]) throw new ToolInputError(`date range "${s}" is reversed`, DATE_HINT);
  return r;
}
