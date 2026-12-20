/**
 * rws_road: a road's beheerders and km range, or what is at one kilometre (hectometre point, carriageway, place,
 * speed limit). NWB (Nationaal Wegenbestand) and maximum speeds on GDR, joined on `wvk_id`.
 * NWB quirks (probe 2026-12-18): `wegnummer` is zero-padded and shared by A2 and N2 ("002"), so always filter
 * `wegnr_hmp` too; on the left carriageway `beginkm > eindkm`; speed rows come back duplicated; `maxshd` is a string
 * that can be "NVT" or "NOA".
 */
import { Effect } from "effect";
import { inputError, type SourceUnavailable, type ToolInputError, type UpstreamError } from "../../core/errors.ts";
import type { Cache } from "../../core/cache/cache.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { roadKey } from "../../lib/roads.ts";
import { sqlString } from "../../lib/sql.ts";
import { type GdrFeature, gdrQuery, trimmed } from "../shared/gdr.ts";

export const GEO = { source: "rws", breakerKey: "rws-geo" } as const;
const DAY_S = 86_400;
const NWB = "nwb_wegen";
/** The data.overheid.nl record of the NWB (checked 2026-12-20). */
export const ROADS_URL = "https://data.overheid.nl/dataset/14767-nwb---wegen";
const BRON = "Nationaal Wegenbestand en maximumsnelheden (Rijkswaterstaat GDR)";

export interface Road {
  letter: "A" | "N";
  nr: number;
  hmp: string;
  padded: string;
}

/** "a2", "A02", " A 2 " → A2 (padded "002"); null when it is no A or N road number. */
export function parseRoad(s: string): Road | null {
  const m = /^([AN])(\d{1,3})$/.exec(roadKey(s));
  if (!m?.[1] || !m[2]) return null;
  const nr = Number(m[2]);
  return { letter: m[1] as "A" | "N", nr, hmp: `${m[1]}${nr}`, padded: String(nr).padStart(3, "0") };
}

function roadWhere(r: Road): string {
  return `wegnummer=${sqlString(r.padded)} AND wegnr_hmp=${sqlString(r.hmp)}`;
}

// Not lib/numbers `num`: also accepts plain decimal strings ("45.3"), as the NWB gives km values.
function num(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && /^\d+(\.\d+)?$/.test(v.trim())) return Number(v);
  return null;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** 5 decimals is about a metre. */
export function coord(n: number | null): number | null {
  return n === null ? null : Math.round(n * 1e5) / 1e5;
}

function hour(h: number): string {
  return `${String(h).padStart(2, "0")}:00`;
}

export type Speed = { overdag: number; buiten: number; van: string; tot: string } | { altijd: number };

/** `maxshd` holds during `begintijd`-`eindtijd`, `maxshd_alt` outside it; no alternative: one limit all day. */
export function speedOf(a: Record<string, unknown>): Speed | null {
  const day = num(a.maxshd);
  if (day === null) return null;
  const alt = num(a.maxshd_alt);
  const from = num(a.begintijd);
  const to = num(a.eindtijd);
  // no alternative is maxshd_alt 0 with begintijd = eindtijd = 0 (A10), or nulls
  if (alt === null || alt <= 0 || from === null || to === null || from === to || alt === day) return { altijd: day };
  return { overdag: day, buiten: alt, van: hour(from), tot: hour(to) };
}

interface Beheerder {
  naam: string;
  vanKm: number;
  totKm: number;
}

interface Summary {
  weg: string;
  beheerders: Beheerder[];
  vanKm: number;
  totKm: number;
  wegvakken: number;
  bron: string;
  url: string;
}

const STATS = [
  { statisticType: "min", onStatisticField: "beginkm", outStatisticFieldName: "minb" },
  { statisticType: "max", onStatisticField: "beginkm", outStatisticFieldName: "maxb" },
  { statisticType: "min", onStatisticField: "eindkm", outStatisticFieldName: "mine" },
  { statisticType: "max", onStatisticField: "eindkm", outStatisticFieldName: "maxe" },
  { statisticType: "count", onStatisticField: "wvk_id", outStatisticFieldName: "n" },
];

/** Both km fields, because the left carriageway counts down. */
function beheerder(f: GdrFeature): (Beheerder & { n: number }) | null {
  const a = f.attributes;
  const lows = [num(a.minb), num(a.mine)].filter((v) => v !== null);
  const highs = [num(a.maxb), num(a.maxe)].filter((v) => v !== null);
  const naam = trimmed(a.wegbehnaam);
  if (!naam || lows.length === 0 || highs.length === 0) return null;
  return { naam, vanKm: round1(Math.min(...lows)), totKm: round1(Math.max(...highs)), n: num(a.n) ?? 0 };
}

const summary = Effect.fn("rws.roadSummary")(function* (r: Road): Effect.fn.Return<Summary, UpstreamError | SourceUnavailable, Upstream | Cache> {
  const res = yield* gdrQuery(GEO, { service: NWB, layer: 2, where: roadWhere(r), outFields: [], stats: STATS, groupBy: ["wegbehnaam"] }, { ttlSeconds: 7 * DAY_S });
  const rows = res.features.map(beheerder).filter((b) => b !== null).sort((a, b) => a.vanKm - b.vanKm);
  const wegvakken = rows.reduce((s, b) => s + b.n, 0);
  const beheerders = rows.map(({ naam, vanKm, totKm }) => ({ naam, vanKm, totKm }));
  const vanKm = rows.length ? Math.min(...rows.map((b) => b.vanKm)) : 0;
  const totKm = rows.length ? Math.max(...rows.map((b) => b.totKm)) : 0;
  return { weg: r.hmp, beheerders, vanKm, totKm, wegvakken, bron: BRON, url: ROADS_URL };
});

interface Wegvak {
  id: number;
  baan: string;
  straat: string | null;
  plaats: string | null;
  gemeente: string | null;
  beheerder: string | null;
}

const VAK_FIELDS = ["wvk_id", "beginkm", "eindkm", "rpe_code", "stt_naam", "wpsnaam", "gme_naam", "wegbehnaam"];

function wegvak(f: GdrFeature): Wegvak | null {
  const a = f.attributes;
  const id = num(a.wvk_id);
  if (id === null) return null;
  return { id, baan: trimmed(a.rpe_code) ?? "#", straat: trimmed(a.stt_naam), plaats: trimmed(a.wpsnaam), gemeente: trimmed(a.gme_naam), beheerder: trimmed(a.wegbehnaam) };
}

const wegvakkenAt = Effect.fn("rws.wegvakkenAt")(function* (r: Road, km: number) {
  // main carriageways only: exits and entries (hecto_lttr a, b, …) cover the same km
  const where = `${roadWhere(r)} AND hecto_lttr='#' AND ((beginkm<=${km} AND eindkm>=${km}) OR (beginkm>=${km} AND eindkm<=${km}))`;
  const res = yield* gdrQuery(GEO, { service: NWB, layer: 2, where, outFields: VAK_FIELDS }, { ttlSeconds: 7 * DAY_S });
  return res.features.map(wegvak).filter((w) => w !== null);
});

interface Hecto {
  hm: number;
  afstand: number | null;
  lat: number | null;
  lon: number | null;
}

/** The hectometre point nearest to `hm` per wegvak (posts are missing at junctions and gaps). */
function nearestHecto(features: GdrFeature[], hm: number): Map<number, Hecto> {
  const out = new Map<number, Hecto>();
  for (const f of features) {
    const id = num(f.attributes.wvk_id);
    const h = num(f.attributes.hectomtrng);
    if (id === null || h === null) continue;
    const best = out.get(id);
    if (best && Math.abs(best.hm - hm) <= Math.abs(h - hm)) continue;
    out.set(id, { hm: h, afstand: num(f.attributes.afstand), lat: f.lat, lon: f.lon });
  }
  return out;
}

const hectoAt = Effect.fn("rws.hectoAt")(function* (ids: readonly number[], hm: number) {
  const where = `wvk_id IN (${ids.join(",")}) AND hectomtrng>=${hm - 5} AND hectomtrng<=${hm + 5}`;
  const res = yield* gdrQuery(GEO, { service: NWB, layer: 1, where, outFields: ["wvk_id", "hectomtrng", "afstand"], geometry: true }, { ttlSeconds: 7 * DAY_S });
  return nearestHecto(res.features, hm);
});

/** Speed segments per wegvak, duplicates (GDR returns each row twice) dropped. */
function speedSegments(features: GdrFeature[]): Map<number, Record<string, unknown>[]> {
  const out = new Map<number, Record<string, unknown>[]>();
  const seen = new Set<string>();
  for (const f of features) {
    const id = num(f.attributes.wvk_id);
    const key = JSON.stringify(f.attributes);
    if (id === null || seen.has(key)) continue;
    seen.add(key);
    const list = out.get(id) ?? [];
    list.push(f.attributes);
    out.set(id, list);
  }
  return out;
}

/** The segment whose `van`-`naar` (metres along the wegvak) holds the point; else the first. */
function segmentAt(segments: Record<string, unknown>[] | undefined, afstand: number | null): Record<string, unknown> | undefined {
  if (!segments?.length) return undefined;
  if (afstand === null) return segments[0];
  return segments.find((s) => (num(s.van) ?? 0) <= afstand && afstand <= (num(s.naar) ?? Number.POSITIVE_INFINITY)) ?? segments[0];
}

const speedsOf = Effect.fn("rws.speedsOf")(function* (ids: readonly number[]) {
  const where = `wvk_id IN (${ids.join(",")})`;
  const fields = ["wvk_id", "maxshd", "maxshd_alt", "begintijd", "eindtijd", "van", "naar"];
  const res = yield* gdrQuery(GEO, { service: "maximum_snelheden", layer: 0, where, outFields: fields }, { ttlSeconds: 7 * DAY_S });
  return speedSegments(res.features);
});

function bandRow(w: Wegvak, h: Hecto, segments: Record<string, unknown>[] | undefined) {
  const seg = segmentAt(segments, h.afstand);
  return { baan: w.baan, hectometer: h.hm / 10, lat: coord(h.lat), lon: coord(h.lon), straat: w.straat, plaats: w.plaats, gemeente: w.gemeente, beheerder: w.beheerder, maxSnelheid: seg ? speedOf(seg) : null };
}

/** One wegvak per carriageway: at a wegvak border both match, keep the one whose post is nearest the km. */
function perCarriageway(vakken: Wegvak[], hectos: Map<number, Hecto>, hm: number): [Wegvak, Hecto][] {
  const best = new Map<string, [Wegvak, Hecto]>();
  for (const w of vakken) {
    const h = hectos.get(w.id);
    if (!h) continue;
    const prev = best.get(w.baan);
    if (!prev || Math.abs(h.hm - hm) < Math.abs(prev[1].hm - hm)) best.set(w.baan, [w, h]);
  }
  // right carriageway (increasing km) first
  return [...best.values()].sort((a, b) => b[0].baan.localeCompare(a[0].baan));
}

const noWegvak = Effect.fn("rws.roadNoWegvak")(function* (r: Road, km: number) {
  const s = yield* summary(r);
  if (s.beheerders.length === 0) return yield* inputError(`No ${r.hmp} in the Nationaal Wegenbestand.`, "Check the road number, e.g. A2 or N201.");
  if (km >= s.vanKm && km <= s.totKm) return yield* inputError(`${r.hmp} has a gap in the Nationaal Wegenbestand at km ${km} (road numbering jumps there).`, "Try a km a little before or after.");
  return yield* inputError(`${r.hmp} has no carriageway at km ${km}: it runs km ${s.vanKm}-${s.totKm}.`, "Pass a km within that range.");
});

const atKm = Effect.fn("rws.roadAtKm")(function* (r: Road, km: number) {
  const vakken = yield* wegvakkenAt(r, km);
  if (vakken.length === 0) return yield* noWegvak(r, km);
  const ids = [...new Set(vakken.map((w) => w.id))].sort((a, b) => a - b);
  const hm = Math.round(km * 10);
  const [hectos, speeds] = yield* Effect.all([hectoAt(ids, hm), speedsOf(ids)], { concurrency: 2 });
  const banen = perCarriageway(vakken, hectos, hm).map(([w, h]) => bandRow(w, h, speeds.get(w.id)));
  const note = banen.length ? {} : { let: [`No hectometre post within 0.5 km of km ${km} on ${r.hmp}; try a nearby km.`] };
  return { weg: r.hmp, km, banen, ...note, bron: BRON, url: ROADS_URL };
});

export const roadInfo = Effect.fn("rws.roadInfo")(function* (input: { wegnummer: string; km?: number }): Effect.fn.Return<
  Summary | { weg: string; km: number; banen: ReturnType<typeof bandRow>[]; let?: string[]; bron: string; url: string },
  ToolInputError | UpstreamError | SourceUnavailable,
  Upstream | Cache
> {
  const r = parseRoad(input.wegnummer);
  if (!r) return yield* inputError(`'${input.wegnummer}' is no road number: use one like A2 or N201.`);
  if (input.km === undefined) {
    const s = yield* summary(r);
    if (s.beheerders.length === 0) return yield* inputError(`No ${r.hmp} in the Nationaal Wegenbestand.`, "Check the road number, e.g. A2 or N201.");
    return s;
  }
  return yield* atKm(r, input.km);
});
