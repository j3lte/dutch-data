/**
 * VILD: the Dutch AlertC location table (GDR `vild` layer 1, `alle_punten`, ~9 850 points). NDW feeds name places
 * only by AlertC code, never by road number; this turns a code into road, names and a point.
 * The whole table is read once (pages of 1 000, ArcGIS's cap, each cached 30 days) and kept per process for an hour:
 * a feed has ~500 distinct codes, so per-code lookups would cost more requests than the table does.
 * Table version: the layer states none; every code in the live feed (tables 6.13 and 6.14) resolved (2026-12-18).
 */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import type { SourceUnavailable, UpstreamError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { Memo } from "../../core/memo.ts";
import { type GdrCaller, type GdrFeature, type GdrResult, gdrQuery, trimmed } from "./gdr.ts";

export interface VildPoint {
  code: number;
  weg: string | null;
  naam: string | null;
  eerste: string | null;
  tweede: string | null;
  lat: number | null;
  lon: number | null;
}

const PAGE = 1000;
const MAX_PAGES = 30;
const DAY_S = 86_400;
const HOUR_MS = 3_600_000;
const FIELDS = ["loc_nr", "roadnumber", "roadname", "first_name", "secnd_name"];

function point(f: GdrFeature): VildPoint | undefined {
  const code = f.attributes.loc_nr;
  if (typeof code !== "number") return undefined;
  const a = f.attributes;
  return { code, weg: trimmed(a.roadnumber), naam: trimmed(a.roadname), eerste: trimmed(a.first_name), tweede: trimmed(a.secnd_name), lat: f.lat, lon: f.lon };
}

const page = Effect.fn("shared.vild.page")(function* (c: GdrCaller, offset: number) {
  return yield* gdrQuery(c, { service: "vild", layer: 1, where: "1=1", outFields: FIELDS, geometry: true, orderBy: "loc_nr", limit: PAGE, offset }, { ttlSeconds: 30 * DAY_S });
});

const loadTable = Effect.fn("shared.vild.table")(function* (c: GdrCaller): Effect.fn.Return<Map<number, VildPoint>, UpstreamError | SourceUnavailable, Upstream | Cache> {
  const out = new Map<number, VildPoint>();
  const add = (r: GdrResult) => {
    for (const f of r.features) {
      const p = point(f);
      if (p) out.set(p.code, p);
    }
  };
  // the first page says whether there is a next one; the rest follow two at a time (the throttle's rate), bounded in
  // case the server never says "done". The total is unknown until the last page,
  // so the end can fall on the first of a pair: one empty page at most (a count request would cost one as well).
  const first = yield* page(c, 0);
  add(first);
  let more = first.more && first.features.length > 0;
  for (let i = 1; i < MAX_PAGES && more; i += 2) {
    const pair = yield* Effect.forEach([i, i + 1].filter((n) => n < MAX_PAGES), (n) => page(c, n * PAGE), { concurrency: 2 });
    for (const r of pair) add(r);
    const tail = pair.at(-1);
    more = tail !== undefined && tail.more && tail.features.length > 0;
  }
  return out;
});

/** The VILD points for `codes`; a code VILD doesn't know is absent from the map. */
export const vildPoints = Effect.fn("shared.vild.points")(function* (c: GdrCaller, codes: readonly number[]): Effect.fn.Return<Map<number, VildPoint>, UpstreamError | SourceUnavailable, Upstream | Cache | Memo> {
  if (codes.length === 0) return new Map();
  const table = yield* (yield* Memo).get(`vild:${c.source}`, HOUR_MS, loadTable(c));
  const out = new Map<number, VildPoint>();
  for (const code of codes) {
    const p = table.get(code);
    if (p) out.set(code, p);
  }
  return out;
});
