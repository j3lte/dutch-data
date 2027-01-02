/**
 * The pipeline of knmi_daily and knmi_hourly: validate, resolve period and variables, pick the stations, fetch once,
 * shape the rows. The two tools differ only in their `Spec` (request, time key, row cap). A refusal of a period that is
 * too long ends with a link to KNMI's own CSV of it (own-csv.ts).
 */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { fromPure, inputError, type SourceUnavailable, type ToolInputError, type UpstreamError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { boundRows } from "../../lib/output.ts";
import { approximate } from "../shared/pdok.ts";
import { knmiToday } from "./client.ts";
import type { CsvRow } from "./csv.ts";
import { fileHint } from "./own-csv.ts";
import { capDays, clampPeriod, latestDay, resolvePeriod, type Clamped, type Period, type PeriodKind } from "./period.ts";
import { checkChoice, chooseStations, stationCount, variablesGiven, type Chosen, type Fetcher, type PlaceCall, type StationArgs } from "./select.ts";
import { buildNotes, shapeRows, type Shaped } from "./shape.ts";
import { dueOf, hasCertain, silentError, silentNotes, spanOf } from "./silent.ts";
import { fetchStations } from "./stations.ts";
import { expandVars, legend, requiredGroups, type Kind } from "./vars.ts";

/** Byte cap of the rows of one result (the row caps keep a normal result well below it). */
const MAX_ROW_BYTES = 120_000;
/** Bytes of a row's fixed part (`{"station":260,"datum":"2026-01-01"` / with the longer `tijd`) and of one value (`,"TG":12.3`). */
const ROW_FIXED_BYTES: Readonly<Record<"daily" | "hourly", number>> = { daily: 40, hourly: 66 };
const VALUE_BYTES = 12;

/** Throws ToolInputError when `rows` rows of these codes would exceed the byte cap: the check runs before any data request. */
export function checkBytes(kind: "daily" | "hourly", rows: number, codes: readonly string[], hint: string): void {
  const est = rows * (ROW_FIXED_BYTES[kind] + codes.length * VALUE_BYTES);
  if (est > MAX_ROW_BYTES) throw inputError(`about ${Math.round(est / 1000)} kB of rows is more than a call returns (max ${Math.round(MAX_ROW_BYTES / 1000)} kB: rows × variables)`, hint);
}

export interface Spec {
  kind: Kind & PeriodKind;
  timeKey: "datum" | "tijd";
  /** The request for `codes` over the (clamped) period; `days` = the UT days it asks for. */
  fetcher(codes: readonly string[], p: Period): Omit<Fetcher, "due" | "span"> & { days: Period };
  /** CSV row → value of the time key, or null to leave it out; `p` = the local days asked for. */
  when(p: Period): (r: CsvRow) => string | null;
  /** Throws ToolInputError when stations × period (× codes, in bytes) is more than a call may return. */
  cap(stations: number, p: Period, codes: readonly string[]): void;
}

export interface QueryInput extends StationArgs {
  variabelen?: readonly string[] | undefined;
  van?: string | undefined;
  tot?: string | undefined;
}

type Fail = ToolInputError | UpstreamError | SourceUnavailable;

function fetcherOf(spec: Spec, codes: readonly string[], p: Period, today: string): Fetcher {
  const request = spec.fetcher(codes, p);
  const groups = requiredGroups(spec.kind, codes);
  return { ...request, span: spanOf(p), due: (station) => dueOf(station, spec.kind, groups, request.days, today) };
}

function placeCall(spec: Spec, a: QueryInput, codes: readonly string[], period: Period, today: string): PlaceCall | null {
  if (a.bij === undefined) return null;
  return { bij: a.bij, main: codes[0] ?? "", kind: spec.kind, codes, explicit: variablesGiven(a.variabelen), period, today };
}

interface Assembled {
  chosen: Chosen;
  shaped: Shaped;
}

function shape(spec: Spec, chosen: Chosen, codes: readonly string[], period: Period): Shaped {
  if (!chosen.csv) return { rows: [], trace: false, dropped: 0 };
  return shapeRows(spec.kind, chosen.csv, codes, chosen.stations.map((s) => s.code), spec.timeKey, spec.when(period));
}

function output(spec: Spec, a: Assembled, codes: readonly string[], period: Period, clamp: Clamped, today: string): Record<string, unknown> {
  const cut = boundRows(a.shaped.rows, MAX_ROW_BYTES);
  const silent = silentNotes(a.chosen.silent);
  const rest = buildNotes({ kind: spec.kind, codes, period, clamp, today, shaped: a.shaped, shown: cut.rows.length, truncated: cut.truncated, silent: silent.length > 0 });
  const notes = [...a.chosen.notes, ...silent, ...rest];
  return {
    ...(a.chosen.plaats ? { plaats: a.chosen.plaats, ...approximate(a.chosen) } : {}),
    stations: a.chosen.stations,
    ...(cut.rows.length ? { variabelen: legend(spec.kind, codes) } : {}),
    rijen: cut.rows,
    bron: a.chosen.urls,
    ...(notes.length ? { notities: notes } : {}),
  };
}

/** The refusal of `e`, with what KNMI's own file can still give added behind its hint. */
const refuse = Effect.fn("knmi.refuse")(function* (spec: Spec, input: QueryInput, codes: readonly string[], period: Period, today: string, e: ToolInputError): Effect.fn.Return<never, ToolInputError, Upstream | Cache> {
  const more = yield* fileHint(spec, input, codes, period, today);
  return yield* Effect.fail(more === undefined ? e : inputError(e.message, `${e.hint} ${more}`));
});

/** Throws when the period, its rows or their bytes are more than a call returns. */
function checkLimits(spec: Spec, input: QueryInput, codes: readonly string[], period: Period): void {
  capDays(spec.kind, period);
  spec.cap(stationCount(input), period, codes);
}

export const runQuery = Effect.fn("knmi.query")(function* (spec: Spec, input: QueryInput): Effect.fn.Return<Record<string, unknown>, Fail, Upstream | Cache> {
  yield* fromPure(() => checkChoice(input));
  const today = yield* knmiToday();
  const codes = yield* fromPure(() => expandVars(spec.kind, input.variabelen));
  const period = yield* fromPure(() => resolvePeriod(spec.kind, input.van, input.tot, today));
  yield* fromPure(() => checkLimits(spec, input, codes, period)).pipe(Effect.catchTag("ToolInputError", (e) => refuse(spec, input, codes, period, today, e)));
  const clamp = clampPeriod(period, latestDay(today));
  const all = yield* fetchStations();
  const fetcher = clamp.period ? fetcherOf(spec, codes, clamp.period, today) : null;
  const chosen = yield* chooseStations(all, input, placeCall(spec, input, codes, period, today), fetcher, requiredGroups(spec.kind, codes));
  const shaped = shape(spec, chosen, codes, clamp.period ?? period);
  if (!shaped.rows.length && hasCertain(chosen.silent)) return yield* Effect.fail(silentError(chosen.silent, chosen.urls[0] ?? ""));
  return output(spec, { chosen, shaped }, codes, period, clamp, today);
});
