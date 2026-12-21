/** RDW date fields: strings `YYYYMMDD` (parking dates sometimes `YYYYMMDDhhmmss`), `29991231` for "no end". */
import { inputError } from "../../core/errors.ts";
import { compactDay, isDay } from "../../lib/dates.ts";

/** RDW's end date for "open ended" (and anything later): not a real date. */
const OPEN_FROM = "2999";

/** `20241203` / `20180831150449` → `2024-12-03`; junk, empty, `0` and the open end `29991231` → null. */
export function rdwDate(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const d = compactDay(v);
  return d === null || d >= OPEN_FROM ? null : d;
}

const YEAR_RE = /^\d{4}$/;

/** A filter date for RDW: `2024` → `20240101`, `2024-03-01` → `20240301`. Throws ToolInputError for anything else. */
export function toRdwDate(v: string): string {
  const day = YEAR_RE.test(v) ? `${v}-01-01` : v;
  if (!isDay(day)) throw inputError(`"${v}" is not a valid date`, "Use YYYY or a real calendar date as YYYY-MM-DD.");
  return day.replaceAll("-", "");
}
