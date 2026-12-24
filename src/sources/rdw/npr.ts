/**
 * RDW's NPR OpenData API (Nationaal Parkeerregister), live occupancy of parking facilities. Experimental: no key, a
 * Swagger page but no stated limits or guarantees; checked on 2026-12-23. The index lists every facility (4.7 MB); only
 * those with a `dynamicDataUrl` publish readings, and exactly the `limitedAccess` ones among them answer 401. A facility
 * without one always answers 404. It runs on its own host, so it has its own throttle and cutoff key.
 */
import { Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { UpstreamError, type SourceUnavailable } from "../../core/errors.ts";
import { Upstream, type RequestSpec } from "../../core/http/upstream.ts";
import { pct } from "../../lib/numbers.ts";
import { SOURCE } from "./client.ts";
import { toNum } from "./fields.ts";

const BASE = "https://npropendata.rdw.nl/parkingdata/v2";
const INDEX_URL = `${BASE}/`;
/** Throttle and cutoff key: this host must not cut off opendata.rdw.nl. */
const HOST_KEY = "rdw-npr";
const HOST_SPEC = { source: SOURCE, throttle: { key: HOST_KEY, perSecond: 10 }, breakerKey: HOST_KEY } satisfies Omit<RequestSpec, "url">;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The index holds an all-zero id, which the dynamic route refuses. */
const EMPTY_UUID = "00000000-0000-0000-0000-000000000000";
/** 546 live entries measured; far fewer means the body is not the index, and it must not be kept for a day. */
const MIN_LIVE = 100;

export type Access = "open" | "besloten";

export interface Reading {
  open: boolean | null;
  vol: boolean | null;
  capaciteit: number | null;
  vrij: number | null;
  /** Time of the measurement, epoch seconds. */
  tijd: number;
}

/** Free spaces and occupancy only for a reading that can be used now. */
export type Assessment = { status: "actueel"; vrij: number; capaciteit: number; bezettingPct: number } | { status: "verouderd" } | { status: "onbetrouwbaar" };

type Fields = Record<string, unknown>;

function asFields(v: unknown): Fields | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Fields) : undefined;
}

/** Operators send booleans as booleans or as strings. */
function toBoolean(v: unknown): boolean | null {
  if (v === true || v === "true") return true;
  return v === false || v === "false" ? false : null;
}

/** The last second a `Date` can hold: later ones throw when formatted. */
const MAX_EPOCH_S = 8.64e12;

/** `lastUpdated` in whole seconds (a number, a float or a string); null when it is no usable time. */
function measuredAt(v: unknown): number | null {
  const s = toNum(v);
  return s !== null && s > 0 && s <= MAX_EPOCH_S ? Math.floor(s) : null;
}

/**
 * A `/dynamic/{uuid}` body; null without a status or a measuring time. Most operators wrap it, some don't. Its name is
 * not read: some feeds send the same one for several facilities ("KPK"), or that of another station.
 */
export function parseReading(body: unknown): Reading | null {
  const root = asFields(body);
  const info = asFields(root?.parkingFacilityDynamicInformation) ?? root;
  const status = asFields(info?.facilityActualStatus);
  const tijd = measuredAt(status?.lastUpdated);
  if (!status || tijd === null) return null;
  return {
    open: toBoolean(status.open),
    vol: toBoolean(status.full),
    capaciteit: toNum(status.parkingCapacity),
    vrij: toNum(status.vacantSpaces),
    tijd,
  };
}

/** Readings are either minutes old or days to years old, so the exact limit hardly matters. */
const MAX_AGE_MS = 60 * 60_000;
/** An operator's clock may run ahead; further than this and the time says nothing. */
const MAX_AHEAD_MS = 15 * 60_000;

/** A garage may say full with a few spaces left; with a larger part of them free the reading contradicts itself. */
const MAX_FREE_WHEN_FULL = 0.1;

/** Whether the free spaces can be right. Negative ones, more than the capacity, and full with every space free all occur. */
function isPlausible(vrij: number, capaciteit: number, vol: boolean | null): boolean {
  return capaciteit > 0 && vrij >= 0 && vrij <= (vol === true ? capaciteit * MAX_FREE_WHEN_FULL : capaciteit);
}

/** Whether a reading can be used now. */
export function assess({ vrij, capaciteit, vol, tijd }: Reading, nowMs: number): Assessment {
  const ageMs = nowMs - tijd * 1000;
  if (ageMs > MAX_AGE_MS || ageMs < -MAX_AHEAD_MS) return { status: "verouderd" };
  if (vrij === null || capaciteit === null || !isPlausible(vrij, capaciteit, vol)) return { status: "onbetrouwbaar" };
  return { status: "actueel", vrij, capaciteit, bezettingPct: pct(capaciteit - vrij, capaciteit, 0) as number };
}

/** One index entry as `[uuid, access]`; undefined for a facility without live data or a usable id. */
function liveEntry(v: unknown): [string, Access] | undefined {
  const entry = asFields(v);
  if (!entry || typeof entry.dynamicDataUrl !== "string" || entry.dynamicDataUrl === "" || typeof entry.identifier !== "string") return undefined;
  const id = entry.identifier.toLowerCase();
  if (!UUID.test(id) || id === EMPTY_UUID) return undefined;
  return [id, toBoolean(entry.limitedAccess) ? "besloten" : "open"];
}

/** The index reduced to its live facilities; undefined when the body is not the index. */
function reduceIndex(body: unknown): Record<string, Access> | undefined {
  const list = asFields(body)?.ParkingFacilities;
  if (!Array.isArray(list)) return undefined;
  const live = list.map(liveEntry).filter((e) => e !== undefined);
  return live.length < MIN_LIVE ? undefined : Object.fromEntries(live);
}

const NOT_INDEX = "unexpected answer: not the parking facility index";

/**
 * A broken index is an outage, so the stored map stands in as after a 5xx: it changes slowly. Made outside the
 * exchange, so it is not counted for the cutoff, which would close off the readings too.
 */
function indexOutage(message: string): UpstreamError {
  return new UpstreamError({ source: SOURCE, status: 503, message, url: INDEX_URL, reason: "status" });
}

const downloadIndex = Effect.fn("rdw.npr.downloadIndex")(function* (): Effect.fn.Return<Record<string, Access>, UpstreamError | SourceUnavailable, Upstream> {
  const up = yield* Upstream;
  // no retry: after a second timeout of 30 s a tool call would have no time left for the readings
  const request = up.json<unknown>({ ...HOST_SPEC, url: INDEX_URL, timeoutMs: 30_000, retries: 0, maxBytes: 16_000_000 });
  // refused: a page instead of JSON, or too large
  const body = yield* request.pipe(Effect.mapError((e) => (e._tag === "UpstreamError" && e.reason === "refused" ? indexOutage(`${NOT_INDEX}: ${e.message}`) : e)));
  return reduceIndex(body) ?? (yield* indexOutage(NOT_INDEX));
});

/** Why the last costly download gave nothing: while this is stored the index is not asked again. */
const FAILED = { source: SOURCE, key: "npr:index:failed", ttlSeconds: 600, staleSeconds: 600 };

/** A download worth not repeating at once: the wrong 4.7 MB, or 30 s of waiting. A quick 5xx is neither. */
function isCostly(e: UpstreamError | SourceUnavailable): e is UpstreamError {
  return e._tag === "UpstreamError" && (e.reason === "timeout" || e.message.startsWith(NOT_INDEX));
}

const fetchIndex = Effect.fn("rdw.npr.fetchIndex")(function* (): Effect.fn.Return<Record<string, Access>, UpstreamError | SourceUnavailable, Upstream | Cache> {
  const cache = yield* Cache;
  const failed = yield* cache.peek<string>(FAILED);
  // our own refusal, so not counted for the cutoff; the stored map still answers
  if (failed !== undefined) return yield* new UpstreamError({ source: SOURCE, status: 0, message: `${failed} (in the last 10 minutes; not asked again yet)`, url: INDEX_URL, reason: "overloaded" });
  return yield* downloadIndex().pipe(Effect.tapError((e) => (isCostly(e) ? cache.cached(FAILED, Effect.succeed(e.message)) : Effect.void)));
});

/** Every facility with live data: lowercase uuid to whether its readings are public. The reduced map is what is cached. */
export const liveIndex = Effect.fn("rdw.npr.liveIndex")(function* (): Effect.fn.Return<Record<string, Access>, UpstreamError | SourceUnavailable, Upstream | Cache> {
  const cache = yield* Cache;
  return yield* cache.cached({ source: SOURCE, key: "npr:index", ttlSeconds: 86_400 }, fetchIndex());
});

/** A JSON object, or undefined: a 401 has no body and a 404 a sentence. */
function parseObject(body: string): Fields | undefined {
  try {
    return asFields(JSON.parse(body));
  } catch {
    return undefined;
  }
}

const fetchReading = Effect.fn("rdw.npr.fetchReading")(function* (id: string): Effect.fn.Return<Reading | null, UpstreamError | SourceUnavailable, Upstream> {
  const up = yield* Upstream;
  const body = yield* up.text({
    ...HOST_SPEC,
    url: `${BASE}/dynamic/${id}`,
    timeoutMs: 10_000,
    retries: 1,
    // answers, not failures: no retry, nothing counted towards the cutoff
    allowStatus: [401, 404],
    // checked on a 2xx only, so an error page is a failure instead of an empty reading
    acceptBody: (b) => parseObject(b) !== undefined,
    acceptBodyMessage: "unexpected answer: not a reading",
  });
  return parseReading(parseObject(body));
});

/** The latest reading of one facility; null when it publishes none (no public access, unknown id, no status). */
export const reading = Effect.fn("rdw.npr.reading")(function* (uuid: string): Effect.fn.Return<Reading | null, UpstreamError | SourceUnavailable, Upstream | Cache> {
  const id = uuid.toLowerCase();
  // it goes into the URL path
  if (!UUID.test(id)) return null;
  const cache = yield* Cache;
  return yield* cache.cached({ source: SOURCE, key: `npr:dynamic:${id}`, ttlSeconds: 60, staleSeconds: 600 }, fetchReading(id));
});
