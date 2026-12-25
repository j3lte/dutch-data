/** knmi_daily: daily values of stations over a period, one request (`daggegevens`). */
import { inputError } from "../../core/errors.ts";
import { dailyUrl, fetchDaily } from "./client.ts";
import { daysInclusive } from "../../lib/dates.ts";
import type { Period } from "./period.ts";
import { checkBytes, runQuery, type QueryInput, type Spec } from "./query.ts";

/** Rows a daily call may return: stations × days. */
const MAX_ROWS = 1_000;

function cap(stations: number, p: Period, codes: readonly string[]): void {
  const n = stations * daysInclusive(p.van, p.tot);
  if (n > MAX_ROWS) throw inputError(`${n} rows is more than a call returns (max ${MAX_ROWS}: stations × days)`, "Use knmi_summary for aggregates per month or year, or split the period or ask fewer stations.");
  checkBytes("daily", n, codes, "Ask fewer variabelen or stations, split the period, or use knmi_summary for aggregates.");
}

const SPEC: Spec = {
  kind: "daily",
  timeKey: "datum",
  fetcher: (codes, p) => ({
    url: (s) => dailyUrl(s, codes, p.van, p.tot),
    get: (s, expect) => fetchDaily(s, codes, p.van, p.tot, { expect }),
    days: p,
    expected: daysInclusive(p.van, p.tot),
  }),
  when: () => (r) => r.datum,
  cap,
};

export function knmiDaily(input: QueryInput) {
  return runQuery(SPEC, input);
}
