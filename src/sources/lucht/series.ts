/**
 * lucht_series: one station's hourly values (and the LKI) over up to 31 days. The period is cut into fixed UTC
 * week blocks: every caller asks for the same block, so the cache key does not depend on `van`, and no request spans
 * more than 7 days (a longer one is answered with a redirect that silently moves `start`). Stamps are trimmed to
 * the period locally.
 */
import { Clock, Effect, Schema } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { fromPure, inputError, type SourceUnavailable, type ToolInputError, type UpstreamError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import type { Memo } from "../../core/memo.ts";
import { boolDefault, optNum, optStr, optStrList, type StrOptions } from "../../core/schema.ts";
import { defineTool } from "../../core/tool.ts";
import { amsterdamFormatter } from "../../lib/dates.ts";
import { round } from "../../lib/numbers.ts";
import { locate, placeUsed } from "../shared/pdok.ts";
import { allFormulas, componentInfo, CORE, normFormula } from "./components.ts";
import { pages, SOURCE, utcParam, type LkiItem, type Measurement } from "./client.ts";
import { LKI_NOTE } from "./lki.ts";
import { ATTRIBUTION, PDOK_CALLER, TIME_END_NOTE, UNVALIDATED } from "./notes.ts";
import { loadStations, nearestStations, resolveStation, type Station, type StationIndex } from "./stations.ts";
import { type Block, DAY_MS, HOUR_MS, inPeriod, localDay, MAX_DAYS, periodMs, weekBlocks } from "./time.ts";

const WHEN: StrOptions = { pattern: /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/, message: "use YYYY-MM-DD or YYYY-MM-DDTHH:MM (local time)" };
/** Longest span that is still shown hour by hour. */
const HOURLY_MAX_MS = 2 * DAY_MS;
const BLOCK_CONCURRENCY = 2;
const DAY_S = 86_400;
const CURRENT_TTL_S = 600;

/** One stored hour: [formula, value, end of the hour in epoch ms]. */
type Stored = [string, number, number];
type Series = Map<string, Map<number, number>>;
type SeriesErrors = ToolInputError | UpstreamError | SourceUnavailable;
type SeriesServices = Upstream | Cache | Memo;

interface Task {
  block: Block;
  /** "m": measurements (one formula, or every formula when none is given), "lki": the index. */
  kind: "m" | "lki";
  formula?: string;
}

export interface SeriesInput {
  station?: string | undefined;
  bij?: string | undefined;
  stoffen?: readonly string[] | undefined;
  van?: string | undefined;
  tot?: string | undefined;
  samenvatting: boolean;
  boven?: number | undefined;
}

interface Chosen {
  /** Requested stoffen the station measures, in the order asked (LKI included). */
  stoffen: string[];
  formulas: string[];
  lki: boolean;
  missing: string[];
}

/** "no2", "PM2.5", "ozon" → formulas; an unknown name fails with the valid list. Undefined stays undefined. */
export function parseStoffen(input: readonly string[] | undefined): string[] | undefined {
  if (input === undefined) return undefined;
  const out = new Set<string>();
  for (const s of input) {
    const f = normFormula(s);
    if (!f) throw inputError(`unknown stof "${s}"`, `Use: ${allFormulas().join(", ")} (spellings like no2, pm2.5 and ozon work too).`);
    out.add(f);
  }
  return [...out];
}

/** A station with no known stoffen (new, no detail yet) is asked for whatever the caller wants. */
function measures(s: Station, f: string): boolean {
  return s.stoffen.length === 0 || s.stoffen.includes(f);
}

function defaultStoffen(s: Station): string[] {
  const core = CORE.filter((f) => measures(s, f));
  return core.length > 0 ? core : s.stoffen.slice(0, 6);
}

export function chooseStoffen(s: Station, asked: string[] | undefined): Chosen {
  const want = asked ?? defaultStoffen(s);
  const stoffen = want.filter((f) => f === "LKI" || measures(s, f));
  const missing = want.filter((f) => !stoffen.includes(f));
  if (stoffen.length === 0) throw inputError(`${s.nummer} ${s.naam} does not measure ${missing.join(", ")}`, `It measures: ${s.stoffen.join(", ") || "unknown"}. Pick one of those, or another station (lucht_stations stof=…).`);
  return { stoffen, formulas: stoffen.filter((f) => f !== "LKI"), lki: stoffen.includes("LKI"), missing };
}

const pickStation = Effect.fn("lucht.seriesStation")(function* (index: StationIndex, i: SeriesInput, asked: string[] | undefined): Effect.fn.Return<{ station: Station; afstandKm?: number; bij?: ReturnType<typeof placeUsed> }, SeriesErrors, Upstream | Cache> {
  if ((i.station === undefined) === (i.bij === undefined)) return yield* inputError("give exactly one of station and bij", "station: a number or name (lucht_stations finds them); bij: a place or address, then the nearest station that measures the stof is used.");
  if (i.station !== undefined) return { station: yield* fromPure(() => resolveStation(index, i.station as string)) };
  const place = yield* locate(PDOK_CALLER, i.bij as string);
  const first = asked?.find((f) => f !== "LKI");
  const near = nearestStations(index, place, 1, (s) => (first ? s.stoffen.includes(first) : CORE.some((f) => s.stoffen.includes(f))));
  const [hit] = near;
  if (!hit) return yield* inputError(`no station with coordinates measures ${first ?? "NO2, PM10, PM25 or O3"}`, "Use station with a number from lucht_stations.");
  return { station: hit.station, afstandKm: hit.afstandKm, bij: placeUsed(place) };
});

export function planTasks(blocks: readonly Block[], c: Chosen): Task[] {
  const out: Task[] = [];
  const single = c.formulas.length === 1 ? c.formulas[0] : undefined;
  for (const block of blocks) {
    if (c.formulas.length > 0) out.push({ block, kind: "m", ...(single ? { formula: single } : {}) });
    if (c.lki) out.push({ block, kind: "lki" });
  }
  return out;
}

export function blockKey(station: string, t: Task): string {
  return `series:${station}:${t.block.start}:${t.kind === "lki" ? "lki" : (t.formula ?? "all")}`;
}

/** Only the stamps that belong to this block, so two blocks never hold the same hour. */
function trim(block: Block, rows: readonly Stored[]): Stored[] {
  return rows.filter(([, , e]) => block.start < e && e <= block.end);
}

function storedOf(items: readonly { formula: string; value: number | null; timestamp_measured: string }[]): Stored[] {
  const out: Stored[] = [];
  for (const m of items) {
    const e = Date.parse(m.timestamp_measured);
    if (typeof m.value === "number" && Number.isFinite(m.value) && Number.isFinite(e)) out.push([m.formula, m.value, e]);
  }
  return out;
}

const fetchBlock = Effect.fn("lucht.seriesBlock")(function* (station: string, t: Task, now: number): Effect.fn.Return<Stored[], UpstreamError | SourceUnavailable, Upstream | Cache> {
  const cache = yield* Cache;
  const past = t.block.end < now - DAY_S * 1000;
  const q = { station_number: station, ...(t.formula ? { formula: t.formula } : {}), start: utcParam(t.block.start), end: utcParam(Math.min(t.block.end, now)) };
  const fetch =
    t.kind === "lki"
      ? pages<LkiItem>("/lki", q).pipe(Effect.map((rows) => storedOf(rows.map((r) => ({ formula: "LKI", value: r.value, timestamp_measured: r.timestamp_measured })))))
      : pages<Measurement>("/measurements", q).pipe(Effect.map((rows) => storedOf(rows)));
  // an empty answer for the block that holds the current hour must not replace what is stored (the stale fallback)
  const route = { source: SOURCE, key: blockKey(station, t), ttlSeconds: past ? DAY_S : CURRENT_TTL_S, ...(past ? {} : { valid: (v: Stored[]) => v.length > 0 }) };
  return yield* cache.cached(route, Effect.map(fetch, (rows) => trim(t.block, rows)));
});

/** The newest hour is published about an hour after it ends: no hour newer than the last full hour before now is expected. */
export function expectedUpTo(b: number, now: number): number {
  return Math.min(b, Math.floor(now / HOUR_MS) * HOUR_MS - HOUR_MS);
}

/** The hours that ended in (a, b] as epoch ms of their end. */
export function hourEnds(a: number, b: number): number[] {
  const out: number[] = [];
  for (let e = (Math.floor(a / HOUR_MS) + 1) * HOUR_MS; e <= b; e += HOUR_MS) out.push(e);
  return out;
}

function collect(rows: readonly (readonly Stored[])[], stoffen: readonly string[], a: number, b: number): Series {
  const out: Series = new Map(stoffen.map((f) => [f, new Map<number, number>()]));
  for (const block of rows) for (const [f, v, e] of block) if (inPeriod(e, a, b)) out.get(f)?.set(e, v);
  return out;
}

interface Stat {
  min: number | null;
  minTijd: number | null;
  max: number | null;
  maxTijd: number | null;
  gem: number | null;
  n: number;
  boven: number;
}

/** Statistics of points sorted by time; a tie keeps the earliest hour. */
export function statOf(points: readonly (readonly [number, number])[], above?: number): Stat {
  const s: Stat = { min: null, minTijd: null, max: null, maxTijd: null, gem: null, n: points.length, boven: 0 };
  let sum = 0;
  for (const [e, v] of points) {
    sum += v;
    if (s.min === null || v < s.min) [s.min, s.minTijd] = [v, e];
    if (s.max === null || v > s.max) [s.max, s.maxTijd] = [v, e];
    if (above !== undefined && v > above) s.boven++;
  }
  if (points.length > 0) s.gem = sum / points.length;
  return s;
}

/** Means are rounded to one decimal; the index is a whole number. */
function mean(f: string, v: number | null): number | null {
  if (v === null) return null;
  return f === "LKI" ? Math.round(v) : round(v, 1);
}

function sorted(points: ReadonlyMap<number, number>): [number, number][] {
  return [...points].sort((x, y) => x[0] - y[0]);
}

export function hourlyRows(ends: readonly number[], series: Series, stoffen: readonly string[], iso: (ms: number) => string): object[] {
  return ends.map((e) => {
    const row: Record<string, string | number | null> = { tijd: iso(e) };
    for (const f of stoffen) row[f] = series.get(f)?.get(e) ?? null;
    return row;
  });
}

/** Expected hours per Amsterdam day (23, 24 or 25 on a whole day; fewer on the edges of the period), in day order. */
export function expectedPerDay(ends: readonly number[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const e of ends) {
    const d = localDay(e - HOUR_MS);
    out.set(d, (out.get(d) ?? 0) + 1);
  }
  return out;
}

/**
 * One row per stof and day (long form: 31 days × 6 stoffen stays 186 uniform rows, where a wide table would have 25 columns).
 * `ends` are all hours of the period, `expected` those not still unpublished. The days come from `ends`, kept when they
 * have an expected hour or a value (a day whose only hour is the newest, already published one still gets its row).
 * `n` counts every value of the day, so it can pass `verwacht` by that one newest hour.
 */
export function dailyRows(ends: readonly number[], expectedEnds: readonly number[], series: Series, stoffen: readonly string[]): object[] {
  const expected = expectedPerDay(expectedEnds);
  const valued = new Set<string>();
  for (const points of series.values()) for (const e of points.keys()) valued.add(localDay(e - HOUR_MS));
  const days = [...expectedPerDay(ends).keys()].filter((d) => expected.has(d) || valued.has(d));
  const rows: object[] = [];
  for (const f of stoffen) {
    const byDay = new Map<string, [number, number][]>();
    for (const p of sorted(series.get(f) ?? new Map())) {
      const d = localDay(p[0] - HOUR_MS);
      const day = byDay.get(d);
      if (day) day.push(p);
      else byDay.set(d, [p]);
    }
    for (const dag of days) {
      const s = statOf(byDay.get(dag) ?? []);
      rows.push({ stof: f, dag, min: s.min, gem: mean(f, s.gem), max: s.max, n: s.n, verwacht: expected.get(dag) ?? 0 });
    }
  }
  return rows;
}

/** `n` counts every value of the period; `ontbrekend` only the expected hours (`expected`) without one. */
export function summaryRows(expected: readonly number[], series: Series, stoffen: readonly string[], iso: (ms: number) => string, above?: number): object[] {
  return stoffen.map((f) => {
    const s = statOf(sorted(series.get(f) ?? new Map()), above);
    return {
      stof: f,
      min: s.min,
      minTijd: s.minTijd === null ? null : iso(s.minTijd),
      max: s.max,
      maxTijd: s.maxTijd === null ? null : iso(s.maxTijd),
      gem: mean(f, s.gem),
      n: s.n,
      ontbrekend: expected.filter((e) => !series.get(f)?.has(e)).length,
      ...(above === undefined ? {} : { uurBoven: s.boven }),
    };
  });
}

function notes(index: StationIndex, c: Chosen, series: Series, hourly: boolean): string[] {
  const out = [...index.notes];
  if (c.missing.length > 0) out.push(`not measured at this station: ${c.missing.join(", ")}`);
  if (c.stoffen.some((f) => componentInfo(f)?.indicatief)) out.push("FN and BCWB are indicative values without a unit");
  if ([...series.values()].every((m) => m.size === 0)) out.push("no values in this period (the station may be down, or the newest hour has not arrived yet)");
  if (!hourly) out.push("n = hours with a value, verwacht = hours in that local day (23 or 25 on a clock-change day, fewer on the edge of the period; the newest hour is not expected yet, so n can exceed verwacht by 1)");
  return out;
}

const TIME_NOTE = `${TIME_END_NOTE} dag = the local day the hour started in. Negative values are real (measurement uncertainty).`;

function describe(station: Station, afstandKm: number | undefined) {
  return { nummer: station.nummer, naam: station.naam, gemeente: station.gemeente, type: station.type, lat: station.lat, lon: station.lon, ...(afstandKm === undefined ? {} : { afstandKm }) };
}

export const seriesRun = Effect.fn("lucht.series")(function* (i: SeriesInput): Effect.fn.Return<object, SeriesErrors, SeriesServices> {
  const now = yield* Clock.currentTimeMillis;
  const [a, b] = yield* fromPure(() => periodMs(i.van, i.tot, now, MAX_DAYS));
  const asked = yield* fromPure(() => parseStoffen(i.stoffen));
  const index = yield* loadStations();
  const { station, afstandKm, bij } = yield* pickStation(index, i, asked);
  const chosen = yield* fromPure(() => chooseStoffen(station, asked));
  // one threshold has one unit: it cannot apply to NO2 (µg/m³) and the LKI (index) alike
  if (i.boven !== undefined && chosen.stoffen.length > 1) return yield* inputError(`boven applies to one stof, not ${chosen.stoffen.length} (${chosen.stoffen.join(", ")})`, "ask one stof per call when using boven");
  // nothing newer than now exists; the answer says up to where it covers
  const upTo = Math.min(b, now);
  const tasks = planTasks(weekBlocks(a, upTo), chosen);
  const rows = yield* Effect.forEach(tasks, (t) => fetchBlock(station.nummer, t, now), { concurrency: BLOCK_CONCURRENCY });
  const series = collect(rows, chosen.stoffen, a, upTo);
  const ends = hourEnds(a, upTo);
  const expected = hourEnds(a, expectedUpTo(b, now));
  const iso = amsterdamFormatter();
  const hourly = upTo - a <= HOURLY_MAX_MS;
  const extra = notes(index, chosen, series, hourly);
  const stats = i.samenvatting || i.boven !== undefined;
  return {
    ...(bij ? { bij } : {}),
    station: describe(station, afstandKm),
    periode: { van: iso(a), tot: iso(upTo) },
    eenheden: Object.fromEntries(chosen.stoffen.map((f) => [f, componentInfo(f)?.eenheid ?? null])),
    ...(hourly ? { uren: hourlyRows(ends, series, chosen.stoffen, iso) } : { dagen: dailyRows(ends, expected, series, chosen.stoffen) }),
    ...(stats ? { samenvatting: summaryRows(expected, series, chosen.stoffen, iso, i.boven) } : {}),
    tijdNotitie: TIME_NOTE,
    ongevalideerd: UNVALIDATED,
    ...(chosen.lki ? { lkiNotitie: LKI_NOTE } : {}),
    ...(extra.length > 0 ? { notities: extra } : {}),
    bron: `https://api.luchtmeetnet.nl/open_api/stations/${station.nummer}`,
    bronvermelding: ATTRIBUTION,
  };
});

export const seriesTool = defineTool({
  name: "lucht_series",
  title: "Air quality series at a station (Luchtmeetnet)",
  description:
    "One station's hourly values (µg/m³) and/or the LKI over up to 31 days; more than 2 days come as daily min/gem/max per stof. " +
    "samenvatting and boven (count of hours above a threshold) give statistics. Unvalidated data; older or validated data: data.rivm.nl. " +
    "Latest values only: lucht_now.",
  parameters: Schema.Struct({
    station: optStr("Station number or name, e.g. NL10636 or Vondelpark; find them with lucht_stations. Give this or bij.", { min: 1, trim: true }),
    bij: optStr("Place, address, postcode or coordinate: uses the nearest station that measures the first stof. Instead of station.", { min: 1, trim: true }),
    stoffen: optStrList("Up to 6 of NO2, PM10, PM25, O3, NO, SO2, CO, … or LKI. Default: the station's NO2, PM10, PM25, O3.", { min: 1, max: 6, item: { min: 1, trim: true } }),
    van: optStr("Start, local: YYYY-MM-DD or YYYY-MM-DDTHH:MM (default 24 h before tot).", WHEN),
    tot: optStr("End, local; a plain date includes that day (default now). At most 31 days after van.", WHEN),
    samenvatting: boolDefault("Add per stof min, max (with time), mean, hours present and missing.", false),
    boven: optNum("Threshold in the stof's unit (one stof only): add the number of hours above it (implies samenvatting)."),
  }),
  readOnly: true,
  positional: ["station"],
  handler(input) {
    return seriesRun(input);
  },
});
