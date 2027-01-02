/**
 * lucht_forecast: the RIVM model (OPS + TREDM, 125 m grid) at a point for the current hour and about 20 hours ahead.
 * Five `/concentrations` answers (LKI, NO2, O3, PM10, PM25), one per formula, joined per hour. A model value is not
 * a measurement. Some answers start with stale rows from earlier days (seen for O3): rows whose hour has fully passed
 * are dropped.
 *
 * The stamp is the START of the model hour. Unlike a measurement (stamped with the end of its hour, see time.ts), a
 * concentration's first row is the current, not yet finished hour: probed 2026-12-21 at 17:46 UTC (twice, 2 s apart),
 * `/concentrations?formula=NO2&latitude=51.9244&longitude=4.4777` began at 17:00+00:00 and went on with 18:00, 19:00.
 */
import { Clock, Effect, Schema } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { inputError, type SourceUnavailable, type ToolInputError, type UpstreamError } from "../../core/errors.ts";
import { holding } from "../../core/http/count.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { str } from "../../core/schema.ts";
import { defineTool } from "../../core/tool.ts";
import { amsterdamFormatter } from "../../lib/dates.ts";
import { round } from "../../lib/numbers.ts";
import { locate, placeUsed } from "../shared/pdok.ts";
import { apiUrl, get, SOURCE, type Concentration } from "./client.ts";
import { LKI_NOTE, lkiKlasse } from "./lki.ts";
import { ATTRIBUTION, PDOK_CALLER, TIME_START_NOTE } from "./notes.ts";
import { HOUR_MS } from "./time.ts";

const FORMULAS = ["LKI", "NO2", "O3", "PM10", "PM25"] as const;
const TTL_S = 1_800;
const STALE_S = 10_800;
const CONCURRENCY = 2;

/** One model hour: [timestamp ms, value]. */
type Stored = [number, number];
type ForecastErrors = ToolInputError | UpstreamError | SourceUnavailable;

const fetchOne = Effect.fn("lucht.forecastFormula")(function* (formula: string, lat: number, lon: number): Effect.fn.Return<Stored[], UpstreamError | SourceUnavailable, Upstream | Cache> {
  const cache = yield* Cache;
  const route = { source: SOURCE, key: `forecast:${lat}:${lon}:${formula}`, ttlSeconds: TTL_S, staleSeconds: STALE_S, valid: (v: Stored[]) => v.length > 0 };
  const query = { formula, latitude: lat, longitude: lon };
  // outside the model the API answers an empty `data`
  const fetch = get<{ data?: Concentration[] }>("/concentrations", query).pipe(
    Effect.flatMap((r) => holding(r, { rows: "data" }, apiUrl("/concentrations", query), SOURCE)),
    Effect.map(({ data }) => data.flatMap((c): Stored[] => (Number.isFinite(c.value) ? [[Date.parse(c.timestamp_measured), c.value]] : []))),
    Effect.map((rows) => rows.filter(([t]) => Number.isFinite(t))),
  );
  return yield* cache.cached(route, fetch);
});

/** The first row kept: the hour that has not fully passed (stamp = its start), i.e. the current one. */
export function cutoff(now: number): number {
  return Math.floor(now / HOUR_MS) * HOUR_MS;
}

type Model = Map<string, Map<number, number>>;

function join(answers: readonly (readonly Stored[])[], from: number): Model {
  const out: Model = new Map();
  FORMULAS.forEach((f, i) => {
    const m = new Map<number, number>();
    for (const [t, v] of answers[i] ?? []) if (t >= from) m.set(t, v);
    out.set(f, m);
  });
  return out;
}

function dec(model: Model, f: string, t: number, d: number): number | null {
  const v = model.get(f)?.get(t);
  return v === undefined ? null : round(v, d);
}

export function forecastRows(model: Model, iso: (ms: number) => string): object[] {
  const times = new Set<number>();
  for (const m of model.values()) for (const t of m.keys()) times.add(t);
  return [...times]
    .sort((a, b) => a - b)
    .map((t) => {
      const raw = model.get("LKI")?.get(t);
      const lki = raw === undefined ? null : Math.ceil(raw);
      return { tijd: iso(t), lki, lkiBerekend: dec(model, "LKI", t, 2), klasse: lkiKlasse(lki), NO2: dec(model, "NO2", t, 1), O3: dec(model, "O3", t, 1), PM10: dec(model, "PM10", t, 1), PM25: dec(model, "PM25", t, 1) };
    });
}

export const forecastRun = Effect.fn("lucht.forecast")(function* (plaats: string): Effect.fn.Return<object, ForecastErrors, Upstream | Cache> {
  const place = yield* locate(PDOK_CALLER, plaats);
  // 4 decimals (about 10 m) is finer than the 125 m model grid and keeps nearby callers on one cached answer
  const lat = round(place.lat, 4);
  const lon = round(place.lon, 4);
  const now = yield* Clock.currentTimeMillis;
  const answers = yield* Effect.forEach(FORMULAS, (f) => fetchOne(f, lat, lon), { concurrency: CONCURRENCY });
  const model = join(answers, cutoff(now));
  const rows = forecastRows(model, amsterdamFormatter());
  if (rows.length === 0) return yield* inputError("no model values for this point; only inside the Netherlands", "Give an address, place or coordinate in the Netherlands.");
  return {
    plaats: { ...placeUsed(place), lat, lon },
    eenheid: "µg/m³",
    uren: rows,
    tijdNotitie: `${TIME_START_NOTE} About 20 hours ahead.`,
    notities: ["calculated with the RIVM model (OPS + TREDM, 125 m grid), not a measurement"],
    lkiNotitie: LKI_NOTE,
    bron: `https://api.luchtmeetnet.nl/open_api/concentrations?formula=LKI&latitude=${lat}&longitude=${lon}`,
    bronvermelding: ATTRIBUTION,
  };
});

export const forecastTool = defineTool({
  name: "lucht_forecast",
  title: "Modelled air quality at a place (Luchtmeetnet)",
  description:
    "Modelled air quality (LKI and NO2, O3, PM10, PM2.5 in µg/m³) at an address or place for now and the next ~20 hours. " +
    "A model, not a measurement; measured values: lucht_now.",
  parameters: Schema.Struct({
    plaats: str("Address, place, postcode or coordinate, e.g. 'Dam 1, Amsterdam' or 52.37,4.89.", { min: 1, trim: true }),
  }),
  readOnly: true,
  positional: ["plaats"],
  handler(input) {
    return forecastRun(input.plaats);
  },
});
