/**
 * KNMI klimatologie CSV (`daggegevens`, `uurgegevens`): `#` header lines (station table, legend), one column line
 * `# STN,YYYYMMDD,[HH,]   TG,   RH,…` and data lines `  260,20251201,   56,…`. Empty value = null. The header is
 * the only station metadata KNMI offers. Dates are sliced, never parsed.
 */
import { expand } from "./period.ts";

export interface CsvStation {
  code: number;
  lon: number;
  lat: number;
  hoogteM: number;
  naam: string;
}

export interface CsvRow {
  stn: number;
  /** YYYY-MM-DD (the UT day). */
  datum: string;
  /** Hourly: the hour 1-24 (UT, the hour ending); daily: null. */
  uur: number | null;
  /** One value per column, null when empty. */
  v: (number | null)[];
}

export interface KnmiCsv {
  stations: CsvStation[];
  /** Variable codes in column order (STN, date and hour left out). */
  columns: string[];
  hourly: boolean;
  rows: CsvRow[];
}

const COLUMN_LINE = /^#\s*STN,YYYYMMDD,/;
const COLUMN_ANYWHERE = /^#\s*STN,YYYYMMDD,/m;
const STATION_LINE = /^#\s+(\d+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(.*)$/;

/** A real KNMI answer has the column line, even with zero rows; an HTML error page or a redirect target has not. */
export function looksLikeKnmiCsv(text: string): boolean {
  return COLUMN_ANYWHERE.test(text);
}

function stationOf(line: string): CsvStation | undefined {
  const m = STATION_LINE.exec(line);
  if (!m) return undefined;
  // names have spaces and padding ("De Kooy Airport"), coordinates sometimes 6 decimals (392)
  return { code: Number(m[1]), lon: Number(m[2]), lat: Number(m[3]), hoogteM: Number(m[4]), naam: (m[5] ?? "").trim() };
}

function cell(s: string | undefined): number | null {
  const t = (s ?? "").trim();
  if (t === "") return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

function rowOf(line: string, hourly: boolean, width: number): CsvRow | undefined {
  const parts = line.split(",");
  const stn = cell(parts[0]);
  const date = (parts[1] ?? "").trim();
  if (stn === null || date.length !== 8) return undefined;
  const skip = hourly ? 3 : 2;
  const v: (number | null)[] = [];
  for (let i = 0; i < width; i++) v.push(cell(parts[skip + i]));
  return { stn, datum: expand(date), uur: hourly ? cell(parts[2]) : null, v };
}

/** Parse a whole answer. Lines that fit no shape are skipped. */
export function parseKnmiCsv(text: string): KnmiCsv {
  const out: KnmiCsv = { stations: [], columns: [], hourly: false, rows: [] };
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (line.startsWith("#")) {
      if (COLUMN_LINE.test(line)) {
        const names = line.slice(1).split(",").map((s) => s.trim());
        out.hourly = names[2] === "HH";
        out.columns = names.slice(out.hourly ? 3 : 2);
        continue;
      }
      const s = stationOf(line);
      if (s) out.stations.push(s);
    } else if (line.trim() !== "") {
      const r = rowOf(line, out.hourly, out.columns.length);
      if (r) out.rows.push(r);
    }
  }
  return out;
}

/**
 * A joint answer as one CSV text per station, each what a request for that station alone answers: the header with only
 * its own station line, then its rows. A station without rows gets the header alone.
 */
export function splitKnmiCsv(text: string, codes: readonly number[]): Map<number, string> {
  const parts = new Map(codes.map((c) => [c, [] as string[]]));
  for (const line of text.split("\n")) {
    if (line.startsWith("#")) {
      const own = stationOf(line.replace(/\r$/, ""))?.code;
      for (const [code, lines] of parts) if (own === undefined || own === code) lines.push(line);
    } else parts.get(Number(line.split(",", 1)[0]))?.push(line);
  }
  return new Map([...parts].map(([code, lines]) => [code, lines.join("\n")]));
}

/** The stations an answer should have rows for; "any": some value, whoever's. */
export type Expect = readonly number[] | "any";

/** A daily data line with at least one value after station and date. */
const VALUE_LINE = /^ *\d+,\d{8},.*[^\s,]/m;

/**
 * The expected stations without one data line, and whether there is no value at all (daily answers only: "any"). KNMI answers a valid header
 * without rows during a fault (#183): a station open on a day has a row, with empty cells when it does not measure.
 */
export function silentIn(text: string, expect: Expect): { any: boolean; stations: number[] } {
  const seen = new Set<number>();
  for (const line of text.split("\n")) {
    if (!line.startsWith("#") && line.trim() !== "") seen.add(Number(line.split(",", 1)[0]));
  }
  return { any: !VALUE_LINE.test(text), stations: expect === "any" ? [] : expect.filter((s) => !seen.has(s)) };
}

/** column code → index into `CsvRow.v`. */
export function columnIndex(csv: KnmiCsv): Map<string, number> {
  return new Map(csv.columns.map((c, i) => [c, i]));
}
