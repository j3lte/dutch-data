/**
 * The link to KNMI's own CSV that ends the refusal of a period too long for an answer (#174): the user can fetch as a
 * file what does not fit in a result. Only named stations get one, and no data is requested here.
 */
import { Clock, Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { currentDeadline, Deadline, MARGIN_MS } from "../../core/deadline.ts";
import { fromPure, type ToolInputError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { daysInclusive } from "../../lib/dates.ts";
import { clampPeriod, FIRST_DAY, latestDay, type Period } from "./period.ts";
import type { Spec } from "./query.ts";
import type { StationArgs } from "./select.ts";
import { FIRST_HOURLY_DAY } from "./silent.ts";
import { existedIn, fetchStations, lackingGroups, resolveStations, type Station } from "./stations.ts";
import { requiredGroups, type ProfileGroup } from "./vars.ts";

/**
 * Above a limit of its own KNMI answers a 200 page with "te veel resultaten". The limit counts rows, not variables:
 * on 2027-01-02 91 305 daily and 87 624 hourly rows passed, 139 000 daily and 175 000 hourly rows were refused.
 */
const MAX_FILE_ROWS = 85_000;
/** The refusal must not wait long for a KNMI that hangs. */
const LOOKUP_MS = 10_000;

const FIRST: Readonly<Record<Spec["kind"], string>> = { daily: FIRST_DAY, hourly: FIRST_HOURLY_DAY };

/** The part of the period KNMI can have data for, or null. */
function spanWithData(kind: Spec["kind"], p: Period, today: string): Period | null {
  const cut = clampPeriod(p, latestDay(today)).period;
  if (!cut || cut.tot < FIRST[kind]) return null;
  return cut.van < FIRST[kind] ? { van: FIRST[kind], tot: cut.tot } : cut;
}

/** Days of `stations` stations that fit in one file. One day less by the hour: the URL starts a UT day early. */
function maxDays(kind: Spec["kind"], stations: number): number {
  return kind === "daily" ? Math.floor(MAX_FILE_ROWS / stations) : Math.floor(MAX_FILE_ROWS / stations / 24) - 1;
}

/** Starts every text about the file, so that a model that only needs an answer does not collect links. */
const IF_FILE = "If the user wants the data as a file:";

/** A place gets no link (the station is only chosen by fetching data), so say what does give one. */
function placeHint(kind: Spec["kind"], span: Period): string {
  const max = maxDays(kind, 1);
  if (daysInclusive(span.van, span.tot) <= max) return `${IF_FILE} with station codes (knmi_stations) this error also gives a link to KNMI's own CSV of the period.`;
  return `${IF_FILE} with station codes (knmi_stations) and at most ${max} days at a time this error also gives a link to KNMI's own CSV.`;
}

/**
 * The station list, or undefined when KNMI cannot give it. It gets an earlier deadline of its own rather than a timeout
 * around it: an interrupt would skip the cache's stale fallback, and a stored list serves the link just as well.
 */
const listedStations = Effect.fn("knmi.listedStations")(function* (): Effect.fn.Return<Station[] | undefined, never, Upstream | Cache> {
  const end = (yield* Clock.currentTimeMillis) + LOOKUP_MS + MARGIN_MS;
  const outer = yield* currentDeadline();
  return yield* fetchStations().pipe(
    Effect.provideService(Deadline, Math.min(end, outer ?? Infinity)),
    Effect.catchTags({ UpstreamError: () => Effect.succeed(undefined), SourceUnavailable: () => Effect.succeed(undefined) }),
  );
});

/** "has data from …" when the station's years do not cover the span. */
function yearsNote(s: Station, span: Period): string[] {
  if (s.sinds === null) return [];
  const late = s.sinds > Number(span.van.slice(0, 4));
  const gone = s.tot !== null && s.tot < Number(span.tot.slice(0, 4));
  if (!late && !gone) return [];
  return [`${s.code} ${s.naam} has data from ${s.sinds}${s.tot === null ? "" : ` to ${s.tot}`}.`];
}

/** What the file will lack. The notes of `resolveStations` are not used: they advise `bij`, which gives no link. */
function stationNotes(s: Station, span: Period, groups: readonly ProfileGroup[]): string[] {
  const lacking = lackingGroups(s, groups);
  return [...yearsNote(s, span), ...(lacking.length ? [`${s.code} ${s.naam} measures no ${lacking.join(", ")} now.`] : [])];
}

function linkText(spec: Spec, codes: readonly string[], span: Period, stations: readonly Station[]): string {
  const groups = requiredGroups(spec.kind, codes);
  const url = spec.fetcher(codes, span).url(stations.map((s) => s.code));
  const text = [
    `Only if the user wants the data as a file: give them the link below to KNMI's own CSV, ${span.van} to ${span.tot}.`,
    "Its values are raw: the # lines at the top give the column names and units, mostly tenths. It is saved as result.txt: import it as comma-separated.",
    ...(spec.kind === "hourly" ? ["Its hours are UT, so it starts a day early."] : []),
    ...stations.flatMap((s) => stationNotes(s, span, groups)),
  ].join(" ");
  // alone on its line: a full stop straight after a URL gets copied into it
  return `${text}\n${url}&fmt=csv`;
}

/** Why no station can give a file: their years. Undefined rather than a sentence without a station. */
function noDataText(stations: readonly Station[], span: Period): string | undefined {
  const years = stations.flatMap((s) => yearsNote(s, span));
  return years.length ? `KNMI has no data for this period: ${years.join(" ")}` : undefined;
}

/** The text to add to the refusal of `period`, or undefined. Fails on an unknown or ambiguous station. */
export const fileHint = Effect.fn("knmi.fileHint")(function* (
  spec: Spec,
  input: StationArgs,
  codes: readonly string[],
  period: Period,
  today: string,
): Effect.fn.Return<string | undefined, ToolInputError, Upstream | Cache> {
  const span = spanWithData(spec.kind, period, today);
  if (!span) return undefined;
  if (input.bij !== undefined) return placeHint(spec.kind, span);
  const all = yield* listedStations();
  if (!all) return undefined;
  // `fromPure` also knows UpstreamError, which resolving never throws
  const { stations } = yield* fromPure(() => resolveStations(all, input.stations ?? [])).pipe(Effect.catchTag("UpstreamError", Effect.die));
  if (!stations.some((s) => existedIn(s, span))) return noDataText(stations, span);
  const max = maxDays(spec.kind, stations.length);
  if (daysInclusive(span.van, span.tot) > max) return `${IF_FILE} ask at most ${max} days at a time for these stations, and this error gives a link to KNMI's own CSV.`;
  return linkText(spec, codes, span, stations);
});
