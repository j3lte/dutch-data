/** Period keys: "2024JJ00" is a year, "2021G400" the four years 2021-2024. */
import { inputError, type ToolInputError } from "../../core/errors.ts";

const YEAR_KEY = /^(\d{4})JJ00$/;
const FOUR_KEY = /^(\d{4})G400$/;
const INPUT = /^(\d{4})(?:\s*-\s*(\d{4}))?$/;

export function periodLabel(key: string): string {
  const k = key.trim();
  const y = YEAR_KEY.exec(k)?.[1];
  if (y) return y;
  const f = FOUR_KEY.exec(k)?.[1];
  return f ? `${f}-${Number(f) + 3}` : k;
}

function startOf(key: string): number {
  return Number(key.slice(0, 4));
}

/** The year or four-year period keys of a Perioden list, oldest first. */
export function periodKeys(all: readonly { key: string }[], kind: "year" | "four"): string[] {
  const re = kind === "year" ? YEAR_KEY : FOUR_KEY;
  return all.map((c) => c.key).filter((k) => re.test(k.trim())).sort((a, b) => startOf(a) - startOf(b));
}

/**
 * The key for "2024" or "2021-2024" among `keys`; the newest without input. A single year among four-year periods is
 * the newest period that contains it (they roll: 2023 is in four of them).
 */
export function pickPeriod(keys: readonly string[], input: string | number | undefined): string | ToolInputError {
  if (input === undefined) return keys.at(-1) ?? inputError("the table has no periods", "RIVM may be renewing it; try again later.");
  const m = INPUT.exec(String(input).trim());
  const year = Number(m?.[1]);
  const span = keys.some((k) => FOUR_KEY.test(k.trim())) ? 4 : 1;
  const fits = (k: string) => (m?.[2] ? span === 4 && startOf(k) === year && Number(m[2]) === year + 3 : year >= startOf(k) && year < startOf(k) + span);
  const hit = m ? keys.findLast(fits) : undefined;
  return hit ?? inputError(`no period ${input}`, `Periods: ${keys.map(periodLabel).join(", ")}.`);
}
