/**
 * NDW DOT-NL: EV charging points of one bounding box as GeoJSON (dotnl.ndw.nu, keyless, documented max 10 req/s).
 * A box answers at most 1 000 locations with the box's total in `x-total-count` (undocumented); a box over 1 square
 * degree is refused upstream. The cursor of the `link` header is not used: paging with it skips locations (8 of 2 390
 * around Utrecht, 2026-12-22), while a box of one page is complete. So a fuller box is asked again in four quarters.
 * The reduced rows of a box are one cached value (the status is live: fresh a minute, stale up to 10).
 */
import { Clock, Effect } from "effect";
import type { Headers } from "effect/http";
import { Cache } from "../../core/cache/cache.ts";
import { inputError, type SourceUnavailable, type ToolInputError, UpstreamError } from "../../core/errors.ts";
import { Upstream } from "../../core/http/upstream.ts";
import { round } from "../../lib/numbers.ts";
import { SOURCE } from "./feed.ts";

export const DOTNL = "https://dotnl.ndw.nu/api/rest/geojson/dynamic-road-status/charge-point-data/v1/features";
const BREAKER = "ndw-dotnl";
const PAGE = 1000;
const MAX_LOCATIONS = 10 * PAGE;
/** Bounds on the splitting: more than 1 000 locations on one spot never fit a page. */
const MAX_DEPTH = 6;
const MAX_REQUESTS = 60;
/** Above this, `power_max` is a typing error of the operator (120 MW and 1.2 MW occur); 0 means unknown. */
const MAX_KW = 1000;
const TYPES: Record<string, string> = { IEC_62196_T2: "Type 2", IEC_62196_T2_COMBO: "CCS", CHADEMO: "CHAdeMO", IEC_62196_T1: "Type 1" };
const CABLE: Record<string, boolean> = { CABLE: true, SOCKET: false };

export type Bbox = [number, number, number, number];

export interface Connector {
  type: string;
  kw: number | null;
  stroom: "AC" | "DC" | null;
  /** connectors available now */
  vrij: number;
  /** all connectors of this type, the broken, removed and unknown ones included: `totaal - vrij` is not "in use" */
  totaal: number;
  vasteKabel: boolean | null;
  tarieven: string[];
}

export interface ChargeRow {
  id: string;
  adres: string | null;
  cpo: string | null;
  exploitant: string | null;
  lat: number;
  lon: number;
  /** last status update in ms */
  bijgewerkt: number | null;
  aansluitingen: Connector[];
}

export interface ChargeSet {
  /** fetch time in ms */
  tijd: number;
  /** x-total-count of the box; null when NDW sent none */
  totaal: number | null;
  gelezen: number;
  compleet: boolean;
  rijen: ChargeRow[];
}

interface Feature {
  id?: unknown;
  geometry?: { coordinates?: unknown } | null;
  properties?: Record<string, unknown> | null;
}

function text(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

function count(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function kilowatt(watt: unknown): number | null {
  const kw = count(watt) / 1000;
  return kw <= 0 || kw > MAX_KW ? null : round(kw, 1);
}

function current(v: unknown): "AC" | "DC" | null {
  const s = text(v) ?? "";
  if (s.startsWith("AC")) return "AC";
  return s === "DC" ? "DC" : null;
}

function connector(a: Record<string, unknown>): Connector {
  const type = text(a.connector_type) ?? "onbekend";
  return {
    type: TYPES[type] ?? type,
    kw: kilowatt(a.power_max),
    stroom: current(a.power_type),
    vrij: count(a.available),
    totaal: count(a.total),
    vasteKabel: CABLE[text(a.connector_format) ?? ""] ?? null,
    tarieven: Array.isArray(a.tariff_ids) ? a.tariff_ids.filter((t) => typeof t === "string") : [],
  };
}

function updated(v: unknown): number | null {
  const ms = Date.parse(text(v) ?? "");
  return Number.isNaN(ms) ? null : ms;
}

/** A feature without id or point can be neither cited nor placed: null. */
function reduce(f: Feature): ChargeRow | null {
  const id = text(f.id);
  const c = f.geometry?.coordinates;
  if (id === null || !Array.isArray(c) || typeof c[0] !== "number" || typeof c[1] !== "number") return null;
  const p = f.properties ?? {};
  return {
    id,
    adres: text(p.address),
    cpo: text(p.cpo_id),
    exploitant: text(p.operator_name) ?? text(p.owner_name),
    lat: c[1],
    lon: c[0],
    bijgewerkt: updated(p.last_updated),
    aansluitingen: Array.isArray(p.availabilities) ? p.availabilities.map((a) => connector(a as Record<string, unknown>)) : [],
  };
}

function features(body: string, url: string): Effect.Effect<Feature[], UpstreamError> {
  const bad = new UpstreamError({ source: SOURCE, status: 502, message: "NDW DOT-NL answered no GeoJSON feature collection", url, reason: "status" });
  return Effect.try({ try: () => (JSON.parse(body) as { features?: unknown }).features, catch: () => bad }).pipe(
    Effect.flatMap((f) => (Array.isArray(f) ? Effect.succeed(f as Feature[]) : Effect.fail(bad))),
  );
}

function totalOf(headers: Headers.Headers): number | null {
  const n = Number.parseInt(headers["x-total-count"] ?? "", 10);
  return Number.isNaN(n) ? null : n;
}

interface Answer {
  box: Bbox;
  features: Feature[];
  total: number | null;
}

const page = Effect.fn("ndw.chargingPage")(function* (box: Bbox) {
  const up = yield* Upstream;
  const url = `${DOTNL}?bbox=${box.join(",")}`;
  const spec = { source: SOURCE, url, breakerKey: BREAKER, throttle: { key: BREAKER, perSecond: 5 } };
  return yield* Effect.scoped(
    Effect.gen(function* () {
      // `request`, not `json`: the total is only in a header
      const res = yield* up.request(spec);
      return { box, features: yield* features(yield* up.read(res, spec), url), total: totalOf(res.headers) } satisfies Answer;
    }),
  );
});

/** A full page that is, or may be, short of the box's locations. */
function crowded(a: Answer): boolean {
  return a.features.length >= PAGE && (a.total === null || a.total > a.features.length);
}

/** Four boxes that share their edges, so nothing falls between them (the reader drops repeated ids). */
function quarters([x0, y0, x1, y1]: Bbox): Bbox[] {
  const [x, y] = [round((x0 + x1) / 2, 6), round((y0 + y1) / 2, 6)];
  return [
    [x0, y0, x, y],
    [x, y0, x1, y],
    [x0, y, x, y1],
    [x, y, x1, y1],
  ];
}

function tooMany(total: number): ToolInputError {
  return inputError(
    `${total} charging locations in this area, more than the ${MAX_LOCATIONS} one call reads`,
    "Ask a smaller area: a wijk or buurt as gebied, bij with a smaller km, or a smaller bbox.",
  );
}

const load = Effect.fn("ndw.chargingLoad")(function* (box: Bbox) {
  const first = yield* page(box);
  if (first.total !== null && first.total > MAX_LOCATIONS) return yield* tooMany(first.total);
  const seen = new Map<string, Feature>();
  let answers: Answer[] = [first];
  let requests = 1;
  let cut = false;
  for (let depth = 0; answers.length > 0; depth++) {
    const next: Bbox[] = [];
    for (const a of answers) {
      for (const f of a.features) seen.set(String(f.id), f);
      if (!crowded(a)) continue;
      if (depth < MAX_DEPTH && requests + next.length + 4 <= MAX_REQUESTS) next.push(...quarters(a.box));
      else cut = true;
    }
    requests += next.length;
    // level by level: which quarters to ask follows from the answers above them
    answers = yield* Effect.forEach(next, page, { concurrency: 4 });
  }
  const rijen: ChargeRow[] = [];
  for (const f of seen.values()) {
    const row = reduce(f);
    if (row) rijen.push(row);
  }
  // without a total, only a box that had to be cut off shows that something is missing
  const compleet = first.total === null ? !cut : seen.size >= first.total;
  return { tijd: yield* Clock.currentTimeMillis, totaal: first.total, gelezen: seen.size, compleet, rijen } satisfies ChargeSet;
});

export const chargingIn = Effect.fn("ndw.chargingIn")(function* (box: Bbox): Effect.fn.Return<ChargeSet, ToolInputError | UpstreamError | SourceUnavailable, Upstream | Cache> {
  return yield* (yield* Cache).cached({ source: SOURCE, key: `dotnl:v1:${box.join(",")}`, ttlSeconds: 60, staleSeconds: 600 }, load(box));
});
