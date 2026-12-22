/**
 * ndw_traffic_now: jams, accidents and roadworks on Dutch roads now, from NDW's actueel_beeld. The parsed feed plus
 * VILD names for every AlertC code is one cached value (refreshed each minute), so filters cost no requests.
 */
import { Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { amsterdamIso } from "../../lib/dates.ts";
import { inPoly, nearest } from "../../lib/geo.ts";
import { officialProvince, PROVINCIES, type Provincie } from "../../lib/provinces.ts";
import { roadKey } from "../../lib/roads.ts";
import { firstText } from "../../lib/xml-scan.ts";
import { type Area, locate, locateArea, placeUsed } from "../shared/pdok.ts";
import { type VildPoint, vildPoints } from "../shared/vild.ts";
import { isoMs, type Situation, type Soort, situations } from "./datex.ts";
import { feedXml, SOURCE } from "./feed.ts";
import { type Groep, groups, ONBEKEND, type Totalen, totals } from "./totals.ts";

export const TRAFFIC_SOORTEN = ["file", "ongeval", "werk", "alles"] as const;
type Filter = (typeof TRAFFIC_SOORTEN)[number];
export const TRAFFIC_GROEPEN = ["weg", "provincie"] as const;
type GroepeerOp = (typeof TRAFFIC_GROEPEN)[number];

const VILD = { source: SOURCE, breakerKey: "ndw-gdr" };
const PDOK = { source: SOURCE, breakerKey: "ndw-pdok" };
const NEAR_KM = 15;

export interface TrafficRow {
  id: string;
  soort: Soort;
  /** what happens: the records' DATEX *Type values (stationaryTraffic, laneClosures, …), else their record types */
  wat: string[];
  opmerking?: string;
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
  /** has an Accident record, also when the soort is file */
  _ongeval: boolean;
  /** has an AbnormalTraffic record: slow or stationary traffic, also when the soort is not file */
  _traag: boolean;
}

interface Snapshot {
  tijd: string | null;
  rows: TrafficRow[];
}

/** DATEX causeType codes in Dutch; an unlisted code is shown as it is. */
const CAUSE: Record<string, string> = {
  roadMaintenance: "wegwerkzaamheden",
  accident: "ongeval",
  earlierIncident: "eerder incident",
  obstruction: "obstakel",
  poorWeather: "slecht weer",
  infrastructureDamage: "schade aan de weg",
  vehicleObstruction: "voertuig op de weg",
  roadsideEvent: "evenement",
  other: "overig",
};

function cause(s: Situation): string | null {
  if (s.oorzaakTekst !== null) return s.oorzaakTekst;
  return s.oorzaak === null ? null : (CAUSE[s.oorzaak] ?? s.oorzaak);
}

export function localIso(s: string | null): string | null {
  const ms = isoMs(s);
  return ms === null ? null : amsterdamIso(ms);
}

export function place(p: VildPoint | undefined): string | null {
  return p ? (p.eerste ?? p.naam) : null;
}

export function codesOf(list: readonly Situation[]): number[] {
  const set = new Set<number>();
  for (const s of list) {
    if (s.alertc.primair !== null) set.add(s.alertc.primair);
    if (s.alertc.secundair !== null) set.add(s.alertc.secundair);
  }
  return [...set];
}

/** An accident with a jam is one situation of soort file: wat still names the accident. */
function what(s: Situation, accident: boolean): string[] {
  const wat = s.details.length > 0 ? s.details : [...new Set(s.types)];
  return accident && s.soort !== "ongeval" && !wat.includes("Accident") ? [...wat, "Accident"] : wat;
}

function toRow(s: Situation, vild: Map<number, VildPoint>): TrafficRow {
  const p = s.alertc.primair === null ? undefined : vild.get(s.alertc.primair);
  const q = s.alertc.secundair === null ? undefined : vild.get(s.alertc.secundair);
  const weg = p?.weg ?? null;
  const ook = q?.weg && q.weg !== weg ? { ookWeg: q.weg } : {};
  const accident = s.types.includes("Accident");
  return {
    id: s.id,
    soort: s.soort,
    wat: what(s, accident),
    ...(s.opmerking === null ? {} : { opmerking: s.opmerking }),
    weg,
    ...ook,
    van: place(p),
    tot: place(q),
    richting: s.alertc.richting,
    vertragingMin: s.vertragingS === null ? null : Math.round(s.vertragingS / 60),
    fileKm: s.fileLengteM === null ? null : Math.round(s.fileLengteM / 100) / 10,
    sinds: localIso(s.start),
    oorzaak: cause(s),
    lat: s.lat,
    lon: s.lon,
    _start: isoMs(s.start) ?? 0,
    _onbekend: s.alertc.primair !== null && p === undefined,
    _ongeval: accident,
    _traag: s.types.includes("AbnormalTraffic"),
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
  return yield* (yield* Cache).cached({ source: SOURCE, key: "traffic:v3", ttlSeconds: 60, staleSeconds: 600 }, loadSnapshot());
});

export interface TrafficInput {
  wegnummer?: string;
  provincie?: Provincie;
  bij?: string;
  soort: Filter;
  groepeerOp?: GroepeerOp;
  limit: number;
}

function onRoad(rows: TrafficRow[], wegnummer: string | undefined): TrafficRow[] {
  if (wegnummer === undefined) return rows;
  const key = roadKey(wegnummer);
  return rows.filter((r) => (r.weg !== null && roadKey(r.weg) === key) || (r.ookWeg !== undefined && roadKey(r.ookWeg) === key));
}

/** ongeval also finds a file that has an accident. */
function ofSoort(rows: TrafficRow[], soort: Filter): TrafficRow[] {
  if (soort === "alles") return rows;
  return rows.filter((r) => r.soort === soort || (soort === "ongeval" && r._ongeval));
}

const provinceArea = Effect.fn("ndw.provinceArea")(function* (p: Provincie) {
  // the prefix: Utrecht and Groningen are also gemeenten
  return yield* locateArea(PDOK, `provincie ${officialProvince(p)}`);
});

function inArea(r: TrafficRow, area: Area): boolean {
  if (r.lat === null || r.lon === null) return false;
  const [x0, y0, x1, y1] = area.bbox;
  return r.lon >= x0 && r.lon <= x1 && r.lat >= y0 && r.lat <= y1 && inPoly(r.lon, r.lat, area.geometry);
}

const inProvince = Effect.fn("ndw.inProvince")(function* (rows: TrafficRow[], provincie: Provincie | undefined) {
  if (provincie === undefined) return rows;
  const area = yield* provinceArea(provincie);
  return rows.filter((r) => inArea(r, area));
});

type Grouping = { groepen: Groep[]; fout?: string };

/** A province whose outline can't be had (PDOK down, no polygon) is left out: its rows fall in onbekend. */
const provinceOrNull = Effect.fn("ndw.provinceOrNull")(function* (p: Provincie) {
  return yield* provinceArea(p).pipe(
    Effect.map((a) => [p, a] as const),
    Effect.catch(() => Effect.succeed(p)),
  );
});

/** Per province, through the same outlines as the provincie filter (cached a week): 12 lookups when cold. */
const byProvince = Effect.fn("ndw.byProvince")(function* (rows: TrafficRow[]) {
  const got = yield* Effect.forEach(PROVINCIES, provinceOrNull, { concurrency: 4 });
  const areas = got.filter((x) => typeof x !== "string");
  const failed = got.filter((x) => typeof x === "string");
  // 12 provinces per row: a small constant, and the bbox check skips most polygons
  const groepen = groups(rows, (r) => areas.find(([, a]) => inArea(r, a))?.[0] ?? ONBEKEND);
  const fout = failed.length === 0 ? {} : { fout: `provincie outline unavailable (${failed.join(", ")}): their situations are in onbekend` };
  return { groepen, ...fout } satisfies Grouping;
});

/** With a wegnummer every row is on that road (as weg or ookWeg): group them all under it. */
function byRoad(rows: TrafficRow[], wegnummer: string | undefined): Grouping {
  const asked = wegnummer === undefined ? undefined : roadKey(wegnummer);
  return { groepen: groups(rows, (r) => asked ?? (r.weg === null ? ONBEKEND : roadKey(r.weg))) };
}

/** The first `limit` groups, plus onbekend (always last) so the groups still add up to aantal. */
function capped(g: Grouping, limit: number) {
  const last = g.groepen.at(-1);
  const keep = last?.groep === ONBEKEND && g.groepen.length > limit ? [...g.groepen.slice(0, limit), last] : g.groepen.slice(0, limit);
  return { aantalGroepen: g.groepen.length, ...g, groepen: keep };
}

const grouped = Effect.fn("ndw.grouped")(function* (rows: TrafficRow[], i: TrafficInput) {
  if (i.groepeerOp === undefined) return { situaties: rows.slice(0, i.limit).map(shown) };
  return capped(i.groepeerOp === "weg" ? byRoad(rows, i.wegnummer) : yield* byProvince(rows), i.limit);
});

const near = Effect.fn("ndw.near")(function* (rows: TrafficRow[], bij: string | undefined) {
  if (bij === undefined) return { rows };
  const at = yield* locate(PDOK, bij);
  return { rows: nearest(rows, at, NEAR_KM, (r) => r, (r, afstandKm): TrafficRow => ({ ...r, afstandKm })), bij: placeUsed(at) };
});

function shown(r: TrafficRow): Omit<TrafficRow, "_start" | "_onbekend" | "_ongeval" | "_traag"> {
  const { _start, _onbekend, _ongeval, _traag, ...rest } = r;
  return rest;
}

/** No jam is not "nothing reported": say what else in the same place reports slow traffic (`here`: every soort). */
function noJam(here: readonly TrafficRow[]): string {
  const n = here.filter((r) => r._traag && r.soort !== "file").length;
  if (n === 0) return "No jams reported here now.";
  const what = n === 1 ? "roadworks or accident here reports" : "roadworks or accidents here report";
  return `No jams reported here now. ${n} ${what} slow or stationary traffic without a delay or queue length (soort alles).`;
}

function notes(rows: readonly TrafficRow[], t: Totalen, none: string | undefined): { let?: string[] } {
  const out: string[] = none === undefined ? [] : [none];
  const n = rows.filter((r) => r._onbekend).length;
  if (n > 0) out.push(`${n} situation(s) have an AlertC code VILD doesn't know: weg and van are null there (lat/lon still given).`);
  const { fileKm, vertragingMin } = t.onbekend;
  if (fileKm > 0 || vertragingMin > 0) {
    out.push(`${fileKm} jam(s) without queue length, ${vertragingMin} without delay: left out of the sums, so fileKmTotaal and vertragingMinTotaal are an ondergrens (lower bound).`);
  }
  return out.length === 0 ? {} : { let: out };
}

/** The NDW docs page of the product (checked 2026-12-20). */
export const TRAFFIC_URL = "https://docs.ndw.nu/producten/situatieberichten-v3/actueel-beeld/";

export const trafficNow = Effect.fn("ndw.trafficNow")(function* (i: TrafficInput) {
  const snap = yield* snapshot();
  const inProv = yield* inProvince(onRoad(snap.rows, i.wegnummer), i.provincie);
  const { rows: here, bij } = yield* near(inProv, i.bij);
  const rows = ofSoort(here, i.soort);
  const none = i.soort === "file" && rows.length === 0 ? noJam(here) : undefined;
  const totalen = totals(rows);
  return {
    ...(bij ? { bij } : {}),
    aantal: rows.length,
    totaalLandelijk: snap.rows.length,
    totalen,
    ...(yield* grouped(rows, i)),
    ...notes(rows, totalen, none),
    bron: `NDW actueel beeld, ${snap.tijd ?? "unknown time"}`,
    url: TRAFFIC_URL,
  };
});
