/** rws_water_now and rws_water_series: resolve names, POST, shape. */
import { Clock, Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { fromPure, inputError, type SourceUnavailable, type ToolInputError, type UpstreamError } from "../../core/errors.ts";
import { Upstream } from "../../core/http/upstream.ts";
import type { Memo } from "../../core/memo.ts";
import { amsterdamFormatter, amsterdamIso } from "../../lib/dates.ts";
import { resolveLocation, type RwsLocation, spelled, type Wanted } from "./catalog.ts";
import { catalog, ddapiQuery } from "./ddapi.ts";
import { compactSeries, type CompactSeries, type Distinguishing, hasData, type PlainSeries, plainSeries, tellApart } from "./compact.ts";
import { wallMs } from "../shared/wall.ts";
import { ddapiFailure, latestRows, type NowRow } from "./observations.ts";
import { ddapiTime, DIRECTION_NOTE, isDirection, type Quarter, quarterChunks, seriesBounds, shapeSeries, type Soort } from "./series.ts";
import { addChunk, coverageNotes, finishSummary, MAX_SUMMARY_DAYS, newSummary, type Thresholds } from "./summary.ts";

/** The DD-API water data, as the Rijkswaterstaat open data portal describes it (checked 2026-12-20). */
export const WATER_URL = "https://rijkswaterstaatdata.nl/onze-data/waterdata/";

type WaterError = ToolInputError | UpstreamError | SourceUnavailable;

export function aquo(w: Wanted): { Compartiment: { Code: string }; Grootheid: { Code: string } } {
  return { Compartiment: { Code: w.compartiment }, Grootheid: { Code: w.grootheid } };
}

/** Location names → locations that measure `asked`; `want` is `asked` as the catalogue spells it, to send upstream. */
export const resolveAll = Effect.fn("rws.resolveAll")(function* (names: readonly string[], asked: Wanted): Effect.fn.Return<{ locs: RwsLocation[]; want: Wanted }, WaterError, Upstream | Memo | Cache> {
  const ix = yield* catalog();
  const want = spelled(ix, asked);
  return { want, locs: yield* fromPure(() => names.map((n) => resolveLocation(ix, n, want))) };
});

/** What a DD-API answer with `Succesvol: false` is: about the request (no data, unknown combination). */
function noObservations(fail: string): ToolInputError {
  return inputError("the DD-API returned no observations", `${fail}. Check the location's grootheden with rws_locations, or another period.`);
}

export function checked(raw: unknown): unknown {
  const fail = ddapiFailure(raw);
  if (fail) throw noObservations(fail);
  return raw;
}

/** Locations asked for that came back without a recent value: said, never silently left out. */
function missingNote(locs: readonly RwsLocation[], rows: readonly { locatie: string }[]): string[] {
  const seen = new Set(rows.map((r) => r.locatie));
  const missing = locs.filter((l) => !seen.has(l.code)).map((l) => l.code);
  return missing.length > 0 ? [`No recent ${missing.length === 1 ? "value" : "values"} for: ${missing.join(", ")}.`] : [];
}

/** A "latest" value can be a station's last one before it went quiet. A forecast lies ahead, so never counts. */
const OLD_HOURS = 3;

function hoursOld(r: NowRow, nowMs: number): number {
  return Math.floor((nowMs - Date.parse(r.tijd)) / 3_600_000);
}

function seriesKey(r: NowRow): string {
  return `${r.locatie} ${r.grootheid} ${r.procestype}`;
}

/** The location + grootheid pairs whose rows differ in hoedanigheid (NAP, MSL): there the name needs it. */
function mixed(rows: readonly NowRow[]): Set<string> {
  const first = new Map<string, string | null>();
  const out = new Set<string>();
  for (const r of rows) {
    const k = `${r.locatie} ${r.grootheid}`;
    const seen = first.get(k);
    if (seen === undefined) first.set(k, r.hoedanigheid);
    else if (seen !== r.hoedanigheid) out.add(k);
  }
  return out;
}

function oldNotes(rows: readonly NowRow[], nowMs: number): string[] {
  // one current row (another hoedanigheid or unit) answers the question for its kind
  const current = new Set(rows.filter((r) => hoursOld(r, nowMs) < OLD_HOURS).map(seriesKey));
  const differ = mixed(rows);
  const old = rows.flatMap((r) => {
    if (current.has(seriesKey(r))) return [];
    const how = differ.has(`${r.locatie} ${r.grootheid}`) && r.hoedanigheid ? ` ${r.hoedanigheid}` : "";
    return [`${seriesKey(r)}${how} is ${hoursOld(r, nowMs)} hours old`];
  });
  return old.length > 0 ? [`Not current: ${[...new Set(old)].join(", ")}.`] : [];
}

export const waterNow = Effect.fn("rws.waterNow")(function* (i: { locaties: readonly string[]; grootheid: string; compartiment: string }): Effect.fn.Return<object, WaterError, Upstream | Memo | Cache> {
  const { locs, want } = yield* resolveAll(i.locaties, { grootheid: i.grootheid, compartiment: i.compartiment });
  // sorted: the same set in another order is one request, one stored answer and one row order
  const codes = locs.map((l) => l.code).sort();
  const body = { LocatieLijst: codes.map((Code) => ({ Code })), AquoPlusWaarnemingMetadataLijst: [{ AquoMetadata: aquo(want) }] };
  const key = `latest:${JSON.stringify(body)}`;
  const raw = yield* ddapiQuery("/ONLINEWAARNEMINGENSERVICES/OphalenLaatsteWaarnemingen", body, 30_000, { key, ttlSeconds: 300, staleSeconds: 3_600 });
  const rows = latestRows(yield* fromPure(() => checked(raw)));
  const lets = [...missingNote(locs, rows), ...oldNotes(rows, yield* Clock.currentTimeMillis)];
  return { bron: "Rijkswaterstaat WaterWebservices (DD-API)", url: WATER_URL, waarnemingen: rows, ...(lets.length > 0 ? { let: lets } : {}) };
});

function oneSeries(w: PlainSeries & Distinguishing, direction: boolean): object {
  const iso = amsterdamFormatter();
  const punten = w.points.map((p) => ({ tijd: iso(p.ms), waarde: p.v }));
  const { parameter, eenheid, meetapparaat } = w;
  return { procestype: w.procestype, hoedanigheid: w.hoedanigheid, ...(parameter ? { parameter } : {}), ...(eenheid ? { eenheid } : {}), ...(meetapparaat ? { meetapparaat } : {}), ...shapeSeries(punten, direction) };
}

interface SeriesInput {
  locatie: string;
  grootheid: string;
  compartiment: string;
  soort: Soort;
  van?: string;
  tot?: string;
  samenvatting?: boolean;
  boven?: number;
  onder?: number;
}

function seriesBody(code: string, want: Wanted, soort: Soort, van: string, tot: string): object {
  return { Locatie: { Code: code }, AquoPlusWaarnemingMetadata: { AquoMetadata: { ...aquo(want), ProcesType: soort } }, Periode: { Begindatumtijd: van, Einddatumtijd: tot } };
}

const DAY_MS = 86_400_000;
const STEP_MS = 600_000;
/** A period over this many days comes as quarter chunks; a shorter one is fetched as asked (a short request must not download a quarter). */
const EXACT_DAYS = 31;
const SHORT_TTL_S = 600;
/** Measurements can still arrive this long after their time. */
const LATE_MS = 2 * DAY_MS;
/** A past period is not final (see seriesTtl: unchecked values are replaced by checked ones later): no longer than 30 days. */
const PAST_TTL_S = 30 * 86_400;

/**
 * `tot` is exclusive (van D, tot D+1 is one day), but the default measured period ends at the current 10-minute step:
 * its point at that moment is the newest there is, so it stays.
 */
function shownEnd(i: SeriesInput, b: number): number {
  return i.van === undefined && i.tot === undefined ? b + 1 : b;
}

/**
 * How long a stored answer for a period ending at `end` stands. A period that ended more than 48 hours ago keeps its
 * values for 30 days; a more recent one still gets late measurements, so it stands 10 minutes. Even the old one is not
 * final: checked values replace unchecked ones later (observed 2026-12-20: values 10 days old come back with
 * `Statuswaarde: "Ongecontroleerd"`, values from January 2024 with `"Gecontroleerd"`), which is why it is no longer
 * than 30 days. A forecast is revised all the time, so it is always short, past or not.
 */
function seriesTtl(soort: Soort, end: number, nowMs: number): number {
  return soort !== "verwachting" && end < nowMs - LATE_MS ? PAST_TTL_S : SHORT_TTL_S;
}

/**
 * One OphalenWaarnemingen POST, stored as its compact value under `key` (`series2:` for the exact period, `chunk:` for
 * a quarter). An answer without data is returned but not stored.
 */
const fetchCompact = Effect.fn("rws.fetchCompact")(function* (key: string, ttlSeconds: number, code: string, want: Wanted, soort: Soort, van: string, tot: string): Effect.fn.Return<CompactSeries, WaterError, Upstream | Cache> {
  const fetch = Effect.map(ddapiQuery("/ONLINEWAARNEMINGENSERVICES/OphalenWaarnemingen", seriesBody(code, want, soort, van, tot), 60_000, undefined), compactSeries);
  return yield* (yield* Cache).cached({ source: "rws", key, ttlSeconds, valid: hasData }, fetch);
});

function keyOf(prefix: string, code: string, want: Wanted, soort: Soort, van: string, tot: string): string {
  return `${prefix}:${JSON.stringify(seriesBody(code, want, soort, van, tot))}`;
}

const exactSeries = Effect.fn("rws.exactSeries")(function* (code: string, want: Wanted, soort: Soort, a: number, b: number, nowMs: number): Effect.fn.Return<CompactSeries, WaterError, Upstream | Cache> {
  const [van, tot] = [ddapiTime(a), ddapiTime(b)];
  return yield* fetchCompact(keyOf("series2", code, want, soort, van, tot), seriesTtl(soort, b, nowMs), code, want, soort, van, tot);
});

/**
 * A whole calendar quarter, so the next call over any period inside it finds it stored. The quarter that holds now is
 * measured only up to now (the DD-API has nothing later, and a future end must not read as missing values); it is
 * stored for 10 minutes under the quarter's own key.
 */
const quarterSeries = Effect.fn("rws.quarterSeries")(function* (code: string, want: Wanted, soort: Soort, q: Quarter, nowMs: number): Effect.fn.Return<CompactSeries, WaterError, Upstream | Cache> {
  const now = Math.floor(nowMs / STEP_MS) * STEP_MS;
  const to = soort === "meting" && q.to > now ? now : q.to;
  const key = keyOf("chunk", code, want, soort, ddapiTime(q.from), ddapiTime(q.to));
  return yield* fetchCompact(key, seriesTtl(soort, q.to, nowMs), code, want, soort, ddapiTime(q.from), ddapiTime(to));
});

/**
 * The quarters of a period, two requests at a time (the DD-API's step is 2 a second anyway). Peak memory: two raw
 * answers (4-9 MB of JSON each, more for Lobith Q) at once, each compacted right after it is parsed; only the compact
 * values (about 160 KB per quarter) are kept.
 */
const quarterSeriesAll = Effect.fn("rws.quarterSeriesAll")(function* (code: string, want: Wanted, soort: Soort, quarters: readonly Quarter[], nowMs: number): Effect.fn.Return<CompactSeries[], WaterError, Upstream | Cache> {
  return yield* Effect.forEach(quarters, (q) => quarterSeries(code, want, soort, q, nowMs), { concurrency: 2 });
});

function thresholds(i: SeriesInput): Thresholds {
  const t: Thresholds = {};
  if (i.boven !== undefined) t.boven = i.boven;
  if (i.onder !== undefined) t.onder = i.onder;
  return t;
}

function directionNotes(grootheid: string): string[] {
  return isDirection(grootheid) ? [DIRECTION_NOTE] : [];
}

function emptyNote(empty: readonly [number, number][]): string[] {
  return empty.length > 0 ? [`No data from ${empty.map(([a, b]) => `${amsterdamIso(a)} to ${amsterdamIso(b)}`).join(", ")}.`] : [];
}

/** Measured values end now: a `tot` in the future is cut to the last whole 10 minutes. */
function clampToNow(soort: Soort, a: number, b: number, nowMs: number): { b: number; notes: string[] } {
  const now = Math.floor(nowMs / 600_000) * 600_000;
  if (soort !== "meting" || b <= now) return { b, notes: [] };
  if (a >= now) throw inputError("van is in the future", "Measured values (soort meting) end now: give an earlier van, or soort verwachting.");
  return { b: now, notes: [`tot is in the future: measured values up to now (${amsterdamIso(now)}).`] };
}

/**
 * Summary mode: the period as calendar quarters (stored, so a second summary over the same period with other
 * thresholds makes no request), each reduced into the running state. A quarter without data (204) is missing data;
 * one that fails fails the call, since a maximum over part of the year would be a wrong answer.
 */
const waterSummary = Effect.fn("rws.waterSummary")(function* (i: SeriesInput, loc: RwsLocation, a: number, end: number, nowMs: number): Effect.fn.Return<object, WaterError, Upstream | Cache> {
  const want = { grootheid: i.grootheid, compartiment: i.compartiment };
  const { b, notes } = yield* fromPure(() => clampToNow(i.soort, a, end, nowMs));
  const quarters = quarterChunks(a, b);
  const chunks = yield* quarterSeriesAll(loc.code, want, i.soort, quarters, nowMs);
  const state = newSummary(thresholds(i), isDirection(i.grootheid));
  const empty: [number, number][] = [];
  let eenheid = "";
  chunks.forEach((c, n) => {
    // the quarter's own span, cut to the period: half-open, so a point both neighbours hold is counted once
    const from = Math.max(a, quarters[n]?.from ?? a);
    const to = Math.min(b, quarters[n]?.to ?? b);
    if (c.fail !== undefined) empty.push([from, to]);
    else {
      eenheid ||= c.eenheid;
      addChunk(state, c.entries, from, to);
    }
  });
  if (state.series.size === 0) return yield* noObservations("No data for this location, grootheid and period");
  const series = finishSummary(state, b);
  const lets = [...notes, ...directionNotes(i.grootheid), ...emptyNote(empty), ...coverageNotes(series, a, b)];
  return { locatie: loc.code, naam: loc.naam, grootheid: i.grootheid, eenheid, van: ddapiTime(a), tot: ddapiTime(b), series, ...(lets.length > 0 ? { let: lets } : {}), url: WATER_URL };
});

function isSummary(i: SeriesInput): boolean {
  return i.samenvatting === true || i.boven !== undefined || i.onder !== undefined;
}

/** Measured values end now: a quarter that starts at or after now has nothing to ask for (the DD-API refuses start > end). */
function reachable(quarters: Quarter[], soort: Soort, nowMs: number): Quarter[] {
  const now = Math.floor(nowMs / STEP_MS) * STEP_MS;
  return soort === "meting" ? quarters.filter((q) => q.from < now) : quarters;
}

/** The answers a plain series is made of: the exact period, or quarters for a period over 31 days. */
const plainChunks = Effect.fn("rws.plainChunks")(function* (loc: RwsLocation, want: Wanted, soort: Soort, a: number, b: number, nowMs: number): Effect.fn.Return<{ chunks: CompactSeries[]; empty: [number, number][] }, WaterError, Upstream | Cache> {
  if (wallMs(b) - wallMs(a) <= EXACT_DAYS * DAY_MS) return { chunks: [yield* exactSeries(loc.code, want, soort, a, b, nowMs)], empty: [] };
  const quarters = reachable(quarterChunks(a, b), soort, nowMs);
  const all = yield* quarterSeriesAll(loc.code, want, soort, quarters, nowMs);
  const empty = all.flatMap((c, n): [number, number][] => (c.fail === undefined ? [] : [[Math.max(a, quarters[n]?.from ?? a), Math.min(b, quarters[n]?.to ?? b)]]));
  return { chunks: all, empty };
});

export const waterSeries = Effect.fn("rws.waterSeries")(function* (asked: SeriesInput): Effect.fn.Return<object, WaterError, Upstream | Memo | Cache> {
  const nowMs = yield* Clock.currentTimeMillis;
  const summary = isSummary(asked);
  const [a, b] = yield* fromPure(() => seriesBounds(asked.soort, asked.van, asked.tot, new Date(nowMs), summary ? MAX_SUMMARY_DAYS : undefined));
  const { locs: [loc], want } = yield* resolveAll([asked.locatie], { grootheid: asked.grootheid, compartiment: asked.compartiment });
  if (!loc) return yield* inputError(`no location '${asked.locatie}'`, "Find the code with rws_locations.");
  const i = { ...asked, grootheid: want.grootheid };
  if (summary) return yield* waterSummary(i, loc, a, b, nowMs);
  const { chunks, empty } = yield* plainChunks(loc, want, i.soort, a, b, nowMs);
  const found = chunks.filter((c) => c.fail === undefined);
  const first = found[0];
  if (!first) return yield* noObservations(chunks[0]?.fail ?? "the DD-API found no data");
  const lets = [...directionNotes(i.grootheid), ...emptyNote(empty)];
  return { locatie: loc.code, naam: loc.naam, grootheid: i.grootheid, eenheid: first.eenheid, van: ddapiTime(a), tot: ddapiTime(b), series: tellApart(plainSeries(found, a, shownEnd(i, b)), (w) => `${w.procestype}|${w.hoedanigheid}`, (w) => w.extra).map((w) => oneSeries(w, isDirection(i.grootheid))), ...(lets.length > 0 ? { let: lets } : {}), url: WATER_URL };
});
