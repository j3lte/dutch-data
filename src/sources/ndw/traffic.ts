/**
 * ndw_traffic_now: jams, accidents and roadworks on Dutch roads now, from NDW's actueel_beeld. The parsed feed plus
 * VILD names for every AlertC code is one cached value (refreshed each minute), so filters cost no requests.
 */
import { Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { amsterdamIso } from "../../lib/dates.ts";
import { inPoly, km } from "../../lib/geo.ts";
import { roadKey } from "../../lib/roads.ts";
import { firstText } from "../../lib/xml-scan.ts";
import { locate, locateArea } from "../shared/pdok.ts";
import { type VildPoint, vildPoints } from "../shared/vild.ts";
import { type Situation, type Soort, situations } from "./datex.ts";
import { feedXml, SOURCE } from "./feed.ts";

export const TRAFFIC_SOORTEN = ["file", "ongeval", "werk", "alles"] as const;
type Filter = (typeof TRAFFIC_SOORTEN)[number];

const VILD = { source: SOURCE, breakerKey: "ndw-gdr" };
const PDOK = { source: SOURCE, breakerKey: "ndw-pdok" };
const NEAR_KM = 15;

export interface TrafficRow {
  id: string;
  soort: Soort;
  weg: string | null;
  ookWeg?: string;
  van: string | null;
  tot: string | null;
  richting: string | null;
  vertragingMin: number | null;
  fileKm: number | null;
  sinds: string | null;
  oorzaak: string | null;
  lat: number | null;
  lon: number | null;
  afstandKm?: number;
  /** start in ms, for sorting; not shown */
  _start: number;
  /** a primary code VILD doesn't know */
  _onbekend: boolean;
}

interface Snapshot {
  tijd: string | null;
  rows: TrafficRow[];
}

const FRACTION = /(\.\d{3})\d+/;

/** DATEX times carry up to 9 fraction digits; Date.parse wants at most 3. */
export function isoMs(s: string | null): number | null {
  if (s === null) return null;
  const ms = Date.parse(s.replace(FRACTION, "$1"));
  return Number.isFinite(ms) ? ms : null;
}

function localIso(s: string | null): string | null {
  const ms = isoMs(s);
  return ms === null ? null : amsterdamIso(ms);
}

function place(p: VildPoint | undefined): string | null {
  return p ? (p.eerste ?? p.naam) : null;
}

function codesOf(list: readonly Situation[]): number[] {
  const set = new Set<number>();
  for (const s of list) {
    if (s.alertc.primair !== null) set.add(s.alertc.primair);
    if (s.alertc.secundair !== null) set.add(s.alertc.secundair);
  }
  return [...set];
}

function toRow(s: Situation, vild: Map<number, VildPoint>): TrafficRow {
  const p = s.alertc.primair === null ? undefined : vild.get(s.alertc.primair);
  const q = s.alertc.secundair === null ? undefined : vild.get(s.alertc.secundair);
  const weg = p?.weg ?? null;
  const ook = q?.weg && q.weg !== weg ? { ookWeg: q.weg } : {};
  return {
    id: s.id,
    soort: s.soort,
    weg,
    ...ook,
    van: place(p),
    tot: place(q),
    richting: s.alertc.richting,
    vertragingMin: s.vertragingS === null ? null : Math.round(s.vertragingS / 60),
    fileKm: s.fileLengteM === null ? null : Math.round(s.fileLengteM / 100) / 10,
    sinds: localIso(s.start),
    oorzaak: s.oorzaakTekst ?? s.oorzaak,
    lat: s.lat,
    lon: s.lon,
    _start: isoMs(s.start) ?? 0,
    _onbekend: s.alertc.primair !== null && p === undefined,
  };
}

function byImpact(a: TrafficRow, b: TrafficRow): number {
  return (b.vertragingMin ?? -1) - (a.vertragingMin ?? -1) || (b.fileKm ?? -1) - (a.fileKm ?? -1) || b._start - a._start;
}

const loadSnapshot = Effect.fn("ndw.trafficSnapshot")(function* () {
  const xml = yield* feedXml("actueel_beeld");
  const list = situations(xml);
  const vild = yield* vildPoints(VILD, codesOf(list));
  const rows = list.map((s) => toRow(s, vild)).sort(byImpact);
  return { tijd: localIso(firstText(xml, "com:publicationTime") ?? null), rows } satisfies Snapshot;
});

const snapshot = Effect.fn("ndw.traffic")(function* () {
  return yield* (yield* Cache).cached({ source: SOURCE, key: "traffic:v1", ttlSeconds: 60, staleSeconds: 600 }, loadSnapshot());
});

export interface TrafficInput {
  wegnummer?: string;
  provincie?: string;
  bij?: string;
  soort: Filter;
  limit: number;
}

function onRoad(rows: TrafficRow[], wegnummer: string | undefined): TrafficRow[] {
  if (wegnummer === undefined) return rows;
  const key = roadKey(wegnummer);
  return rows.filter((r) => (r.weg !== null && roadKey(r.weg) === key) || (r.ookWeg !== undefined && roadKey(r.ookWeg) === key));
}

function provinceName(s: string): string {
  return /^provincie\s/i.test(s.trim()) ? s.trim() : `provincie ${s.trim()}`;
}

const inProvince = Effect.fn("ndw.inProvince")(function* (rows: TrafficRow[], provincie: string | undefined) {
  if (provincie === undefined) return rows;
  const area = yield* locateArea(PDOK, provinceName(provincie));
  return rows.filter((r) => r.lat !== null && r.lon !== null && inPoly(r.lon, r.lat, area.geometry));
});

const near = Effect.fn("ndw.near")(function* (rows: TrafficRow[], bij: string | undefined) {
  if (bij === undefined) return rows;
  const at = yield* locate(PDOK, bij);
  const out: TrafficRow[] = [];
  for (const r of rows) {
    if (r.lat === null || r.lon === null) continue;
    const d = km(at, { lat: r.lat, lon: r.lon });
    if (d <= NEAR_KM) out.push({ ...r, afstandKm: Math.round(d * 10) / 10 });
  }
  return out.sort((a, b) => (a.afstandKm ?? 0) - (b.afstandKm ?? 0));
});

function shown(r: TrafficRow): Omit<TrafficRow, "_start" | "_onbekend"> {
  const { _start, _onbekend, ...rest } = r;
  return rest;
}

function unknownNote(rows: readonly TrafficRow[]): { let?: string[] } {
  const n = rows.filter((r) => r._onbekend).length;
  return n === 0 ? {} : { let: [`${n} situation(s) have an AlertC code VILD doesn't know: weg, van and tot are null there (lat/lon still given).`] };
}

export const trafficNow = Effect.fn("ndw.trafficNow")(function* (i: TrafficInput) {
  const snap = yield* snapshot();
  const typed = i.soort === "alles" ? snap.rows : snap.rows.filter((r) => r.soort === i.soort);
  const inArea = yield* inProvince(onRoad(typed, i.wegnummer), i.provincie);
  const rows = yield* near(inArea, i.bij);
  return {
    aantal: rows.length,
    totaalLandelijk: snap.rows.length,
    situaties: rows.slice(0, i.limit).map(shown),
    ...unknownNote(rows),
    bron: `NDW actueel beeld, ${snap.tijd ?? "unknown time"}`,
  };
});
