/**
 * Rows and notes of a knmi daily/hourly result. Pure: CSV rows in, uniform output rows (`station`, `datum` | `tijd`,
 * one key per KNMI code, real units, null for missing) and the short remarks that are relevant to this result.
 */
import { addDays, daysInclusive } from "../../lib/dates.ts";
import type { CsvRow, KnmiCsv } from "./csv.ts";
import type { Clamped, Period } from "./period.ts";
import { convert, TRACE_NOTE, varDef, type Kind, type VarDef } from "./vars.ts";

interface Column {
  code: string;
  /** Index into `CsvRow.v`; -1 when the answer lacks the column. */
  idx: number;
  def: VarDef;
}

export interface Shaped {
  rows: Record<string, unknown>[];
  /** A -1 ("< 0.05") turned into 0 somewhere. */
  trace: boolean;
  /** Rows left out because every requested value was missing. */
  dropped: number;
}

function columnsFor(kind: Kind, csv: KnmiCsv, codes: readonly string[]): Column[] {
  const at = new Map(csv.columns.map((c, i) => [c, i]));
  const out: Column[] = [];
  for (const code of codes) {
    const def = varDef(kind, code);
    if (def) out.push({ code, idx: at.get(code) ?? -1, def });
  }
  return out;
}

/** Rows per station, in file order (KNMI sorts by station, then time). */
function groupByStation(csv: KnmiCsv): Map<number, CsvRow[]> {
  const by = new Map<number, CsvRow[]>();
  for (const r of csv.rows) {
    const list = by.get(r.stn);
    if (list) list.push(r);
    else by.set(r.stn, [r]);
  }
  return by;
}

/** One output row, or null when no requested value is present. `trace` is set when a -1 appeared. */
function outRow(cols: readonly Column[], r: CsvRow, timeKey: string, time: string): { row: Record<string, unknown>; trace: boolean } | null {
  const row: Record<string, unknown> = { station: r.stn, [timeKey]: time };
  let any = false;
  let trace = false;
  for (const c of cols) {
    const raw = c.idx < 0 ? null : (r.v[c.idx] ?? null);
    const v = convert(c.def, raw);
    row[c.code] = v.value;
    any ||= v.value !== null;
    trace ||= v.trace;
  }
  return any ? { row, trace } : null;
}

/**
 * The output rows of the stations in `order` (a station not in `order` is left out). `when` gives the time key's
 * value of a CSV row, or null to leave the row out (hourly: outside the local days asked for).
 */
export function shapeRows(kind: Kind, csv: KnmiCsv, codes: readonly string[], order: readonly number[], timeKey: "datum" | "tijd", when: (r: CsvRow) => string | null): Shaped {
  const cols = columnsFor(kind, csv, codes);
  const by = groupByStation(csv);
  const out: Shaped = { rows: [], trace: false, dropped: 0 };
  for (const stn of order) {
    for (const r of by.get(stn) ?? []) {
      const time = when(r);
      if (time === null) continue;
      const o = outRow(cols, r, timeKey, time);
      if (!o) out.dropped++;
      else {
        out.rows.push(o.row);
        out.trace ||= o.trace;
      }
    }
  }
  return out;
}

export interface NoteInput {
  kind: Kind;
  codes: readonly string[];
  /** The period as asked. */
  period: Period;
  clamp: Clamped;
  today: string;
  shaped: Shaped;
  /** Rows shown, after the byte cap. */
  shown: number;
  truncated: boolean;
  /** A station has no rows although it should, or might: its own note says so. */
  silent: boolean;
}

export const RAIN_NOTE =
  "Rain: these are the ~50 weather stations; knmi_rain has the ~300 rain gauges, often much nearer to a place.";
const HOMOGENEITY_NOTE = "Series are not homogenised (station moves, method changes): unfit for trend analysis.";
const EMPTY_NOTE = "No values: the station may not measure these variables, not exist (yet or any more) in this period, or KNMI has no data for it; knmi_stations shows meet, sinds and tot.";
const HOURLY_NOTE = "Each value covers the hour ending at tijd (local time); a local day holds 23, 24 or 25 hours.";
const LAG_NOTE = "KNMI data runs about 2 days behind; the latest days can be incomplete.";

function wantsRain(kind: Kind, codes: readonly string[]): boolean {
  return codes.some((c) => varDef(kind, c)?.groep === "neerslag");
}

function clampNote(c: Clamped): string | null {
  if (c.period === null) return `No data yet for this period: data tot ${c.latest}.`;
  return c.clamped ? `data tot ${c.latest}` : null;
}

function emptyNote(i: NoteInput): string | null {
  if (i.shown > 0 || i.clamp.period === null || i.silent) return null;
  return EMPTY_NOTE;
}

/** The remarks of a result; each only when it applies (plan: notes are for what the reader could trip over). */
export function buildNotes(i: NoteInput): string[] {
  const out: (string | null)[] = [i.kind === "hourly" ? HOURLY_NOTE : null];
  out.push(clampNote(i.clamp));
  out.push(i.period.tot >= addDays(i.today, -3) && i.clamp.period !== null ? LAG_NOTE : null);
  out.push(i.shaped.trace ? TRACE_NOTE : null);
  out.push(wantsRain(i.kind, i.codes) ? RAIN_NOTE : null);
  out.push(i.kind === "daily" && daysInclusive(i.period.van, i.period.tot) > 365 ? HOMOGENEITY_NOTE : null);
  out.push(i.shaped.dropped > 0 ? `${i.shaped.dropped} rows without any value left out.` : null);
  out.push(i.truncated ? `Output cut at ${i.shown} rows: split the period or ask fewer stations or variables.` : null);
  out.push(emptyNote(i));
  return out.filter((n): n is string => n !== null);
}
