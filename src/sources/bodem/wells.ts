/**
 * Groundwater wells near a point. BRO's groundwater collections on the PDOK OGC API are joined here: a series
 * (gm_gld) sits on a tube (gm_gmw_monitoringtube), a tube in a well (gm_gmw). Only those three keys join them.
 * `number_of_observations` counts observation blocks, not measurements, so it is never passed on; neither are the
 * KvK numbers of the delivering party and the owner.
 */
import { Clock, Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { fromPure, inputError, type SourceUnavailable, type ToolInputError, UpstreamError } from "../../core/errors.ts";
import { Upstream, type RequestSpec } from "../../core/http/upstream.ts";
import { addDays, dayAt, unitBounds } from "../../lib/dates.ts";
import { boxAround, metres } from "../../lib/geo.ts";
import { pushTo } from "../../lib/multimap.ts";
import { num, round } from "../../lib/numbers.ts";
import { DAY_S, SOURCE, WELLS_BREAKER } from "./client.ts";
import type { BodemFn } from "./types.ts";

export const BRON_PUT = "Basisregistratie Ondergrond (BRO), grondwatermonitoring (TNO), via api.pdok.nl";
const API = "https://api.pdok.nl/tno/bro-grondwatermonitoring-in-samenhang-karakteristieken/ogc/v1/collections";
const PAGE = 1000;
/** A full page is about 1.5 MB. */
const MAX_BYTES = 8 * 1024 * 1024;
/** Tubes this close are at the same spot: a shallower one is often registered as a well of its own. */
export const SPOT_M = 5;
/** A series runs when its last registered date is at most this many days old. */
const RUNNING_DAYS = 365;

export type Collection = "gm_gld" | "gm_gmw_monitoringtube" | "gm_gmw";

export interface Feature {
  properties: Record<string, unknown>;
  geometry?: { coordinates?: unknown } | null;
}

interface Page {
  features: Feature[];
  links?: { rel?: string }[];
}

export interface Features {
  features: Feature[];
  /** There is a next page: what was asked for is not all here. */
  more: boolean;
}

export interface Tube {
  pk: number | null;
  wellPk: number | null;
  buis: number | null;
  top: number | null;
  bottom: number | null;
}

export interface Well {
  pk: number | null;
  gmw: string | null;
  /** Screen positions and ground level are metres NAP only for a well that says NAP. */
  nap: boolean;
  maaiveld: number | null;
  functie: string | null;
  removed: boolean;
  inOnderzoek: boolean;
}

export interface SeriesInfo {
  tubePk: number | null;
  gld: string;
  /**
   * Registered dates, which also count control measurements and rejected or undecided values: PDOK has no other date
   * (2026-12-27), and one running series held only control measurements (GLD000000144850).
   */
  eerste: string | null;
  laatste: string | null;
  regime: string | null;
  inOnderzoek: boolean;
  removed: boolean;
}

export interface Screen {
  filterVanMNAP: number | null;
  filterTotMNAP: number | null;
  filterVanMOnderMaaiveld: number | null;
  filterTotMOnderMaaiveld: number | null;
  maaiveldMNAP: number | null;
}

/** For a request that an answer can do without: shorter than the default, so it cannot hold that answer up. */
export type Limits = Pick<RequestSpec, "timeoutMs" | "retries" | "breakerKey">;

/** One request to a collection, at most one page. */
export const gmItems = Effect.fn("bodem.gmItems")(function* (collection: Collection, query: string, limits?: Limits): BodemFn<Features> {
  const up = yield* Upstream;
  const url = `${API}/${collection}/items?f=json&limit=${PAGE}&${query}`;
  const page = yield* up.json<Page>({ source: SOURCE, breakerKey: WELLS_BREAKER, url, maxBytes: MAX_BYTES, ...limits });
  if (!Array.isArray(page?.features)) return yield* new UpstreamError({ source: SOURCE, status: 200, message: `PDOK ${collection}: no features in the answer`, url, reason: "status" });
  return { features: page.features, more: page.links?.some((l) => l.rel === "next") ?? false };
});

function str(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

export function tubeOf(f: Feature): Tube {
  const p = f.properties;
  return { pk: num(p.gm_gmw_monitoringtube_pk), wellPk: num(p.gm_gmw_fk), buis: num(p.tube_number), top: num(p.screen_top_position), bottom: num(p.screen_bottom_position) };
}

export function wellOf(f: Feature): Well {
  const p = f.properties;
  const nap = p.local_vertical_reference_point === "NAP";
  return { pk: num(p.gm_gmw_pk), gmw: str(p.bro_id), nap, maaiveld: nap ? num(p.ground_level_position) : null, functie: str(p.initial_function), removed: str(p.deregistration_time) !== null, inOnderzoek: str(p.under_review_time) !== null };
}

export function seriesOf(f: Feature): SeriesInfo {
  const p = f.properties;
  return { tubePk: num(p.gm_gmw_monitoringtube_fk), gld: str(p.bro_id) ?? "", eerste: str(p.research_first_date), laatste: str(p.research_last_date), regime: str(p.quality_regime), inOnderzoek: str(p.under_review_time) !== null, removed: str(p.deregistration_time) !== null };
}

function below(maaiveld: number | null, position: number | null): number | null {
  return maaiveld === null || position === null ? null : round(maaiveld - position, 2);
}

/** The screen of a tube in m NAP and, only with a ground level in NAP, in m below ground. */
export function screenOf(tube: Tube | undefined, well: Well | undefined): Screen {
  const top = well?.nap ? (tube?.top ?? null) : null;
  const bottom = well?.nap ? (tube?.bottom ?? null) : null;
  const maaiveld = well?.maaiveld ?? null;
  return { filterVanMNAP: top, filterTotMNAP: bottom, filterVanMOnderMaaiveld: below(maaiveld, top), filterTotMOnderMaaiveld: below(maaiveld, bottom), maaiveldMNAP: maaiveld };
}

export interface Point {
  lat: number;
  lon: number;
}

/** The position of a feature, when it has one. */
export function pointOf(f: Feature): Point | undefined {
  const at = f.geometry?.coordinates;
  if (!Array.isArray(at)) return undefined;
  const lon = num(at[0]);
  const lat = num(at[1]);
  return lat === null || lon === null ? undefined : { lat, lon };
}

/**
 * What PDOK says about a well. Positions and ground level are both against `referentie`. A record can lack a position:
 * that of a deregistered well holds little more than its id and the day it was deregistered (seen 2027-01-01).
 */
export interface WellFacts {
  lat: number | null;
  lon: number | null;
  referentie: string | null;
  maaiveld: number | null;
  verwijderd: boolean;
}

/** The facts of one gm_gmw feature. */
export function wellFacts(f: Feature): WellFacts {
  const at = pointOf(f);
  const p = f.properties;
  return { lat: at?.lat ?? null, lon: at?.lon ?? null, referentie: str(p.local_vertical_reference_point), maaiveld: num(p.ground_level_position), verwijderd: str(p.deregistration_time) !== null };
}

/** The tubes of one position, or of a spot: how many, the highest screen top, and whether a top is missing. */
interface Spot {
  count: number;
  top: number;
  unknown: boolean;
}

function merge(into: Spot, from: Spot): void {
  into.count += from.count;
  into.top = Math.max(into.top, from.top);
  into.unknown ||= from.unknown;
}

const NO_TUBES: Spot = { count: 0, top: -Infinity, unknown: false };

/** One tube as a spot of its own. A screen top counts only when its well says it is in NAP. */
function single(tube: Tube, well: Well | undefined): Spot {
  const top = well?.nap ? tube.top : null;
  return { count: 1, top: top ?? -Infinity, unknown: top === null };
}

/** Grid cells a little wider than SPOT_M in the Netherlands, so a spot lies in the 9 cells around its position. */
const CELL_LAT = 1 / 20_000;
const CELL_LON = 1 / 12_000;

function cellOf(p: Point): [number, number] {
  return [Math.floor(p.lat / CELL_LAT), Math.floor(p.lon / CELL_LON)];
}

interface Position extends Point {
  tubes: Spot;
}

/** The positions of all tubes, without those of deregistered wells. */
function positions(tubes: readonly Feature[], wells: ReadonlyMap<number | null, Well>): Map<string, Position> {
  const out = new Map<string, Position>();
  for (const f of tubes) {
    const tube = tubeOf(f);
    const well = wells.get(tube.wellPk);
    const p = pointOf(f);
    if (!p || well?.removed) continue;
    const key = `${p.lat},${p.lon}`;
    const at = out.get(key) ?? { ...p, tubes: { ...NO_TUBES } };
    merge(at.tubes, single(tube, well));
    out.set(key, at);
  }
  return out;
}

function around(at: Position, grid: ReadonlyMap<string, readonly Position[]>): Spot {
  const [row, column] = cellOf(at);
  const spot = { ...NO_TUBES };
  // 3 by 3 cells
  for (let r = row - 1; r <= row + 1; r++) {
    for (let c = column - 1; c <= column + 1; c++) {
      for (const other of grid.get(`${r},${c}`) ?? []) if (metres(at, other) <= SPOT_M) merge(spot, other.tubes);
    }
  }
  return spot;
}

/** The spot of each tube position (`lat,lon`), worked out once per position. */
export function spots(tubes: readonly Feature[], wells: ReadonlyMap<number | null, Well>): Map<string, Spot> {
  const found = positions(tubes, wells);
  const grid = new Map<string, Position[]>();
  for (const at of found.values()) pushTo(grid, cellOf(at).join(","), at);
  return new Map([...found].map(([key, at]) => [key, around(at, grid)]));
}

/**
 * Whether a tube is the shallowest at its spot, among all tubes there, with or without a series. Null when a screen
 * depth that decides it is missing: that is not to be guessed.
 */
export function shallowest(tube: Tube, at: Point, all: ReadonlyMap<string, Spot>): boolean | null {
  const spot = all.get(`${at.lat},${at.lon}`);
  if (!spot) return null;
  if (spot.count <= 1) return true;
  return spot.unknown ? null : tube.top === spot.top;
}

interface Placed extends SeriesInfo, Screen {
  gmw: string | null;
  buis: number | null;
  lat: number;
  lon: number;
  /** Screen top for the order within a well; null sorts last. */
  top: number | null;
  ondiepste: boolean | null;
  functie: string | null;
}

interface Joins {
  tubes: ReadonlyMap<number | null, Tube>;
  wells: ReadonlyMap<number | null, Well>;
  spots: ReadonlyMap<string, Spot>;
}

/** A series with its tube and well; nothing without a position or for a deregistered well. */
function place(f: Feature, joins: Joins): Placed | undefined {
  const at = pointOf(f);
  const series = seriesOf(f);
  const tube = joins.tubes.get(series.tubePk);
  const well = tube ? joins.wells.get(tube.wellPk) : undefined;
  if (!at || well?.removed) return undefined;
  return {
    ...series,
    ...screenOf(tube, well),
    gmw: well?.gmw ?? null,
    buis: tube?.buis ?? null,
    ...at,
    top: tube?.top ?? null,
    ondiepste: tube ? shallowest(tube, at, joins.spots) : null,
    functie: well?.functie ?? null,
    inOnderzoek: series.inOnderzoek || (well?.inOnderzoek ?? false),
  };
}

const COLLECTIONS: readonly Collection[] = ["gm_gld", "gm_gmw_monitoringtube", "gm_gmw"];

/** Every series in the box, joined. A well's tubes share its position, so the box holds all of them. */
const boxSeries = Effect.fn("bodem.boxSeries")(function* (bbox: string): BodemFn<Placed[]> {
  const pages = yield* Effect.forEach(COLLECTIONS, (c) => gmItems(c, `bbox=${bbox}`), { concurrency: COLLECTIONS.length });
  if (pages.some((p) => p.more)) return yield* inputError("this area holds more groundwater wells than one request can return", "Make straalM smaller.");
  const [gld, tube, gmw] = pages as [Features, Features, Features];
  const wells = new Map(gmw.features.map((f) => wellOf(f)).map((w) => [w.pk, w]));
  const joins: Joins = {
    tubes: new Map(tube.features.map(tubeOf).map((t) => [t.pk, t])),
    wells,
    spots: spots(tube.features, wells),
  };
  return gld.features.flatMap((f) => place(f, joins) ?? []);
});

export interface WellsQuery {
  punt: { lat: number; lon: number };
  straalM: number;
  /** Only series that start on or before this date and still run. */
  reeksVanaf?: string;
  limit: number;
}

export interface WellRow extends Screen {
  gld: string;
  gmw: string | null;
  buis: number | null;
  afstandM: number;
  ondiepste: boolean | null;
  functie: string | null;
  eersteMeting: string | null;
  laatsteMeting: string | null;
  loopt: boolean;
  kwaliteitsregime: string | null;
  lat: number;
  lon: number;
}

interface Near {
  s: Placed;
  afstand: number;
  loopt: boolean;
}

function topOf(n: Near): number {
  return n.s.top ?? -Number.MAX_VALUE;
}

/**
 * BRO registers some series without any measurement date. All 158 of a sample of 2026-12-27 had no observations, and
 * the 21 series CSVs read of them were empty, so there is probably nothing to read in such a series yet.
 */
export function undated(s: SeriesInfo): boolean {
  return s.eerste === null && s.laatste === null;
}

/**
 * Running first, then dated before undated (an empty series must not come before one with measurements), then
 * nearest, then per well the shallowest screen first.
 */
function order(a: Near, b: Near): number {
  return Number(b.loopt) - Number(a.loopt) || Number(undated(a.s)) - Number(undated(b.s)) || a.afstand - b.afstand || (a.s.gmw ?? "").localeCompare(b.s.gmw ?? "") || topOf(b) - topOf(a) || a.s.gld.localeCompare(b.s.gld);
}

function wellRow({ s, afstand, loopt }: Near): WellRow {
  return {
    gld: s.gld,
    gmw: s.gmw,
    buis: s.buis,
    afstandM: Math.round(afstand),
    filterVanMNAP: s.filterVanMNAP,
    filterTotMNAP: s.filterTotMNAP,
    filterVanMOnderMaaiveld: s.filterVanMOnderMaaiveld,
    filterTotMOnderMaaiveld: s.filterTotMOnderMaaiveld,
    maaiveldMNAP: s.maaiveldMNAP,
    ondiepste: s.ondiepste,
    functie: s.functie,
    eersteMeting: s.eerste,
    laatsteMeting: s.laatste,
    loopt,
    kwaliteitsregime: s.regime,
    lat: s.lat,
    lon: s.lon,
  };
}

interface Chosen {
  rows: Near[];
  /** Series that cover `reeksVanaf`; undefined when it was not asked. */
  covering?: number;
}

/** With `reeksVanaf`: the running series that reach back that far, else all running ones. */
function choose(near: Near[], reeksVanaf: string | undefined): Chosen {
  if (reeksVanaf === undefined) return { rows: near };
  const running = near.filter((n) => n.loopt);
  const covering = running.filter((n) => n.s.eerste !== null && n.s.eerste <= reeksVanaf);
  return { rows: covering.length > 0 ? covering : running, covering: covering.length };
}

function notes(shown: readonly Near[], reeksVanaf: string | undefined, covering: number | undefined): string[] {
  const out: string[] = [];
  const rows = shown.map((n) => n.s);
  if (covering === 0) {
    out.push(rows.length > 0 ? `No series within straalM covers reeksVanaf ${reeksVanaf}: these are the nearest series that still run, eersteMeting gives the registered start of each one.` : `No series within straalM still runs, so none covers reeksVanaf ${reeksVanaf}.`);
  }
  if (rows.length === 0) return out;
  if (rows.some((r) => !undated(r))) out.push("eersteMeting, laatsteMeting, loopt and reeksVanaf follow the dates that BRO registers. Those also count control measurements and rejected or undecided values, which bodem_groundwater leaves out: its levels can start years later, end years earlier or be absent. Its reeksVan and reeksTot give the first and last day with a level; there can be gaps in between.");
  out.push("Tubes of one well measure at different depths and their levels can differ by metres.", "Pumping and tide near a well are not recorded here and can move its level.");
  if (rows.some((r) => r.maaiveldMNAP === null)) out.push("A row without maaiveldMNAP has no ground level in NAP, so no screen depth below ground.");
  const review = rows.filter((r) => r.inOnderzoek).map((r) => r.gld);
  if (review.length > 0) out.push(`The registration of these series or their wells is under review (in onderzoek) at BRO: ${review.join(", ")}.`);
  const empty = rows.filter(undated).map((r) => r.gld);
  if (empty.length > 0) out.push(`BRO has no measurement dates for these series, which usually means that it holds no measurements of them (yet): ${empty.join(", ")}.`);
  return out;
}

export interface WellsAnswer {
  soortGegeven: "meting";
  punt: { lat: number; lon: number };
  straalM: number;
  reeksVanaf?: string;
  gevonden: number;
  nietMeerLopend: number;
  /** Series in the circle without any measurement date; absent when there are none. */
  zonderMeetdatum?: number;
  metReeksVanaf?: number;
  getoond: number;
  reeksen: WellRow[];
  opmerkingen?: string[];
  bron: string;
}

export const wellsNear = Effect.fn("bodem.wellsNear")(function* (q: WellsQuery): Effect.fn.Return<WellsAnswer, ToolInputError | UpstreamError | SourceUnavailable, Upstream | Cache> {
  const asked = q.reeksVanaf;
  const reeksVanaf = asked === undefined ? undefined : (yield* fromPure(() => unitBounds(asked, "reeksVanaf"))).van;
  const cache = yield* Cache;
  const bbox = boxAround(q.punt, q.straalM)
    .map((v) => v.toFixed(6))
    .join(",");
  const all = yield* cache.cached({ source: SOURCE, key: `wells:${bbox}`, ttlSeconds: DAY_S }, boxSeries(bbox));
  const since = addDays(dayAt(yield* Clock.currentTimeMillis), -RUNNING_DAYS);
  const near: Near[] = [];
  for (const s of all) {
    const afstand = metres(q.punt, s);
    if (afstand <= q.straalM) near.push({ s, afstand, loopt: s.laatste !== null && s.laatste >= since });
  }
  near.sort(order);
  const { rows, covering } = choose(near, reeksVanaf);
  const shown = rows.slice(0, q.limit);
  const reeksen = shown.map(wellRow);
  const opmerkingen = notes(shown, reeksVanaf, covering);
  const zonderMeetdatum = near.filter((n) => undated(n.s)).length;
  return {
    soortGegeven: "meting",
    punt: { lat: q.punt.lat, lon: q.punt.lon },
    straalM: q.straalM,
    ...(reeksVanaf === undefined ? {} : { reeksVanaf }),
    gevonden: near.length,
    nietMeerLopend: near.filter((n) => !n.loopt && !undated(n.s)).length,
    ...(zonderMeetdatum > 0 ? { zonderMeetdatum } : {}),
    ...(covering === undefined ? {} : { metReeksVanaf: covering }),
    getoond: reeksen.length,
    reeksen,
    ...(opmerkingen.length > 0 ? { opmerkingen } : {}),
    bron: BRON_PUT,
  };
});
