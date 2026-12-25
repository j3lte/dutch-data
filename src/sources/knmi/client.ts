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
import { looksLikeKnmiCsv, parseKnmiCsv, silentIn, splitKnmiCsv, type Expect, type KnmiCsv } from "./csv.ts";
import { compact } from "./period.ts";

export const SOURCE = "knmi";
export const BASE = "https://www.daggegevens.knmi.nl/klimatologie";
export const DAY_S = 86_400;
const HOUR_S = 3_600;
const TIMEOUT_MS = 20_000;
/** Summary chunks are ten years of several stations. */
export const CHUNK_TIMEOUT_MS = 60_000;
/** How long an answer that lacks rows it should have is kept: an outage must pass, without a request per call. */
export const EMPTY_TTL_S = 300;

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
 * KNMI validates the gauges per ten days and publishes them at most three weeks later ("maximaal drie weken"), so the
 * newest day runs up to about a month behind (at most about 31 days). Measured 2026-12-25: gauges 11, 328, 550 and 666
 * all end on 11-30 (25 days); De Bilt's file written 12-19 ended 11-30 too (19 days), the one written 10-12 ended
 * 09-20 (22 days). Older than this many days, what is not there will not come.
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
  /** The stations that should have rows: an answer without them is kept `EMPTY_TTL_S` only. */
  expect?: Expect;
}

/** The body of one request, checked to be CSV. */
const requestCsv = Effect.fn("knmi.requestCsv")(function* (url: string, timeoutMs = TIMEOUT_MS) {
  const up = yield* Upstream;
  // `acceptBody` makes a 200 that is not CSV (an HTML page) a counted 503-like failure inside the breaker's guard, so five in
  // a row open it; it is not retried and a stored answer may stand in (`isFallbackEligible`).
  const spec = { source: SOURCE, url, timeoutMs, throttle: { key: SOURCE, perSecond: 2 }, acceptBody: looksLikeKnmiCsv, acceptBodyMessage: SHUTDOWN_MESSAGE };
  return yield* up.text(spec).pipe(
    Effect.mapError((e) => (e instanceof UpstreamError && e.status === 404 ? shutdown(url, 404) : e)),
  );
});

function csvRoute(key: string, ttlSeconds: number) {
  return { source: SOURCE, key, ttlSeconds, valid: looksLikeKnmiCsv };
}

/**
 * An answer that lacks rows, raised past the main cache entry so that a stored good answer can stand in. It is raised
 * outside `Upstream`: the breaker never counts it. The reason makes it eligible for the stale fallback.
 */
class SilentAnswer extends UpstreamError {
  readonly body: string;
  constructor(body: string, url: string) {
    super({ source: SOURCE, status: 0, reason: "network", url, message: "KNMI returned no rows, probably a temporary fault at KNMI" });
    this.body = body;
  }
}

function isSilentAnswer(e: unknown): e is SilentAnswer {
  return e instanceof SilentAnswer;
}

function expectsRows(expect: Expect | undefined): expect is Expect {
  return expect === "any" || (expect !== undefined && expect.length > 0);
}

function lacksRows(body: string, expect: Expect): boolean {
  const found = silentIn(body, expect);
  return expect === "any" ? found.any : found.stations.length > 0;
}

/** The entry of a good answer, and the short one of an answer that lacks rows: a second key, not to overwrite the first. */
function routesOf(key: string, ttlSeconds: number, expect: Expect) {
  const lacks = (body: string) => lacksRows(body, expect);
  return {
    good: { ...csvRoute(key, ttlSeconds), valid: (body: string) => looksLikeKnmiCsv(body) && !lacks(body) },
    // never a fallback past its TTL: an empty answer must not stand in for a later real failure
    empty: { ...csvRoute(`${key}#leeg`, EMPTY_TTL_S), staleSeconds: EMPTY_TTL_S, valid: (body: string) => looksLikeKnmiCsv(body) && lacks(body) },
    lacks,
  };
}

/** Cached under `key`; an answer in which an expected station has no row is kept 5 minutes under `${key}#leeg` instead. */
const cachedCsv = Effect.fn("knmi.cachedCsv")(function* <E, R>(key: string, ttlSeconds: number, expect: Expect | undefined, fetch: Effect.Effect<string, E, R>) {
  const cache = yield* Cache;
  // also without expectations: this call can join the flight of one that has them
  if (!expectsRows(expect)) return yield* cache.cached(csvRoute(key, ttlSeconds), fetch).pipe(Effect.catchIf(isSilentAnswer, (e) => Effect.succeed(e.body)));
  const { good, empty, lacks } = routesOf(key, ttlSeconds, expect);
  const checked = cache.cached(empty, fetch).pipe(Effect.flatMap((body) => (lacks(body) ? Effect.fail(new SilentAnswer(body, key)) : Effect.succeed(body))));
  return yield* cache.cached(good, checked).pipe(Effect.catchIf(isSilentAnswer, (e) => Effect.succeed(e.body)));
});

/** Whether `cachedCsv` would answer from the cache. */
const isStored = Effect.fn("knmi.isStored")(function* (key: string, ttlSeconds: number, expect: Expect) {
  const cache = yield* Cache;
  const { good, empty } = routesOf(key, ttlSeconds, expect);
  if ((yield* cache.peek(good)) !== undefined) return true;
  return expectsRows(expect) && (yield* cache.peek(empty)) !== undefined;
});

/** One CSV request, cached by URL for `ttlSeconds`; the parsed answer. */
export const fetchCsv = Effect.fn("knmi.fetchCsv")(function* (url: string, o: FetchOptions): Effect.fn.Return<KnmiCsv, UpstreamError | SourceUnavailable, Upstream | Cache> {
  return parseKnmiCsv(yield* cachedCsv(o.key ?? url, o.ttlSeconds, o.expect, requestCsv(url, o.timeoutMs)));
});

/** KNMI answers a 500 for a whole request when it does not know one of its stations. */
export function isRefusal(e: UpstreamError | SourceUnavailable): e is UpstreamError {
  return e instanceof UpstreamError && e.status === 500;
}

/**
 * Daily values per station: the stations not cached go in one request, and each part is stored under the key of a
 * request for that station alone, so it serves (and is served by) any other combination. Each station keeps its own
 * stale fallback; when KNMI refuses the joint request each station is asked alone. The caller keeps stations × days
 * under the endpoint's row cap (see rain.ts); knmi_summary's 5 stations × one decade is under 20 000 rows.
 */
export const fetchDailyEach = Effect.fn("knmi.fetchDailyEach")(function* (
  stns: readonly number[],
  vars: readonly string[],
  van: string,
  tot: string,
  o: Pick<FetchOptions, "ttlSeconds" | "timeoutMs" | "expect">,
  each: (stn: number, csv: KnmiCsv) => void,
): Effect.fn.Return<void, UpstreamError | SourceUnavailable, Upstream | Cache> {
  const urlOf = (s: readonly number[]) => dailyUrl(s, vars, van, tot);
  const expected = new Set(o.expect === "any" ? stns : o.expect);
  const expectOf = (stn: number): Expect => (expected.has(stn) ? [stn] : []);
  const missing: number[] = [];
  for (const stn of stns) if (!(yield* isStored(urlOf([stn]), o.ttlSeconds, expectOf(stn)))) missing.push(stn);
  // run at most once, by the first station that needs it; a failure is shared, so KNMI down costs one request
  const joint = yield* Effect.cached(requestCsv(urlOf(missing), o.timeoutMs).pipe(Effect.map((body) => splitKnmiCsv(body, missing))));
  const part = (stn: number) => {
    const alone = requestCsv(urlOf([stn]), o.timeoutMs);
    if (missing.length < 2 || !missing.includes(stn)) return alone;
    let ran = false;
    return Effect.suspend(() => {
      // Cache runs a fetch again when our deadline cut it and another caller with more time waits for this station:
      // the kept joint answer is that failure, so the second run asks for the station itself
      if (ran) return alone;
      ran = true;
      return joint.pipe(
        Effect.map((parts) => parts.get(stn) ?? ""),
        Effect.catchIf(isRefusal, () => alone),
      );
    });
  };
  // one station after the other: the caller bounds how many requests run at once
  for (const stn of stns) each(stn, parseKnmiCsv(yield* cachedCsv(urlOf([stn]), o.ttlSeconds, expectOf(stn), part(stn))));
});

function optional(o: Partial<FetchOptions>): Partial<FetchOptions> {
  return { ...(o.timeoutMs === undefined ? {} : { timeoutMs: o.timeoutMs }), ...(o.key === undefined ? {} : { key: o.key }), ...(o.expect === undefined ? {} : { expect: o.expect }) };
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
export const fetchRain = Effect.fn("knmi.fetchRain")(function* (stns: Stns, van: string, tot: string, expect: Expect = []) {
  const today = yield* knmiToday();
  const ttlSeconds = tot < addDays(today, -RAIN_LAG_DAYS) ? 30 * DAY_S : 3 * HOUR_S;
  return yield* fetchCsv(rainUrl(stns, van, tot), { ttlSeconds, timeoutMs: CHUNK_TIMEOUT_MS, expect });
});

/**
 * The newest day the network has values for, null when there is none in the lag window: every gauge over the lag window, one request (~200 kB). One gauge's own
 * newest day cannot tell a gauge that stopped from days that are still to come. The window moves daily, so the key is fixed.
 */
export const fetchRainEnd = Effect.fn("knmi.fetchRainEnd")(function* () {
  const today = yield* knmiToday();
  const from = addDays(today, -RAIN_LAG_DAYS);
  const csv = yield* fetchCsv(rainUrl("ALL", from, today), { ttlSeconds: 3 * HOUR_S, timeoutMs: CHUNK_TIMEOUT_MS, key: "rain-recent", expect: "any" });
  let end: string | null = null;
  for (const r of csv.rows) if ((end === null || r.datum > end) && (r.v[0] ?? null) !== null) end = r.datum;
  return end;
});
