/**
 * Trend columns for a cbs_query result: each row's previous period in the same series (same codes on every other
 * varying dimension), its value, the difference and the difference in %. Only when the answer is one numeric
 * measure over a varying time dimension; a wide (several measures), ranked or period-fixed result stays as it is.
 */
import { num, round } from "../../lib/numbers.ts";
import { isTime } from "./select.ts";
import type { Query, Result, Row } from "./types.ts";

/** Periods per year of each orderable CBS period kind; JJ00 is the year itself. */
const PER_YEAR: Readonly<Record<string, number>> = { JJ: 1, HJ: 2, KW: 4, MM: 12 };
const PERIOD_CODE = /^(\d{4})(JJ|HJ|KW|MM)(\d{2})$/;
const TREND_KEYS = ["vorige_periode", "vorige_waarde", "verschil", "verschil_pct"] as const;
/** Fraction digits of a value as JS prints it; capped so a float like 0.1 + 0.2 can't ask for 17 decimals. */
const MAX_DECIMALS = 6;

/** An orderable period: its kind (JJ, HJ, KW, MM) and a sequence number within that kind. */
export interface Period {
  kind: string;
  ordinal: number;
}

/**
 * `2023JJ00` year, `2023HJ01` half year, `2023KW01` quarter, `2023MM01` month. Other forms (`2018X000` multi-year
 * averages, week codes) and impossible sub-periods have no previous period: undefined.
 */
export function parsePeriod(code: string): Period | undefined {
  const m = PERIOD_CODE.exec(code.trim());
  if (!m) return undefined;
  const kind = m[2] as string;
  const per = PER_YEAR[kind] as number;
  const sub = Number(m[3]);
  if (kind === "JJ" ? sub !== 0 : sub < 1 || sub > per) return undefined;
  return { kind, ordinal: Number(m[1]) * per + (kind === "JJ" ? 0 : sub - 1) };
}

/** Which columns hold the period, the series and the value. */
export interface TrendSpec {
  time: string;
  /** Varying dimensions other than time: one series per combination of their codes. */
  series: readonly string[];
  value: string;
  /** Decimals of the measure (from the metadata); else taken from the two values compared. */
  decimals?: number;
}

/** The trend spec of a query result, or undefined when a trend would be ambiguous or meaningless. */
export function trendSpec(q: Query, r: Result): TrendSpec | undefined {
  const m = q.measures.length === 1 ? q.measures[0] : undefined;
  const time = q.meta.dims.find(isTime);
  if (!m || m.type === "String" || q.top || !time || time.id in r.vast || r.rijen.length < 2) return undefined;
  const series = q.meta.dims.filter((d) => d !== time && !(d.id in r.vast)).map((d) => d.id);
  const taken = new Set([m.key, time.id, ...series, ...series.map((s) => `${s}_titel`), `${time.id}_titel`]);
  if (TREND_KEYS.some((k) => taken.has(k))) return undefined;
  const spec: TrendSpec = { time: time.id, series, value: m.key };
  if (typeof m.decimals === "number") spec.decimals = m.decimals;
  return spec;
}

/** Add the trend columns to a cbs_query result (in place) and describe them in `kolommen`; inert results pass. */
export function withTrend(q: Query, r: Result): Result {
  const spec = trendSpec(q, r);
  if (!spec) return r;
  addTrend(r.rijen, spec);
  const unit = r.kolommen[spec.value]?.eenheid;
  r.kolommen.verschil = { id: "berekend", titel: `${spec.value} min vorige_waarde (vorige periode van dezelfde reeks)`, ...(unit ? { eenheid: unit } : {}) };
  r.kolommen.verschil_pct = { id: "berekend", titel: "verschil in % van |vorige_waarde|", eenheid: "%" };
  return r;
}

/**
 * Fill the four trend columns of every row (null when there is no previous period). Rows keep their order; each
 * series is sorted once by period: O(n log n). Different period kinds (years next to quarters) are separate
 * sequences, so a quarter is never compared with a year.
 */
export function addTrend(rows: Row[], spec: TrendSpec): void {
  const groups = new Map<string, { ordinal: number; row: Row }[]>();
  for (const row of rows) {
    for (const k of TREND_KEYS) row[k] = null;
    const p = parsePeriod(String(row[spec.time] ?? ""));
    if (!p) continue;
    // series are a handful of dimensions: the key is built from a small constant number of columns
    const key = `${p.kind}|${spec.series.map((s) => String(row[s])).join("|")}`;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = []));
    g.push({ ordinal: p.ordinal, row });
  }
  for (const g of groups.values()) {
    g.sort((a, b) => a.ordinal - b.ordinal);
    for (let i = 1; i < g.length; i++) {
      const prev = g[i - 1] as { ordinal: number; row: Row };
      const cur = g[i] as { ordinal: number; row: Row };
      // the same period twice in a series can't be ordered: leave both without a previous
      if (prev.ordinal !== cur.ordinal) compare(cur.row, prev.row, spec);
    }
  }
}

/** The trend columns of `row` against `prev`, its previous period in the same series. */
function compare(row: Row, prev: Row, spec: TrendSpec): void {
  const a = num(row[spec.value]);
  const b = num(prev[spec.value]);
  row.vorige_periode = prev[spec.time] ?? null;
  row.vorige_waarde = b;
  if (a === null || b === null) return;
  const d = a - b;
  row.verschil = round(d, spec.decimals ?? Math.max(decimals(a), decimals(b)));
  // relative to |previous| so a negative base (a migration balance) keeps the sign of the change
  if (b !== 0) row.verschil_pct = round((100 * d) / Math.abs(b), 1);
}

/** Fraction digits of a number as printed (2.9 → 1), at most MAX_DECIMALS. */
function decimals(x: number): number {
  const s = String(x);
  const e = s.indexOf("e-");
  if (e >= 0) return MAX_DECIMALS;
  const dot = s.indexOf(".");
  return dot < 0 ? 0 : Math.min(s.length - dot - 1, MAX_DECIMALS);
}
