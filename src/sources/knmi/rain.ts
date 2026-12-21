/**
 * knmi_rain: daily rain of the KNMI rain gauges (`monv/reeksen`, variable RD), per day or aggregated with the
 * arithmetic of knmi_summary. Three things differ from the weather stations: a value covers 08-08 UTC, the data is
 * validated first and so runs weeks behind, and the choice of a gauge near a place can be strict, there are plenty.
 */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { fromPure, inputError, UpstreamError, type SourceUnavailable, type ToolInputError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { addDays, daysInclusive } from "../../lib/dates.ts";
import { round } from "../../lib/numbers.ts";
import { boundRows } from "../../lib/output.ts";
import { fetchRain, fetchRainEnd, knmiToday, RAIN_LAG_DAYS, rainUrl } from "./client.ts";
import type { CsvRow, KnmiCsv } from "./csv.ts";
import { historyOf } from "./history.ts";
import { resolvePeriod, type Period } from "./period.ts";
import { emptyGaugesError, ENOUGH, GAUGE_HINT, FIRST_RAIN_DAY, nearbyGauges, noGaugeError, RAIN_STATIONS, spanShare, type RainStation, type RankedGauge } from "./rain-stations.ts";
import { locateForGauge } from "./rain-place.ts";
import { checkChoice, stationCount, type StationArgs } from "./select.ts";
import { describe, resolveStations } from "./stations.ts";
import { addChunk, bucketCount, estimateBytes, newState, PERS, stationRows, widenPeriod, type Per } from "./summary.ts";

export const RAIN_PERS = ["dag", ...PERS] as const;
export type RainPer = (typeof RAIN_PERS)[number];

export interface RainInput extends StationArgs {
  van: string;
  tot?: string | undefined;
  per?: RainPer | undefined;
}

type Fail = ToolInputError | UpstreamError | SourceUnavailable;
type Row = Record<string, unknown>;

const MAX_DAY_ROWS = 1_000;
const MAX_ROW_BYTES = 200_000;
/**
 * Gauge days per request. The endpoint answers a 200 HTML page ("De query geeft te veel resultaten terug") above about
 * 100 000 rows (probed 2026-12-21: 98 157 passed), and it sends every row of gauge 733 (Ritthem) twice.
 */
const MAX_REQUEST_DAYS = 45_000;
const CONCURRENCY = 2;
const MAX_SKIPPED_LISTED = 4;

const WINDOW_NOTE =
  "A value dated D is the rain from 08 UTC on the day before to 08 UTC on D, so a month or year is shifted by 16 hours too; knmi_daily and knmi_summary (RH, weather stations) count 00-24 UTC and differ per day.";
const LAG_NOTE = "KNMI adds the gauges after validation, per ten days and up to about a month late; for the latest weeks use knmi_daily (weather stations, 2 days behind).";
const HOMOGENEITY_NOTE = "Series are not homogenised (gauge moves, observer changes): no trend claims from them.";
const CALENDAR_NOTE = "kalendermaand: complete months only (no missing day); sums and day counts averaged per year, rdMax over all years with its date; jaren = months used.";
const EMPTY_NOTE = "No values: the gauge may be closed, not open yet, or have a gap in this period; bij picks a gauge that has the data.";
const UNITS = { RD: "mm in 24 hours" };
const SUM_UNITS = { neerslag: "mm", dagen: "natteDagen RD ≥ 1 mm; zeerNatteDagen RD ≥ 10 mm" };

/** Refuses a result that is too big; runs before any request. */
function checkSize(per: RainPer, p: Period, stations: number): void {
  if (per === "dag") {
    const n = stations * daysInclusive(p.van, p.tot);
    if (n > MAX_DAY_ROWS) throw inputError(`${n} rows is more than a call returns (max ${MAX_DAY_ROWS}: stations × days)`, "Use per maand or jaar (rdMax and rdMaxDatum give the wettest day), split the period or ask fewer stations.");
    return;
  }
  const est = estimateBytes(["neerslag"], bucketCount(per, p) * stations);
  if (est > MAX_ROW_BYTES) throw inputError(`about ${Math.round(est / 1000)} kB of rows is more than a call returns (max ${MAX_ROW_BYTES / 1000} kB)`, "Use per jaar or periode, fewer stations, or a shorter span.");
}

export interface RainRequest extends Period {
  codes: number[];
}

/** The requests for a period: several gauges together while their rows fit, else one gauge each, a very long period in parts. */
export function rainRequests(codes: readonly number[], p: Period): RainRequest[] {
  const out: RainRequest[] = [];
  for (let van = p.van; van <= p.tot; ) {
    const last = addDays(van, MAX_REQUEST_DAYS - 1);
    const tot = last < p.tot ? last : p.tot;
    const size = Math.max(1, Math.floor(MAX_REQUEST_DAYS / daysInclusive(van, tot)));
    for (let i = 0; i < codes.length; i += size) out.push({ codes: codes.slice(i, i + size), van, tot });
    van = addDays(tot, 1);
  }
  return out;
}

/** What one gauge answered for the period. */
interface Series {
  csv: KnmiCsv;
  /** Days with a value. */
  n: number;
}

interface Fetched {
  series: Map<number, Series>;
  notes: string[];
}

interface Answers {
  csvs: KnmiCsv[];
  answered: Set<number>;
  refused: Map<number, UpstreamError>;
}

/** The answers split per station: one row per day, the one with a value when KNMI sends a day twice (733 Ritthem). */
function seriesOf(a: Answers): Map<number, Series> {
  const days = new Map<number, Map<string, CsvRow>>([...a.answered].map((c) => [c, new Map()]));
  for (const csv of a.csvs) {
    for (const r of csv.rows) {
      const s = days.get(r.stn);
      if (s && (s.get(r.datum)?.v[0] ?? null) === null) s.set(r.datum, r);
    }
  }
  const out = new Map<number, Series>();
  for (const [code, byDay] of days) {
    const rows = [...byDay.values()].sort((x, y) => (x.datum < y.datum ? -1 : 1));
    // one column, RD, in the same tenths of mm as RH: named RH it goes through the arithmetic of knmi_summary
    out.set(code, { csv: { stations: [], hourly: false, columns: ["RH"], rows }, n: rows.filter((r) => (r.v[0] ?? null) !== null).length });
  }
  return out;
}

/** KNMI answers a 500 for a whole request when it does not know one of its stations. */
function isRefusal(e: UpstreamError | SourceUnavailable): e is UpstreamError {
  return e instanceof UpstreamError && e.status === 500;
}

/** One request; when KNMI refuses it, each gauge alone, so that one it dropped does not take the others with it. */
const fetchRequest = Effect.fn("knmi.rainRequest")(function* (q: RainRequest, out: Answers): Effect.fn.Return<void, UpstreamError | SourceUnavailable, Upstream | Cache> {
  const got = yield* Effect.result(fetchRain(q.codes, q.van, q.tot));
  if (got._tag === "Success") {
    out.csvs.push(got.success);
    for (const c of q.codes) out.answered.add(c);
    return;
  }
  const e = got.failure;
  if (!isRefusal(e)) return yield* Effect.fail(e);
  const [only] = q.codes;
  if (q.codes.length === 1 && only !== undefined) out.refused.set(only, e);
  else for (const c of q.codes) yield* fetchRequest({ ...q, codes: [c] }, out);
});

const fetchSeries = Effect.fn("knmi.rainSeries")(function* (codes: readonly number[], p: Period | null): Effect.fn.Return<Fetched, UpstreamError | SourceUnavailable, Upstream | Cache> {
  const a: Answers = { csvs: [], answered: new Set(), refused: new Map() };
  if (p) yield* Effect.forEach(rainRequests(codes, requested(p)), (q) => fetchRequest(q, a), { concurrency: CONCURRENCY, discard: true });
  // no gauge answered, or one answered a part of its period only: an upstream failure, not a gauge that is gone
  for (const [c, e] of a.refused) if (a.answered.size === 0 || a.answered.has(c)) return yield* Effect.fail(e);
  return { series: seriesOf(a), notes: [...a.refused.keys()].map((c) => `KNMI refused station ${c}: it may have been removed`) };
});

/** No request for days before the first gauge. */
function requested(p: Period): Period {
  return p.van < FIRST_RAIN_DAY ? { van: FIRST_RAIN_DAY, tot: p.tot } : p;
}

interface Published {
  /** The days that can have data; null when the asked period starts after them. */
  data: Period | null;
  /** The newest published day; null when KNMI published nothing in the whole lag window. */
  end: string | null;
}

/** The asked period cut at the newest day KNMI has published for the gauges. */
const publishedPeriod = Effect.fn("knmi.rainPublished")(function* (p: Period): Effect.fn.Return<Published, UpstreamError | SourceUnavailable, Upstream | Cache> {
  const settled = addDays(yield* knmiToday(), -RAIN_LAG_DAYS);
  if (p.tot <= settled) return { data: p, end: p.tot };
  const end = yield* fetchRainEnd();
  const last = end ?? settled;
  if (p.van > last) return { data: null, end };
  return { data: { van: p.van, tot: p.tot < last ? p.tot : last }, end };
});

interface Picked extends Fetched {
  stations: { station: RainStation; afstandKm?: number }[];
  /** Every station the requests asked for. */
  codes: number[];
  plaats?: string;
}

function share(s: Series | undefined, p: Period): number {
  return round(Math.min(1, (s?.n ?? 0) / daysInclusive(p.van, p.tot)), 2);
}

/** The nearest candidate with (nearly) every day, else the one with most days (the nearest on a tie); undefined when all are empty. */
export function chooseGauge(cands: readonly RankedGauge[], shareOf: (code: number) => number): RankedGauge | undefined {
  const good = cands.find((c) => shareOf(c.station.code) >= ENOUGH);
  if (good) return good;
  let best: RankedGauge | undefined;
  for (const c of cands) if (shareOf(c.station.code) > (best ? shareOf(best.station.code) : 0)) best = c;
  return best;
}

/** Which nearer gauges were passed over: the fetched ones, also without any value, and others that existed for a part of the period. */
function skippedNote(best: RankedGauge, others: readonly RankedGauge[], shareOf: (g: RankedGauge) => number): string[] {
  const nearer = others.filter((g) => g.afstandKm < best.afstandKm).sort((a, b) => a.afstandKm - b.afstandKm);
  if (!nearer.length) return [];
  const list = nearer.slice(0, MAX_SKIPPED_LISTED).map((g) => `${g.station.code} ${g.station.naam} (${g.afstandKm} km, ${Math.round(shareOf(g) * 100)}% of the days)`);
  return [`nearer gauges not used, too little data in this period: ${list.join("; ")}`];
}

const pickByPlace = Effect.fn("knmi.rainPlace")(function* (bij: string, asked: Period, data: Period | null): Effect.fn.Return<Picked, Fail, Upstream | Cache> {
  const place = yield* locateForGauge(bij);
  const today = yield* knmiToday();
  // nothing published yet: the nearest gauge that is open now
  const near = nearbyGauges(RAIN_STATIONS, place, data ?? { van: today, tot: today });
  const first = near.candidates[0];
  if (!first) return yield* Effect.fail(noGaugeError(bij, asked));
  if (!data) return { stations: [first], codes: [], series: new Map(), notes: place.notes, plaats: place.naam };
  const codes = near.candidates.map((c) => c.station.code);
  const got = yield* fetchSeries(codes, data);
  const best = chooseGauge(near.candidates, (code) => share(got.series.get(code), data));
  if (!best) return yield* Effect.fail(emptyGaugesError(bij, near.candidates));
  const others = [...near.candidates, ...near.skipped.filter((g) => spanShare(g.station, data) > 0)];
  const shareOf = (g: RankedGauge) => (codes.includes(g.station.code) ? share(got.series.get(g.station.code), data) : spanShare(g.station, data));
  return { stations: [best], codes, series: got.series, notes: [...place.notes, ...skippedNote(best, others, shareOf), ...got.notes], plaats: place.naam };
});

/** The two networks reuse each other's numbers for other places: 260 is De Bilt in knmi_daily and Oudkarspel here. */
function otherNetworkNotes(names: readonly string[], stations: readonly RainStation[]): string[] {
  const given = new Set(names.map((n) => Number(n.trim())));
  return stations.flatMap((s) => {
    const h = given.has(s.code) ? historyOf(s.code) : undefined;
    return h ? [`${s.code} is rain gauge ${describe(s)}; the weather station ${s.code} of knmi_daily (${h.provincie ?? "offshore"}) is another place`] : [];
  });
}

const pickByName = Effect.fn("knmi.rainNames")(function* (names: readonly string[], asked: Period, data: Period | null): Effect.fn.Return<Picked, Fail, Upstream | Cache> {
  const first = RAIN_STATIONS.filter((s) => spanShare(s, asked) > 0);
  const r = yield* fromPure(() => resolveStations(RAIN_STATIONS, names, { first, hint: GAUGE_HINT }));
  const codes = r.stations.map((s) => s.code);
  const got = yield* fetchSeries(codes, data);
  return { stations: r.stations.map((station) => ({ station })), codes, series: got.series, notes: [...otherNetworkNotes(names, r.stations), ...r.notes, ...got.notes] };
});

interface Built {
  rows: Row[];
  dekking: number;
  note: string | null;
}

function dayRows(code: number, s: Series, p: Period): Built {
  const rows: Row[] = [];
  for (const r of s.csv.rows) {
    const v = r.v[0] ?? null;
    if (v !== null) rows.push({ station: code, datum: r.datum, RD: v / 10 });
  }
  // a gap is mostly days without a row, not empty cells: count against the calendar
  const days = daysInclusive(p.van, p.tot);
  const missing = days - rows.length;
  return { rows, dekking: 0, note: missing > 0 ? `station ${code}: ${missing} of ${days} days have no value and are left out` : null };
}

/** `rhSom` → `rdSom`: the arithmetic is knmi_summary's, the variable here is RD. */
function renamed(row: Row): Row {
  return Object.fromEntries(Object.entries(row).map(([k, v]) => [k.startsWith("rh") ? `rd${k.slice(2)}` : k, v]));
}

function bucketRows(code: number, s: Series, per: Per, period: Period): Built {
  const st = newState();
  addChunk(st, s.csv);
  const r = stationRows(code, st, { per, groups: ["neerslag"], period });
  const span = st.first ? ` (data ${st.first} to ${st.last})` : "";
  return { rows: r.rows.map(renamed), dekking: 0, note: r.leftOut ? `station ${code}: ${r.leftOut} ${r.leftOut === 1 ? "bucket" : "buckets"} without data left out${span}` : null };
}

function build(code: number, s: Series | undefined, per: RainPer, p: Period | null): Built {
  if (!s || !p) return { rows: [], dekking: 0, note: null };
  const b = per === "dag" ? dayRows(code, s, p) : bucketRows(code, s, per, p);
  return { ...b, dekking: share(s, p) };
}

interface NoteIn {
  per: RainPer;
  asked: Period;
  data: Period | null;
  /** Newest published day; null when there is none in the lag window. */
  end: string | null;
  rows: number;
  shown: number;
}

function endNotes(i: NoteIn): string[] {
  const until = i.end === null ? `KNMI published no gauge data in the last ${RAIN_LAG_DAYS} days` : `the gauges run to ${i.end}`;
  if (!i.data) return [`No data yet for this period: ${until}.`, LAG_NOTE];
  return i.data.tot < i.asked.tot ? [`data tot ${i.data.tot}: ${until}.`, LAG_NOTE] : [];
}

function notesOf(i: NoteIn): string[] {
  const out = [WINDOW_NOTE, ...endNotes(i)];
  if (daysInclusive(i.asked.van, i.asked.tot) > 366) out.push(HOMOGENEITY_NOTE);
  if (i.per === "kalendermaand") out.push(CALENDAR_NOTE);
  if (i.data && i.rows === 0) out.push(EMPTY_NOTE);
  if (i.shown < i.rows) out.push(`Output cut at ${i.shown} rows: use a coarser per, fewer stations or a shorter span.`);
  return out;
}

function checkStart(p: Period): void {
  if (p.tot < FIRST_RAIN_DAY) throw inputError(`KNMI's rain gauges start on ${FIRST_RAIN_DAY}`, "Ask a later period.");
}

function urlsOf(codes: readonly number[], data: Period | null): string[] {
  if (!data || !codes.length) return [];
  return rainRequests(codes, requested(data)).map((q) => rainUrl(q.codes, q.van, q.tot));
}

export const knmiRain = Effect.fn("knmi.rain")(function* (input: RainInput): Effect.fn.Return<Record<string, unknown>, Fail, Upstream | Cache> {
  yield* fromPure(() => checkChoice(input));
  const per = input.per ?? "maand";
  const today = yield* knmiToday();
  const exact = yield* fromPure(() => resolvePeriod("summary", input.van, input.tot, today));
  const { period: asked, note: widened } = per === "dag" ? { period: exact, note: null } : widenPeriod(per, exact);
  yield* fromPure(() => {
    checkStart(asked);
    checkSize(per, asked, stationCount(input));
  });
  const { data, end } = yield* publishedPeriod(asked);
  const picked = yield* input.bij === undefined ? pickByName(input.stations ?? [], asked, data) : pickByPlace(input.bij, asked, data);
  const built = picked.stations.map((s) => build(s.station.code, picked.series.get(s.station.code), per, data));
  const rows = built.flatMap((b) => b.rows);
  const cut = boundRows(rows, MAX_ROW_BYTES);
  return {
    ...(picked.plaats ? { plaats: picked.plaats } : {}),
    per,
    stations: picked.stations.map((s, i) => ({ code: s.station.code, naam: s.station.naam, ...(s.afstandKm === undefined ? {} : { afstandKm: s.afstandKm }), dekking: built[i]?.dekking ?? 0 })),
    eenheden: per === "dag" ? UNITS : SUM_UNITS,
    rijen: cut.rows,
    bron: urlsOf(picked.codes, data),
    notities: [
      ...picked.notes,
      ...(widened ? [widened] : []),
      ...built.flatMap((b) => b.note ?? []),
      ...notesOf({ per, asked, data, end, rows: rows.length, shown: cut.rows.length }),
    ],
  };
});
