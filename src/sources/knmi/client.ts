/**
 * KNMI klimatologie scripts: daggegevens (daily), uurgegevens (hourly) and monv/reeksen (rain gauges), GET, CSV, no key. The URL is the cache key.
 *
 * Deprecation risk: KNMI's script page says this method "stopt binnenkort" (checked 2026-12-21) in favour of the KNMI
 * Data Platform, which needs an API key. When the endpoint goes, it answers 404 or a 200 HTML page; both become the
 * UpstreamError below, so a tool says why instead of returning nothing. Unknown stations or variables answer a 500
 * HTML page: codes are validated locally, never sent unchecked.
 */
import { Clock, Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { SourceUnavailable, UpstreamError } from "../../core/errors.ts";
import { Upstream } from "../../core/http/upstream.ts";
import { addDays, dayAt } from "../../lib/dates.ts";
import { looksLikeKnmiCsv, parseKnmiCsv, type KnmiCsv } from "./csv.ts";
import { compact } from "./period.ts";

export const SOURCE = "knmi";
export const BASE = "https://www.daggegevens.knmi.nl/klimatologie";
export const DAY_S = 86_400;
const HOUR_S = 3_600;
const TIMEOUT_MS = 20_000;
/** Summary chunks are ten years of several stations. */
export const CHUNK_TIMEOUT_MS = 60_000;

export const SHUTDOWN_MESSAGE =
  "KNMI's klimatologie script endpoint did not answer with data; KNMI announced it will stop, the data then lives on the KNMI Data Platform (API key needed)";

export type Stns = readonly number[] | "ALL";

function stnsParam(stns: Stns): string {
  return stns === "ALL" ? "ALL" : stns.join(":");
}

/** `daggegevens` URL: stations joined with ':', dates YYYY-MM-DD in, YYYYMMDD out. */
export function dailyUrl(stns: Stns, vars: readonly string[], van: string, tot: string): string {
  return `${BASE}/daggegevens?stns=${stnsParam(stns)}&vars=${vars.join(":")}&start=${compact(van)}&end=${compact(tot)}`;
}

/**
 * `uurgegevens` URL for UT days van…tot, every hour 1-24 of every day. HH of start and end select hours per day, and
 * the end is quirky (probed 2026-12-21): `end=D00` gives through hour 24 of day D, while `end=D24` is read as the
 * next day's 00 and so returns day D+1 as well. Start is always 01, end is always 00.
 */
export function hourlyUrl(stns: Stns, vars: readonly string[], van: string, tot: string): string {
  return `${BASE}/uurgegevens?stns=${stnsParam(stns)}&vars=${vars.join(":")}&start=${compact(van)}01&end=${compact(tot)}00`;
}

/** `monv/reeksen` URL: daily rain (RD) of the rain gauges, a separate network with its own station numbers. */
export function rainUrl(stns: Stns, van: string, tot: string): string {
  return `${BASE}/monv/reeksen?stns=${stnsParam(stns)}&vars=RD&start=${compact(van)}&end=${compact(tot)}&fmt=csv`;
}

/**
 * KNMI validates the gauges per ten days and adds them up to three weeks later (checked 2026-12-21: latest 11-30), so
 * the newest day can be about a month old. Older than this many days, what is not there will not come.
 */
export const RAIN_LAG_DAYS = 60;

/** Cache TTL of a period: one that ended over 30 days ago no longer changes; the rest is 3 hours. */
export function ttlFor(tot: string, today: string): number {
  return tot < addDays(today, -30) ? 30 * DAY_S : 3 * HOUR_S;
}

export const knmiToday = Effect.fn("knmi.today")(function* () {
  return dayAt(yield* Clock.currentTimeMillis);
});

function shutdown(url: string, status: number): UpstreamError {
  return new UpstreamError({ source: SOURCE, status, message: SHUTDOWN_MESSAGE, url, reason: status === 404 ? "status" : "refused" });
}

export interface FetchOptions {
  ttlSeconds: number;
  timeoutMs?: number;
  /** Cache key when the URL changes while the answer is the same thing (the station list moves its window daily). */
  key?: string;
}

/** One CSV request, cached by URL for `ttlSeconds`; the parsed answer. */
export const fetchCsv = Effect.fn("knmi.fetchCsv")(function* (url: string, o: FetchOptions): Effect.fn.Return<KnmiCsv, UpstreamError | SourceUnavailable, Upstream | Cache> {
  const up = yield* Upstream;
  const cache = yield* Cache;
  // `acceptBody` makes a 200 that is not CSV (an HTML page) a counted 503-like failure inside the breaker's guard, so five in
  // a row open it; it is not retried and a stored answer may stand in (`isFallbackEligible`).
  const spec = { source: SOURCE, url, timeoutMs: o.timeoutMs ?? TIMEOUT_MS, throttle: { key: SOURCE, perSecond: 2 }, acceptBody: looksLikeKnmiCsv, acceptBodyMessage: SHUTDOWN_MESSAGE };
  const fetch = up.text(spec).pipe(
    Effect.mapError((e) => (e instanceof UpstreamError && e.status === 404 ? shutdown(url, 404) : e)),
  );
  const body = yield* cache.cached({ source: SOURCE, key: o.key ?? url, ttlSeconds: o.ttlSeconds, valid: looksLikeKnmiCsv }, fetch);
  return parseKnmiCsv(body);
});

function optional(o: Partial<FetchOptions>): Partial<FetchOptions> {
  return { ...(o.timeoutMs === undefined ? {} : { timeoutMs: o.timeoutMs }), ...(o.key === undefined ? {} : { key: o.key }) };
}

/** Daily values; TTL by the period's end unless given (summary chunks decide their own). */
export const fetchDaily = Effect.fn("knmi.fetchDaily")(function* (stns: Stns, vars: readonly string[], van: string, tot: string, o: Partial<FetchOptions> = {}) {
  const ttlSeconds = o.ttlSeconds ?? ttlFor(tot, yield* knmiToday());
  return yield* fetchCsv(dailyUrl(stns, vars, van, tot), { ttlSeconds, ...optional(o) });
});

/** Hourly values for UT days van…tot. */
export const fetchHourly = Effect.fn("knmi.fetchHourly")(function* (stns: Stns, vars: readonly string[], van: string, tot: string, o: Partial<FetchOptions> = {}) {
  const ttlSeconds = o.ttlSeconds ?? ttlFor(tot, yield* knmiToday());
  return yield* fetchCsv(hourlyUrl(stns, vars, van, tot), { ttlSeconds, ...optional(o) });
});

/** Daily rain of the gauges. The caller keeps stations × days under the endpoint's row cap (see rain.ts). */
export const fetchRain = Effect.fn("knmi.fetchRain")(function* (stns: Stns, van: string, tot: string) {
  const today = yield* knmiToday();
  const ttlSeconds = tot < addDays(today, -RAIN_LAG_DAYS) ? 30 * DAY_S : 3 * HOUR_S;
  return yield* fetchCsv(rainUrl(stns, van, tot), { ttlSeconds, timeoutMs: CHUNK_TIMEOUT_MS });
});

/**
 * The newest day the network has values for, null when there is none in the lag window: every gauge over the lag window, one request (~200 kB). One gauge's own
 * newest day cannot tell a gauge that stopped from days that are still to come. The window moves daily, so the key is fixed.
 */
export const fetchRainEnd = Effect.fn("knmi.fetchRainEnd")(function* () {
  const today = yield* knmiToday();
  const from = addDays(today, -RAIN_LAG_DAYS);
  const csv = yield* fetchCsv(rainUrl("ALL", from, today), { ttlSeconds: 3 * HOUR_S, timeoutMs: CHUNK_TIMEOUT_MS, key: "rain-recent" });
  let end: string | null = null;
  for (const r of csv.rows) if ((end === null || r.datum > end) && (r.v[0] ?? null) !== null) end = r.datum;
  return end;
});
