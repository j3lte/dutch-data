/**
 * Seasonality (politie_trend perMaand): the mean per calendar month over whole years, and an index against the mean
 * month (the mean of the month means = 100), from the monthly cells of one query. Also per day, so February's
 * 28/29 days don't read as a quiet month.
 */
import { Effect } from "effect";
import { fromPure, inputError } from "../../core/errors.ts";
import { portal, type PolFn } from "./client.ts";
import { topics } from "./meta.ts";
import { pickTopic, query, type Cell } from "./query.ts";
import { resolveGeos, tableFor, type Geo } from "./regions.ts";
import { MONTHS, periods } from "./selection.ts";
import type { SeriesInput } from "./analyses.ts";
import { num, round } from "../../lib/numbers.ts";
import { slug } from "../../lib/text.ts";

/** Default number of whole years. */
export const SEASON_YEARS = 5;

/**
 * A month mean built on fewer than this many cases (mean month × years) moves more than ±10 index points on chance
 * alone (Poisson: 1/√100), so small wijken and gemeenten get flagged, not refused.
 */
const SMALL_COUNT = 100;

export interface SeasonInput extends SeriesInput {
  from?: string | undefined;
  to?: string | undefined;
  years?: number | undefined;
}

interface YearPick {
  van: number;
  tot: number;
  /** The latest year of the table when it has fewer than 12 months: left out. */
  lopend?: string;
  /** Fewer whole years exist than asked. */
  kort?: string;
}

/** Years with all 12 months in a table's period keys, and the latest year's month count. */
function wholeYears(keys: readonly string[]): { whole: Set<number>; latest: number; latestMonths: number } {
  const count = new Map<number, number>();
  for (const k of keys) {
    if (!k.includes("MM")) continue;
    const y = Number(k.slice(0, 4));
    count.set(y, (count.get(y) ?? 0) + 1);
  }
  const whole = new Set<number>();
  let latest = 0;
  for (const [y, n] of count) {
    if (n === 12) whole.add(y);
    latest = Math.max(latest, y);
  }
  return { whole, latest, latestMonths: count.get(latest) ?? 0 };
}

/** The last year: `to`, else the latest whole year; never before the first whole year. */
function lastYear(o: Pick<SeasonInput, "from" | "years" | "to">, first: number, latestWhole: number, t: string): number {
  if (o.from && o.years !== undefined) throw inputError("from and years both set", "Give from (with to), or years back from to: not both.");
  const tot = o.to ? Number(o.to) : latestWhole;
  if (tot < first) throw inputError(`to ${tot} is before the first whole year ${first} in ${t}`, `Whole years in ${t}: ${first}..${latestWhole}.`);
  return tot;
}

/** The whole years to average: `to` (default the latest whole year) back `years` years, or from `from`. */
export function pickYears(keys: readonly string[], t: string, o: Pick<SeasonInput, "from" | "to" | "years">): YearPick {
  const { whole, latest, latestMonths } = wholeYears(keys);
  if (!whole.size) throw inputError(`${t} has no whole calendar year of months`);
  const sorted = [...whole].sort((a, b) => a - b);
  const first = sorted[0] as number;
  const latestWhole = sorted[sorted.length - 1] as number;
  const hint = `Whole years in ${t}: ${first}..${latestWhole}.`;
  const tot = lastYear(o, first, latestWhole, t);
  const asked = o.years ?? SEASON_YEARS;
  const van = o.from ? Number(o.from) : Math.max(tot - asked + 1, first);
  if (van > tot) throw inputError(`from ${van} is after to ${tot}`, hint);
  for (let y = van; y <= tot; y++) if (!whole.has(y)) throw inputError(`${y} is not a whole calendar year in ${t}`, hint);
  const out: YearPick = { van, tot };
  if (latestMonths < 12) out.lopend = `${latest} (t/m ${MONTHS[latestMonths - 1]})`;
  if (!o.from && tot - asked + 1 < first) out.kort = `Only ${tot - van + 1} whole years (${van}..${tot}) in ${t}, ${asked} asked.`;
  return out;
}

/** One series (region × category): its months per year (null = no value), then the sums over the years used. */
interface MonthAgg {
  regio: string;
  code: string;
  soort?: string | undefined;
  soortCode?: string | undefined;
  byYear: Map<number, (number | null)[]>;
  sum: number[];
  n: number[];
  days: number[];
}

function daysIn(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function newAgg(c: Cell): MonthAgg {
  return { regio: c.regio, code: c.code, soort: c.soort, soortCode: c.soortCode, byYear: new Map(), sum: new Array<number>(12).fill(0), n: new Array<number>(12).fill(0), days: new Array<number>(12).fill(0) };
}

/** Monthly cells ("2024-01") → per region × category its months by year (one pass); a null month is unknown, not 0. */
export function monthAggregate(cells: readonly Cell[], k: string): Map<string, MonthAgg> {
  const agg = new Map<string, MonthAgg>();
  for (const c of cells) {
    const id = `${c.code}|${c.soortCode ?? ""}`;
    let a = agg.get(id);
    if (!a) {
      a = newAgg(c);
      agg.set(id, a);
    }
    const y = Number(c.periode.slice(0, 4));
    let row = a.byYear.get(y);
    if (!row) {
      row = new Array<number | null>(12).fill(null);
      a.byYear.set(y, row);
    }
    row[Number(c.periode.slice(5, 7)) - 1] = num(c[k]);
  }
  return agg;
}

function missingMonths(row: readonly (number | null)[] | undefined): string {
  if (!row) return "no data";
  const miss: string[] = [];
  for (let m = 0; m < 12; m++) if (row[m] == null) miss.push(MONTHS[m] as string);
  return miss.length > 3 ? `${miss.length} months missing` : `${miss.join(", ")} missing`;
}

/**
 * The years to average for one series: those with all 12 months, so a month missing in some years can't tilt the
 * mean towards other years (a falling trend would make that month look busy). With no such year, every year, each
 * month over the years it has. Returns the note for onvolledig, if any.
 */
function useYears(a: MonthAgg, van: number, tot: number): { years: number[]; note?: string } {
  const whole: number[] = [];
  const left: string[] = [];
  for (let y = van; y <= tot; y++) {
    const row = a.byYear.get(y);
    if (row?.every((v) => v != null)) whole.push(y);
    else left.push(`${y} left out (${missingMonths(row)})`);
  }
  if (whole.length) return left.length ? { years: whole, note: left.join(", ") } : { years: whole };
  return { years: [...a.byYear.keys()], note: "no year has all 12 months, each month averages the years it has" };
}

/** Sums per calendar month over the years used (12 per year: a small constant). */
function sumYears(a: MonthAgg, years: readonly number[]): void {
  for (const y of years) {
    const row = a.byYear.get(y) ?? [];
    for (let m = 0; m < 12; m++) {
      const v = row[m];
      if (v == null) continue;
      a.sum[m] = (a.sum[m] ?? 0) + v;
      a.n[m] = (a.n[m] ?? 0) + 1;
      a.days[m] = (a.days[m] ?? 0) + daysIn(y, m + 1);
    }
  }
}

/** Mean of the known values; null when none is known. */
function meanKnown(xs: readonly (number | null)[]): number | null {
  let s = 0;
  let n = 0;
  for (const x of xs) {
    if (x == null) continue;
    s += x;
    n++;
  }
  return n ? s / n : null;
}

function indexOf(x: number | null, base: number | null): number | null {
  return x != null && base ? round((100 * x) / base, 1) : null;
}

function seriesName(a: MonthAgg): string {
  return `${a.regio} (${a.code})${a.soortCode && a.soortCode !== "0.0.0" ? ` ${a.soortCode}` : ""}`;
}

/** The 12 output rows of one series and whether its month means rest on few cases. */
function seasonRows(a: MonthAgg): { maanden: Record<string, unknown>[]; small: boolean } {
  const mean: (number | null)[] = [];
  const perDay: (number | null)[] = [];
  const total: (number | null)[] = [];
  for (let m = 0; m < 12; m++) {
    const n = a.n[m] ?? 0;
    mean.push(n ? (a.sum[m] ?? 0) / n : null);
    perDay.push(n ? (a.sum[m] ?? 0) / (a.days[m] ?? 1) : null);
    total.push(n ? (a.sum[m] ?? 0) : null);
  }
  // the base is the mean month over the known months: one month without any value costs that month only
  const base = meanKnown(mean);
  const baseDay = meanKnown(perDay);
  const cases = meanKnown(total);
  const maanden = MONTHS.map((maand, m) => {
    const g = mean[m] ?? null;
    const d = perDay[m] ?? null;
    return {
      maand,
      gemiddelde: g == null ? null : round(g, 1),
      perDag: d == null ? null : round(d, 2),
      index: indexOf(g, base),
      indexPerDag: indexOf(d, baseDay),
      jaren: a.n[m] ?? 0,
    };
  });
  return { maanden, small: cases != null && cases < SMALL_COUNT };
}

/** Months with no value in any year used. */
function emptyMonths(a: MonthAgg): string | undefined {
  const empty: string[] = [];
  for (let m = 0; m < 12; m++) if (!a.n[m]) empty.push(MONTHS[m] as string);
  if (!empty.length) return undefined;
  return `${empty.length > 3 ? `${empty.length} months` : empty.join(", ")} no value in any year`;
}

const ROW_HINT = `Fewer regions, one category instead of 'alle' (12 rows per region and category), or raise maxRows.`;

const PCT_REFUSED = "perMaand averages monthly counts; a % topic can't be averaged that way";

interface SeasonNotes {
  onvolledig: string[];
  klein: string[];
}

/** One series' output, its notes pushed onto `x`. */
function seasonSeries(a: MonthAgg, yp: YearPick, x: SeasonNotes): Record<string, unknown> {
  const use = useYears(a, yp.van, yp.tot);
  sumYears(a, use.years);
  const { maanden, small } = seasonRows(a);
  // a series with no value at all (a rare or secret category): one short note, not twelve month names
  const none = a.n.every((n) => n === 0);
  const note = none ? "no value in any month" : [use.note, emptyMonths(a)].filter(Boolean).join("; ");
  if (note) x.onvolledig.push(`${seriesName(a)}: ${note}`);
  if (small) x.klein.push(seriesName(a));
  return { regio: a.regio, code: a.code, soort: a.soort, maanden };
}

function seasonLet(yp: YearPick, small: boolean): string {
  return [
    "Gemiddelde per kalendermaand over hele jaren; index = maand / gemiddelde maand × 100; indexPerDag corrigeert voor maandlengte.",
    yp.lopend ? `${yp.lopend} telt niet mee (geen heel jaar).` : "",
    yp.kort ?? "",
    small ? `kleineAantallen: minder dan ${SMALL_COUNT} gevallen achter een maandgemiddelde, de index is vooral toeval.` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/** Mean per calendar month over whole years with a seasonal index; one server call over the monthly cells. */
export const seasonality = Effect.fn("politie.seasonality")(function* (o: SeasonInput): PolFn<Record<string, unknown>> {
  if (o.perInhabitant)
    return yield* inputError("perMaand gives no per-1000 rates", "Drop perInhabitant: the index is already relative to the region's own mean month.");
  const ds = o.dataset;
  const geos = yield* resolveGeos(o.regions, ds, o.level);
  const table = yield* fromPure(() => tableFor(ds, (geos[0] as Geo).kind, false));
  const [keys, tps] = yield* Effect.all([periods(table), topics(table)], { concurrency: "unbounded" });
  // refused on the metadata, before the data request
  const main = yield* fromPure(() => pickTopic(tps.filter((p) => p.Datatype !== "String"), o.topic));
  if (main.Unit === "%") return yield* inputError(PCT_REFUSED, "Pick a count topic (e.g. totaal) or leave topic empty.");
  const yp = yield* fromPure(() => pickYears(keys, table, o));
  const r = yield* query({ ds, geos, soort: o.category, periode: `${yp.van}-01..${yp.tot}-12`, one: true, topic: o.topic, maxRows: o.maxRows, rowPeriods: 12, rowHint: ROW_HINT });
  const k = slug(main.Title);
  const x: SeasonNotes = { onvolledig: [], klein: [] };
  const reeksen = [...monthAggregate(r.cells, k).values()].map((a) => seasonSeries(a, yp, x));
  const out: Record<string, unknown> = { tabel: r.table, bron: portal(r.table), onderwerp: k, periode: yp.van === yp.tot ? String(yp.van) : `${yp.van}..${yp.tot}` };
  if (x.onvolledig.length) out.onvolledig = x.onvolledig;
  if (x.klein.length) out.kleineAantallen = x.klein;
  out.reeksen = reeksen;
  out.let = seasonLet(yp, x.klein.length > 0);
  return out;
});
