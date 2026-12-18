/** rws_water_now and rws_water_series: resolve names, POST, shape. */
import { Clock, Effect } from "effect";
import { fromPure, inputError, type SourceUnavailable, type ToolInputError, type UpstreamError } from "../../core/errors.ts";
import { Upstream } from "../../core/http/upstream.ts";
import type { Memo } from "../../core/memo.ts";
import { amsterdamIso } from "../../lib/dates.ts";
import { resolveLocation, type RwsLocation, type Wanted } from "./catalog.ts";
import { catalog, ddapiQuery } from "./ddapi.ts";
import { ddapiFailure, latestRows, type RawWaarneming, waarde, waarnemingen } from "./observations.ts";
import { ddapiTime, seriesBounds, shapeSeries, type Soort } from "./series.ts";
import { addChunk, coverageNotes, finishSummary, MAX_SUMMARY_DAYS, newSummary, summaryChunks, type Thresholds } from "./summary.ts";

type WaterError = ToolInputError | UpstreamError | SourceUnavailable;

export function aquo(w: Wanted): { Compartiment: { Code: string }; Grootheid: { Code: string } } {
  return { Compartiment: { Code: w.compartiment }, Grootheid: { Code: w.grootheid } };
}

export const resolveAll = Effect.fn("rws.resolveAll")(function* (names: readonly string[], want: Wanted): Effect.fn.Return<RwsLocation[], WaterError, Upstream | Memo> {
  const ix = yield* catalog();
  return yield* fromPure(() => names.map((n) => resolveLocation(ix, n, want)));
});

/** A DD-API answer with `Succesvol: false` is about the request (no data, unknown combination). */
export function checked(raw: unknown): unknown {
  const fail = ddapiFailure(raw);
  if (fail) throw inputError("the DD-API returned no observations", `${fail}. Check the location's grootheden with rws_locations, or another period.`);
  return raw;
}

/** Locations asked for that came back without a recent value: said, never silently left out. */
function missingNote(locs: readonly RwsLocation[], rows: readonly { locatie: string }[]): object {
  const seen = new Set(rows.map((r) => r.locatie));
  const missing = locs.filter((l) => !seen.has(l.code)).map((l) => l.code);
  return missing.length > 0 ? { let: [`No recent ${missing.length === 1 ? "value" : "values"} for: ${missing.join(", ")}.`] } : {};
}

export const waterNow = Effect.fn("rws.waterNow")(function* (i: { locaties: readonly string[]; grootheid: string; compartiment: string }): Effect.fn.Return<object, WaterError, Upstream | Memo> {
  const want = { grootheid: i.grootheid, compartiment: i.compartiment };
  const locs = yield* resolveAll(i.locaties, want);
  const body = { LocatieLijst: locs.map((l) => ({ Code: l.code })), AquoPlusWaarnemingMetadataLijst: [{ AquoMetadata: aquo(want) }] };
  const raw = yield* ddapiQuery("/ONLINEWAARNEMINGENSERVICES/OphalenLaatsteWaarnemingen", body, 30_000, { key: `latest:${JSON.stringify(body)}`, ttlSeconds: 300, staleSeconds: 3_600 });
  const rows = latestRows(yield* fromPure(() => checked(raw)));
  return { bron: "Rijkswaterstaat WaterWebservices (DD-API)", waarnemingen: rows, ...missingNote(locs, rows) };
});

function oneSeries(w: RawWaarneming): object {
  const punten = (w.MetingenLijst ?? []).flatMap((m) => {
    const ms = Date.parse(m.Tijdstip ?? "");
    return Number.isNaN(ms) ? [] : [{ tijd: amsterdamIso(ms), waarde: waarde(m) }];
  });
  return { procestype: w.AquoMetadata?.ProcesType ?? "", hoedanigheid: w.AquoMetadata?.Hoedanigheid?.Code ?? null, ...shapeSeries(punten) };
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

/**
 * One OphalenWaarnemingen POST. Plain series are cached; summary pieces are not: a year of Lobith Q is ~24 MB of text,
 * so two summaries would fill the 50 MB rws cache and evict the location catalog.
 */
const fetchSeries = Effect.fn("rws.fetchSeries")(function* (code: string, want: Wanted, soort: Soort, van: string, tot: string, cached: boolean): Effect.fn.Return<unknown, WaterError, Upstream> {
  const body = seriesBody(code, want, soort, van, tot);
  const cache = cached ? { key: `series:${JSON.stringify(body)}`, ttlSeconds: soort === "meting" ? 600 : 1_800 } : undefined;
  return yield* ddapiQuery("/ONLINEWAARNEMINGENSERVICES/OphalenWaarnemingen", body, 60_000, cache);
});

function thresholds(i: SeriesInput): Thresholds {
  const t: Thresholds = {};
  if (i.boven !== undefined) t.boven = i.boven;
  if (i.onder !== undefined) t.onder = i.onder;
  return t;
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
 * Summary mode: the period in pieces of at most 93 days, one after the other, each reduced before the next is
 * fetched (a year of 10-minute values is ~16 MB of JSON; never all of it in memory). A piece without data (204) is
 * missing data; a piece that fails fails the call, since a maximum over part of the year would be a wrong answer.
 */
const waterSummary = Effect.fn("rws.waterSummary")(function* (i: SeriesInput, loc: RwsLocation, a: number, end: number, nowMs: number): Effect.fn.Return<object, WaterError, Upstream> {
  const want = { grootheid: i.grootheid, compartiment: i.compartiment };
  const { b, notes } = yield* fromPure(() => clampToNow(i.soort, a, end, nowMs));
  const state = newSummary(thresholds(i));
  const empty: [number, number][] = [];
  let eenheid = "";
  // sequential on purpose: each piece is reduced and dropped before the next arrives
  for (const [from, to] of summaryChunks(a, b)) {
    const raw = yield* fetchSeries(loc.code, want, i.soort, ddapiTime(from), ddapiTime(to), false);
    if (ddapiFailure(raw)) {
      empty.push([from, to]);
      continue;
    }
    const list = waarnemingen(raw);
    eenheid ||= list[0]?.AquoMetadata?.Eenheid?.Code ?? "";
    addChunk(state, list, from, to);
  }
  if (state.series.size === 0) return yield* inputError("the DD-API returned no observations", "No data for this location, grootheid and period. Check the location's grootheden with rws_locations, or another period.");
  const series = finishSummary(state, b);
  const lets = [...notes, ...emptyNote(empty), ...coverageNotes(series, a, b)];
  return { locatie: loc.code, naam: loc.naam, grootheid: i.grootheid, eenheid, van: ddapiTime(a), tot: ddapiTime(b), series, ...(lets.length > 0 ? { let: lets } : {}) };
});

function isSummary(i: SeriesInput): boolean {
  return i.samenvatting === true || i.boven !== undefined || i.onder !== undefined;
}

export const waterSeries = Effect.fn("rws.waterSeries")(function* (i: SeriesInput): Effect.fn.Return<object, WaterError, Upstream | Memo> {
  const want = { grootheid: i.grootheid, compartiment: i.compartiment };
  const now = new Date(yield* Clock.currentTimeMillis);
  const summary = isSummary(i);
  const [a, b] = yield* fromPure(() => seriesBounds(i.soort, i.van, i.tot, now, summary ? MAX_SUMMARY_DAYS : undefined));
  const [loc] = yield* resolveAll([i.locatie], want);
  if (!loc) return yield* inputError(`no location '${i.locatie}'`, "Find the code with rws_locations.");
  if (summary) return yield* waterSummary(i, loc, a, b, now.getTime());
  const period = { van: ddapiTime(a), tot: ddapiTime(b) };
  const raw = yield* fetchSeries(loc.code, want, i.soort, period.van, period.tot, true);
  const list = waarnemingen(yield* fromPure(() => checked(raw)));
  const eenheid = list[0]?.AquoMetadata?.Eenheid?.Code ?? "";
  return { locatie: loc.code, naam: loc.naam, grootheid: i.grootheid, eenheid, van: period.van, tot: period.tot, series: list.map(oneSeries) };
});
