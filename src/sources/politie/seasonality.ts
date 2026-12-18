/**
 * Seasonality (politie_trend perMaand): the mean per calendar month over whole years, and an index against the mean
 * month (the mean of the 12 month means = 100), from the monthly cells of one query. Also per day, so February's
 * 28/29 days don't read as a quiet month.
 */
import { Effect } from "effect";
import { fromPure, inputError } from "../../core/errors.ts";
import { portal, type PolFn } from "./client.ts";
import { pickTopic, query, type Cell } from "./query.ts";
import { resolveGeos, tableFor, type Geo } from "./regions.ts";
import { MONTHS, periods } from "./selection.ts";
import type { SeriesInput } from "./analyses.ts";
import { num, round } from "../../lib/numbers.ts";
import { slug } from "../../lib/text.ts";

/** Default number of whole years. */
export const SEASON_YEARS = 5;

/**
 * Below this mean month the index is mostly noise: with 5 years a mean of 20 still moves about ±10 points on chance
 * alone (Poisson), so small wijken and gemeenten get flagged, not refused.
 */
const SMALL_MEAN = 20;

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

/** The whole years to average: `to` (default the latest whole year) back `years` years, or from `from`. */
export function pickYears(keys: readonly string[], t: string, o: Pick<SeasonInput, "from" | "to" | "years">): YearPick {
  const { whole, latest, latestMonths } = wholeYears(keys);
  if (!whole.size) throw inputError(`${t} has no whole calendar year of months`);
  const sorted = [...whole].sort((a, b) => a - b);
  const first = sorted[0] as number;
  const hint = `Whole years in ${t}: ${first}..${sorted[sorted.length - 1]}.`;
  const tot = o.to ? Number(o.to) : (sorted[sorted.length - 1] as number);
  const van = o.from ? Number(o.from) : Math.max(tot - (o.years ?? SEASON_YEARS) + 1, first);
  if (van > tot) throw inputError(`from ${van} is after to ${tot}`, hint);
  for (let y = van; y <= tot; y++) if (!whole.has(y)) throw inputError(`${y} is not a whole calendar year in ${t}`, hint);
  const out: YearPick = { van, tot };
  if (latestMonths < 12) out.lopend = `${latest} (t/m ${MONTHS[latestMonths - 1]})`;
  return out;
}

/** One series (region × category): per calendar month the sum, the years with a value and their days. */
interface MonthAgg {
  regio: string;
  code: string;
  soort?: string | undefined;
  soortCode?: string | undefined;
  sum: number[];
  n: number[];
  days: number[];
}

function daysIn(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** Monthly cells ("2024-01") → one aggregate per region × category (one pass); a null month is unknown, not 0. */
export function monthAggregate(cells: readonly Cell[], k: string): Map<string, MonthAgg> {
  const agg = new Map<string, MonthAgg>();
  for (const c of cells) {
    const id = `${c.code}|${c.soortCode ?? ""}`;
    let a = agg.get(id);
    if (!a) {
      a = { regio: c.regio, code: c.code, soort: c.soort, soortCode: c.soortCode, sum: new Array<number>(12).fill(0), n: new Array<number>(12).fill(0), days: new Array<number>(12).fill(0) };
      agg.set(id, a);
    }
    const v = num(c[k]);
    if (v == null) continue;
    const y = Number(c.periode.slice(0, 4));
    const m = Number(c.periode.slice(5, 7));
    a.sum[m - 1] = (a.sum[m - 1] ?? 0) + v;
    a.n[m - 1] = (a.n[m - 1] ?? 0) + 1;
    a.days[m - 1] = (a.days[m - 1] ?? 0) + daysIn(y, m);
  }
  return agg;
}

/** Mean of 12 values; null when any month is unknown (the mean of 11 months is not the mean month). */
function meanOf12(xs: readonly (number | null)[]): number | null {
  let s = 0;
  for (const x of xs) {
    if (x == null) return null;
    s += x;
  }
  return s / 12;
}

function indexOf(x: number | null, base: number | null): number | null {
  return x != null && base ? round((100 * x) / base, 1) : null;
}

/** The notes of one series: months over fewer years, months with no value at all. */
function monthNotes(a: MonthAgg, nYears: number): string | undefined {
  const parts: string[] = [];
  for (let m = 0; m < 12; m++) {
    const n = a.n[m] ?? 0;
    if (n === 0) parts.push(`${MONTHS[m]} no value in any year, no index`);
    else if (n < nYears) parts.push(`${MONTHS[m]} ${n} of ${nYears} years`);
  }
  return parts.length ? parts.join(", ") : undefined;
}

function seriesName(a: MonthAgg): string {
  return `${a.regio} (${a.code})${a.soortCode && a.soortCode !== "0.0.0" ? ` ${a.soortCode}` : ""}`;
}

/** The 12 output rows of one series, and its mean month (the index base). */
function seasonRows(a: MonthAgg): { maanden: Record<string, unknown>[]; base: number | null } {
  const mean: (number | null)[] = [];
  const perDay: (number | null)[] = [];
  for (let m = 0; m < 12; m++) {
    const n = a.n[m] ?? 0;
    mean.push(n ? (a.sum[m] ?? 0) / n : null);
    perDay.push(n ? (a.sum[m] ?? 0) / (a.days[m] ?? 1) : null);
  }
  const base = meanOf12(mean);
  const baseDay = meanOf12(perDay);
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
  return { maanden, base };
}

const ROW_HINT = `Fewer years (years, default ${SEASON_YEARS}), fewer regions or one category instead of 'alle'; rows = years × 12 per region and category.`;

/** Mean per calendar month over whole years with a seasonal index; one server call over the monthly cells. */
export const seasonality = Effect.fn("politie.seasonality")(function* (o: SeasonInput): PolFn<Record<string, unknown>> {
  if (o.perInhabitant)
    return yield* inputError("perMaand gives no per-1000 rates", "Drop perInhabitant: the index is already relative to the region's own mean month.");
  const ds = o.dataset;
  const geos = yield* resolveGeos(o.regions, ds, o.level);
  const table = yield* fromPure(() => tableFor(ds, (geos[0] as Geo).kind, false));
  const keys = yield* periods(table);
  const yp = yield* fromPure(() => pickYears(keys, table, o));
  const nYears = yp.tot - yp.van + 1;
  const r = yield* query({ ds, geos, soort: o.category, periode: `${yp.van}-01..${yp.tot}-12`, one: true, topic: o.topic, maxRows: o.maxRows, rowHint: ROW_HINT });
  const main = yield* fromPure(() => pickTopic(r.topics, o.topic));
  if (main.Unit === "%") return yield* inputError("perMaand averages monthly counts; a % topic can't be averaged that way", "Pick a count topic (e.g. totaal) or leave topic empty.");
  const k = slug(main.Title);
  const onvolledig: string[] = [];
  const klein: string[] = [];
  const reeksen = [...monthAggregate(r.cells, k).values()].map((a) => {
    const { maanden, base } = seasonRows(a);
    const note = monthNotes(a, nYears);
    if (note) onvolledig.push(`${seriesName(a)}: ${note}`);
    if (base != null && base < SMALL_MEAN) klein.push(seriesName(a));
    return { regio: a.regio, code: a.code, soort: a.soort, maanden };
  });
  const out: Record<string, unknown> = { tabel: r.table, bron: portal(r.table), onderwerp: k, periode: nYears === 1 ? String(yp.van) : `${yp.van}..${yp.tot}` };
  if (onvolledig.length) out.onvolledig = onvolledig;
  if (klein.length) out.kleineAantallen = klein;
  out.reeksen = reeksen;
  out.let = [
    "Gemiddelde per kalendermaand over hele jaren; index = maand / gemiddelde maand × 100; indexPerDag corrigeert voor maandlengte.",
    yp.lopend ? `${yp.lopend} telt niet mee (geen heel jaar).` : "",
    klein.length ? `kleineAantallen: gemiddeld < ${SMALL_MEAN} per maand, de index is vooral toeval.` : "",
  ]
    .filter(Boolean)
    .join(" ");
  return out;
});
