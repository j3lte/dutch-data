/**
 * ndw_bridge_openings: bridge openings now and planned, from NDW's bridge planning feed (DATEX II, one situation per
 * opening, keyed by the bridge's RIS index code). The feed has no bridge names: the nearest FIS bridge within 150 m
 * names it, else the VILD name of its AlertC code (rare), else none. Openings are cached as one value per minute.
 */
import { Clock, Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { amsterdamIso } from "../../lib/dates.ts";
import { km, nearest as nearestRows } from "../../lib/geo.ts";
import { norm } from "../../lib/text.ts";
import { firstText } from "../../lib/xml-scan.ts";
import { type FisObject, fisList } from "../shared/fis.ts";
import { locate, placeUsed } from "../shared/pdok.ts";
import { vildPoints } from "../shared/vild.ts";
import { type Situation, situations } from "./datex.ts";
import { feedXml, SOURCE } from "./feed.ts";
import { isoMs } from "./traffic.ts";

const FIS_CALLER = { source: SOURCE, breakerKey: "ndw-fis" };
const VILD = { source: SOURCE, breakerKey: "ndw-gdr" };
const PDOK = { source: SOURCE, breakerKey: "ndw-pdok" };
const NAME_M = 150;
const NEAR_KM = 15;
const NEXT = 5;
// an opening without end time older than this is most likely never closed in the feed
const STALE_MS = 2 * 3_600_000;
// 0.01° cells: ~1.1 km north-south, ~0.7 km east-west here, so a 150 m search needs the 3×3 cells around a point
const CELL = 100;

interface Opening {
  start: number;
  eind: number | null;
  zeker: boolean;
}

export interface Brug {
  naam: string | null;
  naamBron: string | null;
  ris: string;
  lat: number | null;
  lon: number | null;
  afstandKm?: number;
}

interface Group {
  brug: Brug;
  openingen: Opening[];
}

interface Snapshot {
  tijd: string | null;
  groups: Group[];
}

function cellKey(lat: number, lon: number): string {
  return `${Math.floor(lat * CELL)}:${Math.floor(lon * CELL)}`;
}

/** FIS bridges per grid cell, built once per refresh: the name lookup stays O(openings). */
function grid(bridges: readonly FisObject[]): Map<string, FisObject[]> {
  const out = new Map<string, FisObject[]>();
  for (const b of bridges) {
    if (b.lat === null || b.lon === null) continue;
    const k = cellKey(b.lat, b.lon);
    const list = out.get(k);
    if (list) list.push(b);
    else out.set(k, [b]);
  }
  return out;
}

function nearest(cells: Map<string, FisObject[]>, lat: number, lon: number): { b: FisObject; m: number } | null {
  let best: { b: FisObject; m: number } | null = null;
  const [y, x] = [Math.floor(lat * CELL), Math.floor(lon * CELL)];
  // 3×3 cells, a small constant
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      for (const b of cells.get(`${y + dy}:${x + dx}`) ?? []) {
        const m = km({ lat, lon }, { lat: b.lat ?? 0, lon: b.lon ?? 0 }) * 1000;
        if (m <= NAME_M && (best === null || m < best.m)) best = { b, m };
      }
    }
  }
  return best;
}

function group(list: readonly Situation[]): Map<string, { s: Situation; openingen: Opening[] }> {
  const out = new Map<string, { s: Situation; openingen: Opening[] }>();
  for (const s of list) {
    const start = isoMs(s.start);
    if (start === null) continue;
    const ris = s.extern ?? s.id;
    const o = { start, eind: isoMs(s.eind), zeker: s.zeker };
    const g = out.get(ris);
    if (g) g.openingen.push(o);
    else out.set(ris, { s, openingen: [o] });
  }
  return out;
}

function named(ris: string, s: Situation, cells: Map<string, FisObject[]>, vildName: string | null): Brug {
  const base = { ris, lat: s.lat, lon: s.lon };
  const fis = s.lat !== null && s.lon !== null ? nearest(cells, s.lat, s.lon) : null;
  if (fis) return { naam: fis.b.naam, naamBron: `FIS (nearest, ${Math.round(fis.m)} m)`, ...base };
  if (vildName) return { naam: vildName, naamBron: "VILD", ...base };
  return { naam: null, naamBron: null, ...base };
}

const loadSnapshot = Effect.fn("ndw.bridgeSnapshot")(function* () {
  const xml = yield* feedXml("planningsfeed_brugopeningen");
  const groups = group(situations(xml));
  const codes = [...groups.values()].flatMap(({ s }) => (s.alertc.primair === null ? [] : [s.alertc.primair]));
  const [bridges, vild] = yield* Effect.all([fisList(FIS_CALLER, "bridge"), vildPoints(VILD, codes)], { concurrency: 2 });
  const cells = grid(bridges);
  const out: Group[] = [];
  for (const [ris, { s, openingen }] of groups) {
    const p = s.alertc.primair === null ? undefined : vild.get(s.alertc.primair);
    out.push({ brug: named(ris, s, cells, p ? (p.eerste ?? p.naam) : null), openingen });
  }
  return { tijd: firstText(xml, "com:publicationTime") ?? null, groups: out } satisfies Snapshot;
});

const snapshot = Effect.fn("ndw.bridges")(function* () {
  return yield* (yield* Cache).cached({ source: SOURCE, key: "bridges:v1", ttlSeconds: 60, staleSeconds: 600 }, loadSnapshot());
});

export interface BridgeInput {
  naam?: string;
  bij?: string;
  limit: number;
}

interface Row {
  brug: Brug;
  nuOpen: boolean;
  /** open without an end time for more than 2 hours: probably closed long ago, the feed never said so */
  openSinds?: string;
  openingen: { van: string; tot: string | null }[];
  _next: number;
}

function isOpen(o: Opening, now: number): boolean {
  return o.zeker && o.start <= now && (o.eind === null || o.eind > now);
}

function staleSince(openingen: readonly Opening[], now: number): { openSinds?: string } {
  const old = openingen.find((o) => o.eind === null && isOpen(o, now) && now - o.start > STALE_MS);
  return old ? { openSinds: amsterdamIso(old.start) } : {};
}

function upcoming(o: Opening, now: number): boolean {
  return o.eind === null ? o.zeker : o.eind > now;
}

function toRow(g: Group, now: number): Row | null {
  const next = g.openingen.filter((o) => upcoming(o, now)).sort((a, b) => a.start - b.start);
  const first = next[0];
  if (!first) return null;
  const openingen = next.slice(0, NEXT).map((o) => ({ van: amsterdamIso(o.start), tot: o.eind === null ? null : amsterdamIso(o.eind) }));
  const nuOpen = g.openingen.some((o) => isOpen(o, now) && (o.eind !== null || now - o.start <= STALE_MS));
  return { brug: g.brug, nuOpen, ...staleSince(g.openingen, now), openingen, _next: first.start };
}

function byOpen(a: Row, b: Row): number {
  return Number(b.nuOpen) - Number(a.nuOpen) || a._next - b._next;
}

/** Every word of the query starts a word of the name ("juli" finds Julianabrug; accents and case ignored). */
function nameMatch(query: string | undefined): (r: Row) => boolean {
  if (query === undefined) return () => true;
  const words = norm(query).split(/[\s'-]+/).filter(Boolean);
  return (r) => {
    const tokens = norm(r.brug.naam ?? "").split(/[\s'-]+/);
    return words.every((w) => tokens.some((t) => t.startsWith(w)));
  };
}

const near = Effect.fn("ndw.bridgesNear")(function* (rows: Row[], bij: string | undefined) {
  if (bij === undefined) return { hits: rows };
  const at = yield* locate(PDOK, bij);
  return { hits: nearestRows(rows, at, NEAR_KM, (r) => r.brug, (r, afstandKm): Row => ({ ...r, brug: { ...r.brug, afstandKm } })), bij: placeUsed(at) };
});

function staleNote(rows: readonly Row[]): { let?: string[] } {
  const n = rows.filter((r) => r.openSinds !== undefined).length;
  return n === 0 ? {} : { let: [`${n} bridge(s) open for more than 2 hours without an end time (openSinds): the feed probably missed the closing, so nuOpen is false there.`] };
}

function shown(r: Row): Omit<Row, "_next"> {
  const { _next, ...rest } = r;
  return rest;
}

function feedTime(tijd: string | null): string {
  const ms = isoMs(tijd);
  return ms === null ? "unknown time" : amsterdamIso(ms);
}

/** The NDW docs page of the feed (checked 2026-12-20). */
export const BRIDGES_URL = "https://docs.ndw.nu/producten/situatieberichten-v3/planningsfeed-brugopeningen/";

export const bridgeOpeningsAt = Effect.fn("ndw.bridgeOpeningsAt")(function* (i: BridgeInput, now: number) {
  const snap = yield* snapshot();
  const rows = snap.groups
    .flatMap((g) => toRow(g, now) ?? [])
    .filter(nameMatch(i.naam))
    .sort(byOpen);
  const { hits, bij } = yield* near(rows, i.bij);
  return {
    ...(bij ? { bij } : {}),
    aantal: hits.length,
    bruggen: hits.slice(0, i.limit).map(shown),
    ...staleNote(hits),
    bron: `NDW planningsfeed brugopeningen, ${feedTime(snap.tijd)}`,
    url: BRIDGES_URL,
  };
});

export const bridgeOpenings = Effect.fn("ndw.bridgeOpenings")(function* (i: BridgeInput) {
  return yield* bridgeOpeningsAt(i, yield* Clock.currentTimeMillis);
});
