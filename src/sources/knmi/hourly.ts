/**
 * knmi_hourly: hour values (`uurgegevens`), UT hour HH is the interval (HH-1, HH] UT. `tijd` is the end of the hour as
 * local Europe/Amsterdam time with offset; a row belongs to the local date of the hour's START (so the hour ending at
 * 00:00 is the last of the previous day). UT days van-1 … tot cover every local day van … tot in both summer and
 * winter time, and the day filter then cuts the edges (23-, 24- and 25-hour days come out right).
 */
import { inputError } from "../../core/errors.ts";
import { addDays, amsterdamFormatter } from "../../lib/dates.ts";
import { fetchHourly, hourlyUrl } from "./client.ts";
import { daysInclusive } from "../../lib/dates.ts";
import type { Period } from "./period.ts";
import { checkBytes, runQuery, type QueryInput, type Spec } from "./query.ts";

/** Rows an hourly call may return: stations × hours. */
const MAX_ROWS = 1_500;
const HOUR_MS = 3_600_000;

function cap(stations: number, p: Period, codes: readonly string[]): void {
  const n = stations * daysInclusive(p.van, p.tot) * 24;
  if (n > MAX_ROWS) throw inputError(`${n} rows is more than a call returns (max ${MAX_ROWS}: stations × hours)`, "Split the period or ask fewer stations; for longer spans use knmi_daily or knmi_summary.");
  checkBytes("hourly", n, codes, "Ask fewer variabelen or stations, or split the period; for longer spans use knmi_daily or knmi_summary.");
}

/** Row → local end-of-hour time, or null when the hour starts outside van … tot (local dates). */
function localTime(p: Period): (r: { datum: string; uur: number | null }) => string | null {
  const fmt = amsterdamFormatter();
  return (r) => {
    if (r.uur === null) return null;
    const end = Date.parse(`${r.datum}T00:00:00Z`) + r.uur * HOUR_MS;
    const startDay = fmt(end - HOUR_MS).slice(0, 10);
    return startDay < p.van || startDay > p.tot ? null : fmt(end);
  };
}

const SPEC: Spec = {
  kind: "hourly",
  timeKey: "tijd",
  fetcher: (codes, p) => {
    const van = addDays(p.van, -1);
    return {
      url: (s) => hourlyUrl(s, codes, van, p.tot),
      get: (s, expect) => fetchHourly(s, codes, van, p.tot, { expect }),
      days: { van, tot: p.tot },
      expected: (daysInclusive(p.van, p.tot) + 1) * 24,
    };
  },
  when: localTime,
  cap,
};

export function knmiHourly(input: QueryInput) {
  return runQuery(SPEC, input);
}
