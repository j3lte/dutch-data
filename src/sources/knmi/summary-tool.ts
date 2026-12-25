/**
 * knmi_summary: aggregates per month, year, season, calendar month or period from daily data. One request per calendar
 * decade for the stations not cached (ten years of one station is ~3 600 rows), two at a time; each station's answer is
 * folded into its compact state and dropped, so 1901-2026 × 5 stations never exists as 230 000 rows.
 *
 * Station choice with `bij` costs no extra request: of the (at most 3) candidates the profile/history table allows, the
 * nearest one with data in at least 90 % of the years wins, else the one with the most. `dekking` in the result then
 * reports the real share of days with a value.
 */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { fromPure, inputError, type SourceUnavailable, type ToolInputError, type UpstreamError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { boundRows } from "../../lib/output.ts";
import { fold } from "../../lib/closest.ts";
import { approximate } from "../shared/pdok.ts";
import { CHUNK_TIMEOUT_MS, DAY_S, dailyUrl, fetchDailyEach, knmiToday } from "./client.ts";
import { checkChoice, stationCount, variablesGiven, type StationArgs } from "./select.ts";
import { RAIN_NOTE } from "./shape.ts";
import { dueOf, hasCertain, missingNotes, missingError, type Missing } from "./silent.ts";
import { clampPeriod, decadeChunks, latestDay, resolvePeriod, type Chunk, type Period } from "./period.ts";
import { fetchStations, leftOutNote, nearbyStations, profileNotes, lackingGroups, nearestEnough, resolveStations, unmeasuredNote, type Ranked, type Station } from "./stations.ts";
import {
  addChunk, bucketCount, codesFor, effectiveEnd, estimateBytes, GROUPS, newState, stationRows, widenPeriod,
  type Ctx, type Group, type Per, type State, type StationRows,
} from "./summary.ts";
import { TRACE_NOTE } from "./vars.ts";

/** Byte cap of the rows of one result: checked on an estimate before any request, and on the rows as a safety net. */
const MAX_ROW_BYTES = 200_000;
const CHUNK_CONCURRENCY = 2;
const OPEN_CHUNK_TTL_S = 3 * 3_600;
const DEFAULT_GROUPS: readonly Group[] = ["temperatuur", "neerslag", "zon"];
const UNITS: Readonly<Record<Group, string>> = { temperatuur: "°C", neerslag: "mm", zon: "h (sq), % (sp)", wind: "m/s" };
/** The day-count thresholds of the groups that have them: what the `...Dagen` columns count. */
const DAY_COUNTS: Readonly<Partial<Record<Group, string>>> = {
  temperatuur: "warmeDagen TX ≥ 20 °C; zomerseDagen TX ≥ 25 °C; tropischeDagen TX ≥ 30 °C; vorstdagen TN < 0 °C; ijsdagen TX < 0 °C; strengeVorstdagen TN < -10 °C",
  neerslag: "natteDagen RH ≥ 1 mm; zeerNatteDagen RH ≥ 10 mm",
};

const HOMOGENEITY_NOTE =
  "Series are not homogenised (station moves, method changes): no trend claims from them. Homogenised temperature series exist for 235, 260, 280, 310, 380: https://www.knmi.nl/nederland-nu/klimatologie/daggegevens";
const CALENDAR_NOTE =
  "kalendermaand: means, sums and day counts are per year over the months without a missing day in their own column; extremes over all data with their date, so fhxMax and fxxMax can rest on fewer years; jaren = months used for TG, RH, SQ, FG (tgJaren, rhJaren, sqJaren, fgJaren where the groups differ).";
const CHUNK_NOTE = "bron: one URL per station over the whole period; the data was fetched in decade chunks of it.";

type Fail = ToolInputError | UpstreamError | SourceUnavailable;

export interface SummaryInput extends StationArgs {
  van: string;
  tot?: string | undefined;
  per?: Per | undefined;
  variabelen?: readonly string[] | undefined;
}

/** The chosen groups, in canonical order; unknown names are refused with the list. */
export function parseGroups(names: readonly string[] | undefined): Group[] {
  const wanted = (names ?? []).map((n) => fold(n.trim())).filter((n) => n !== "");
  if (!wanted.length) return [...DEFAULT_GROUPS];
  const bad = wanted.find((n) => !GROUPS.some((g) => g === n));
  if (bad !== undefined) throw inputError(`unknown variable group "${bad}" for knmi_summary`, `Use ${GROUPS.join(", ")}.`);
  return GROUPS.filter((g) => wanted.includes(g));
}

/** Cache TTL of one chunk: closed ones never change (30 days), the one near today may (3 hours). */
export function chunkTtl(c: Chunk): number {
  return c.closed ? 30 * DAY_S : OPEN_CHUNK_TTL_S;
}

function yearsOverlap(s: Station, p: Period): number {
  const a = Math.max(s.sinds ?? 0, Number(p.van.slice(0, 4)));
  const b = Math.min(s.tot ?? 9999, Number(p.tot.slice(0, 4)));
  return Math.max(0, b - a + 1);
}

/** The candidate `nearestEnough` takes by its years of data in the period (candidates come nearest first). */
export function bestCandidate(cands: readonly Ranked[], p: Period): Ranked | undefined {
  const years = Number(p.tot.slice(0, 4)) - Number(p.van.slice(0, 4)) + 1;
  return nearestEnough(cands, (c) => yearsOverlap(c.station, p) / years);
}

interface Picked {
  stations: { station: Station; afstandKm?: number }[];
  notes: string[];
  plaats?: string;
  /** The place may not be the one asked for. */
  benadering?: true;
}

/** With `bij`, only what was asked for must be measured: no `variabelen` means the temperature alone. */
function placeGroups(input: SummaryInput, groups: readonly Group[]): readonly Group[] {
  return variablesGiven(input.variabelen) ? groups : ["temperatuur"];
}

/** The nearer candidates whose years cover too little of the period, all named. */
function passedOver(nearer: readonly Ranked[]): string[] {
  const list = nearer.map(({ station: s, afstandKm }) => `${s.code} ${s.naam} (${afstandKm} km, sinds ${s.sinds ?? "?"}${s.tot ? `, tot ${s.tot}` : ""})`);
  return list.length ? [`nearer stations skipped, their data covers less of the period: ${list.join("; ")}`] : [];
}

const pickByPlace = Effect.fn("knmi.summaryPlace")(function* (all: readonly Station[], input: SummaryInput & { bij: string }, groups: readonly Group[], p: Period): Effect.fn.Return<Picked, Fail, Upstream | Cache> {
  const near = yield* nearbyStations(all, input.bij, placeGroups(input, groups), p);
  const best = bestCandidate(near.candidates, p) ?? near.first;
  const later = passedOver(near.candidates.slice(0, near.candidates.indexOf(best)));
  const lacking = variablesGiven(input.variabelen) ? [] : unmeasuredNote(best.station, groups);
  return { stations: [{ station: best.station, afstandKm: best.afstandKm }], notes: [...profileNotes(all), ...leftOutNote(near.skipped, best.afstandKm), ...later, ...lacking], plaats: near.place.naam, ...approximate(near.place) };
});

function byNames(all: readonly Station[], names: readonly string[], groups: readonly Group[]): Picked {
  const r = resolveStations(all, names);
  return { stations: r.stations.map((station) => ({ station })), notes: [...r.notes, ...r.stations.flatMap((s) => unmeasuredNote(s, groups, true))] };
}

/** The columns of every group go into each request, so that every choice of `variabelen` shares the cached chunks. */
const ALL_CODES = codesFor(GROUPS);

/** A picked station with the state its chunks are folded into. */
interface Entry {
  station: Station;
  afstandKm?: number;
  state: State;
  /** The chunks without rows that should, or might, have them. */
  missing: Missing[];
}

/**
 * False when the chunk lies wholly outside the station's years: the answer would be a header without rows. One year of
 * margin on both sides, because the history table was probed on two days a year. Unknown history counts as yes.
 */
function mayHaveData(s: Station, c: Chunk): boolean {
  if (s.sinds === null) return true;
  return Number(c.tot.slice(0, 4)) >= s.sinds - 1 && (s.tot === null || Number(c.van.slice(0, 4)) <= s.tot + 1);
}

/**
 * Whether a station should have rows in a chunk, and how sure a missing one is. All groups decide what is expected, not
 * the asked ones: the cached chunk is shared by every choice of `variabelen`. Certain is only what was asked.
 */
function chunkDue(s: Station, asked: readonly Group[], chunk: Chunk, today: string): Missing["due"] | "no" {
  if (dueOf(s, "daily", GROUPS, chunk, today) === "no") return "no";
  return dueOf(s, "daily", asked, chunk, today) === "yes" ? "yes" : "unsure";
}

/** One chunk of the stations that may have data in it. */
const fetchChunk = Effect.fn("knmi.summaryChunk")(function* (entries: readonly Entry[], groups: readonly Group[], chunk: Chunk, today: string): Effect.fn.Return<void, Fail, Upstream | Cache> {
  const codes = codesFor(groups);
  const asked = new Map(entries.filter((e) => mayHaveData(e.station, chunk)).map((e) => [e.station.code, { entry: e, due: chunkDue(e.station, groups, chunk, today) }]));
  const expect = [...asked].flatMap(([code, a]) => (a.due === "no" ? [] : [code]));
  yield* fetchDailyEach([...asked.keys()], ALL_CODES, chunk.van, chunk.tot, { ttlSeconds: chunkTtl(chunk), timeoutMs: CHUNK_TIMEOUT_MS, expect }, (stn, csv) => {
    const { entry, due } = asked.get(stn)!;
    if (!csv.rows.length && due !== "no") entry.missing.push({ span: chunk, due });
    addChunk(entry.state, csv, codes);
  });
});

function fetchAll(entries: readonly Entry[], groups: readonly Group[], chunks: readonly Chunk[], today: string): Effect.Effect<void, Fail, Upstream | Cache> {
  return Effect.forEach(chunks, (chunk) => fetchChunk(entries, groups, chunk, today), { concurrency: CHUNK_CONCURRENCY, discard: true });
}

/**
 * The newest day with a row. "" when a chunk after it is missing: the newest day of an older chunk is then not where
 * the data ends. Not only the last chunk: a closed station's later decades are never asked.
 */
function newestDay(entries: readonly Entry[]): string {
  const newest = entries.reduce((m, e) => (e.state.newest > m ? e.state.newest : m), "");
  const silent = entries.some((e) => e.missing.some((m) => m.span.van > newest));
  return silent ? "" : newest;
}

interface Built {
  rows: Record<string, unknown>[];
  stations: Record<string, unknown>[];
  notes: string[];
}

/** The last data day is named only when the data stops before the period's end (a station closed mid-period). */
function dataSpan(first: string, last: string, end: string): string {
  if (first === "") return "";
  return ` (first data ${first}${last !== "" && last < end ? `, last data ${last}` : ""})`;
}

function leftOutOf(code: number, leftOut: number, first: string, last: string, end: string): string[] {
  if (leftOut === 0) return [];
  return [`station ${code}: ${leftOut} ${leftOut === 1 ? "bucket" : "buckets"} without data left out${dataSpan(first, last, end)}`];
}

/** Periods named one by one in the note on missing days: enough for every calendar month. */
const MAX_PERIODS = 12;

function gapNotes(code: number, gaps: StationRows["gaps"]): string[] {
  if (!gaps) return [];
  const rest = gaps.periods.length - MAX_PERIODS;
  const periods = `${gaps.periods.slice(0, MAX_PERIODS).join(", ")}${rest > 0 ? ` and ${rest} more` : ""}`;
  return [`station ${code}: compleet false where ${gaps.columns.join(", ")} lacks days (${periods}).`];
}

/** The chosen groups a station measures; all of them for a closed station (its profile is empty: unknown). */
function measuredOf(s: Station, groups: readonly Group[]): readonly Group[] {
  const have = groups.filter((g) => !lackingGroups(s, [g]).length);
  return have.length ? have : groups;
}

function build(entries: readonly Entry[], ctx: Ctx): Built {
  const out: Built = { rows: [], stations: [], notes: [] };
  for (const e of entries) {
    const r = stationRows(e.station.code, e.state, { ...ctx, measured: measuredOf(e.station, ctx.groups), missing: e.missing.map((m) => m.span) });
    out.rows.push(...r.rows);
    out.notes.push(...missingNotes(e.station, e.missing, true));
    // with a missing span the first and last day seen say nothing about the station
    out.notes.push(...leftOutOf(e.station.code, r.leftOut, e.missing.length ? "" : e.state.first, e.state.last, ctx.period.tot));
    if (r.fewer) out.notes.push(`station ${e.station.code}: ${r.fewer.join(", ")} rests on other years than jaren in some calendar months.`);
    out.notes.push(...gapNotes(e.station.code, r.gaps));
    out.stations.push({ code: e.station.code, naam: e.station.naam, ...(e.afstandKm === undefined ? {} : { afstandKm: e.afstandKm }), dekking: r.dekking });
  }
  return out;
}

interface NoteIn {
  groups: readonly Group[];
  per: Per;
  asked: Period;
  effective: Period | null;
  latest: string;
  trace: boolean;
  empty: boolean;
  /** A chunk is missing: its own note says why rows are not there. */
  silent: boolean;
  shown: number;
  truncated: boolean;
  lead: readonly string[];
  built: readonly string[];
}

/** What to change when a result is too big: never the `per` already used. */
function smallerHint(per: Per): string {
  const coarser = per === "maand" || per === "seizoen" ? "per jaar or periode, " : per === "jaar" ? "per periode, " : "";
  return `Use ${coarser}fewer stations or variabelen groups, or a shorter span.`;
}

/** `eenheden`: the unit per group, and `dagen` with the thresholds of the day counts of the chosen groups. */
function unitsOf(groups: readonly Group[]): Record<string, string> {
  const days = groups.flatMap((g) => DAY_COUNTS[g] ?? []).join("; ");
  return { ...Object.fromEntries(groups.map((g) => [g, UNITS[g]])), ...(days ? { dagen: days } : {}) };
}

function notesOf(n: NoteIn): string[] {
  const out: (string | null)[] = [...n.lead, HOMOGENEITY_NOTE];
  out.push(n.groups.includes("neerslag") ? RAIN_NOTE : null);
  out.push(n.trace ? TRACE_NOTE : null);
  out.push(n.effective === null ? `No data yet for this period: data tot ${n.latest}.` : n.effective.tot < n.asked.tot ? `data tot ${n.effective.tot}` : null);
  out.push(n.per === "kalendermaand" ? CALENDAR_NOTE : null);
  out.push(...n.built);
  out.push(n.truncated ? `Output cut at ${n.shown} rows: ${smallerHint(n.per)}` : null);
  out.push(n.empty && !n.silent && n.effective !== null ? "No values: a station may not exist (yet or any more) in this period or not measure these groups; knmi_stations shows meet, sinds and tot." : null);
  out.push(n.effective === null ? null : CHUNK_NOTE);
  return out.filter((x): x is string => x !== null);
}

/** Refuses a result whose estimated size is over the cap; runs before any request. */
function checkSize(per: Per, p: Period, groups: readonly Group[], stations: number): void {
  const rows = bucketCount(per, p) * stations;
  const est = estimateBytes(groups, rows);
  if (est > MAX_ROW_BYTES) throw inputError(`about ${Math.round(est / 1000)} kB of rows (${rows} rows) is more than a call returns (max ${Math.round(MAX_ROW_BYTES / 1000)} kB)`, smallerHint(per));
}

export const knmiSummary = Effect.fn("knmi.summary")(function* (input: SummaryInput): Effect.fn.Return<Record<string, unknown>, Fail, Upstream | Cache> {
  yield* fromPure(() => checkChoice(input));
  const today = yield* knmiToday();
  const per = input.per ?? "maand";
  const groups = yield* fromPure(() => parseGroups(input.variabelen));
  const wide = widenPeriod(per, yield* fromPure(() => resolvePeriod("summary", input.van, input.tot, today)));
  const asked = wide.period;
  yield* fromPure(() => checkSize(per, asked, groups, stationCount(input)));
  const all = yield* fetchStations();
  const picked = input.bij === undefined ? yield* fromPure(() => byNames(all, input.stations ?? [], groups)) : yield* pickByPlace(all, { ...input, bij: input.bij }, groups, asked);
  const latest = latestDay(today);
  const clamp = clampPeriod(asked, latest);
  const entries: Entry[] = picked.stations.map((s) => ({ ...s, state: newState(), missing: [] }));
  const chunks = clamp.period ? decadeChunks(clamp.period, today) : [];
  yield* fetchAll(entries, groups, chunks, today);
  const newest = newestDay(entries);
  const effective: Period | null = clamp.period && { van: clamp.period.van, tot: effectiveEnd(clamp.period.tot, newest, today) };
  const built: Built = effective ? build(entries, { per, groups, period: effective }) : { rows: [], notes: [], stations: entries.map((e) => ({ code: e.station.code, naam: e.station.naam, dekking: 0 })) };
  const urls = entries.map((e) => dailyUrl([e.station.code], ALL_CODES, (effective ?? asked).van, (effective ?? asked).tot));
  if (!built.rows.length && entries.some((e) => hasCertain(e.missing))) return yield* Effect.fail(missingError(entries, urls[0] ?? ""));
  const cut = boundRows(built.rows, MAX_ROW_BYTES);
  const notes = notesOf({
    groups, per, asked, effective, latest, trace: entries.some((e) => e.state.trace), empty: built.rows.length === 0, silent: entries.some((e) => e.missing.length > 0),
    shown: cut.rows.length, truncated: cut.truncated, lead: [...picked.notes, ...(wide.note ? [wide.note] : [])], built: built.notes,
  });
  return {
    ...(picked.plaats ? { plaats: picked.plaats, ...approximate(picked) } : {}),
    per,
    stations: built.stations,
    eenheden: unitsOf(groups),
    rijen: cut.rows,
    bron: urls,
    notities: notes,
  };
});
