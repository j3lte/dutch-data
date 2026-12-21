/**
 * rdw_parking: parking areas and garages of a gemeente. RDW's parking sets are keyed on (areamanagerid, areaid): an
 * areaid alone is not unique (two managers may both use "P1"), so every join below goes through that pair. Operator
 * garages (Q-Park, Interparking) are listed under the operator's areamanagerid with the gemeente id as areaid prefix
 * (`344_P2`), their geo rows in the garage list and their specifications under the operator id.
 */
import { Clock, Effect } from "effect";
import type { AppConfig } from "../../core/config.ts";
import { fromPure, type SourceUnavailable, type ToolInputError, type UpstreamError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { dayAt } from "../../lib/dates.ts";
import { sqlString } from "../../lib/sql.ts";
import { soql, type Row } from "./client.ts";
import { datasetPage, type DatasetKey } from "./datasets.ts";
import { rdwDate } from "./dates.ts";
import { inList, selectOf, textOrNull, toNum, type Field } from "./fields.ts";
import { beheerderRows, byId, resolveGemeente, type Beheerder } from "./parking-gemeente.ts";

const DAY_SECONDS = 86_400;
const WEEK_SECONDS = 7 * DAY_SECONDS;
/** The busiest gemeente has about 620 areas; the bound only guards against a surprise. */
const AREA_LIMIT = 2_000;
const MANAGER_LIMIT = 2_000;
const JOIN_LIMIT = 5_000;
/** Above this many areas of one manager the join asks for the whole manager instead of an `in` list. */
const IN_LIST_MAX = 100;

export const SOORTEN = ["garage", "parkride", "betaald", "vergunning", "alle"] as const;
export type Soort = (typeof SOORTEN)[number];

/** Soort → RDW usage ids (`alle`: no usage filter, the usage id is returned raw). */
const USAGE: Readonly<Record<Soort, readonly string[]>> = {
  garage: ["GARAGEP"],
  parkride: ["PARKRIDE"],
  betaald: ["BETAALDP"],
  vergunning: ["VERGUNP", "VERGUNZ"],
  alle: [],
};
/** Only these soorten include the garage list with coordinates. */
const WITH_GARAGE_LIST: ReadonlySet<Soort> = new Set<Soort>(["garage", "alle"]);

const GEO_NOTE = "Coordinates and operator garages come from RDW's garage list, last updated 2025-03-03: newer garages can be missing.";

export interface ParkingInput {
  gemeente: string;
  soort: Soort;
  limit: number;
  ookBeeindigd: boolean;
}

export interface ParkingResult {
  gemeente: { naam: string; areamanagerid: string };
  soort: Soort;
  totaal: number;
  afgekapt?: true;
  gebieden: Record<string, unknown>[];
  noot?: string;
  bron: string[];
}

/** One area, from the gemeente's own list and/or the garage list. */
interface Entry {
  manager: string;
  areaId: string;
  usage: string | null;
  name: string | null;
  lat: number | null;
  lon: number | null;
  geoEnd: string | null;
}

const SPEC_FIELDS: readonly Field[] = [
  { key: "capaciteit", col: "capacity", kind: "n" },
  { key: "laadpunten", col: "chargingpointcapacity", kind: "n" },
  { key: "maxHoogteCm", col: "maximumvehicleheight", kind: "n" },
];

function pair(manager: string, areaId: string): string {
  return `${manager}|${areaId}`;
}

function rowPair(r: Row): string {
  return pair(String(r.areamanagerid ?? ""), String(r.areaid ?? ""));
}

function coord(location: unknown, axis: "latitude" | "longitude"): number | null {
  return location && typeof location === "object" ? toNum((location as Record<string, unknown>)[axis]) : null;
}

/** The areas of the gemeente's list and the garage list as one set, keyed on (manager, area). */
export function entriesOf(areas: readonly Row[], garages: readonly Row[]): Map<string, Entry> {
  const m = new Map<string, Entry>();
  for (const r of areas) {
    m.set(rowPair(r), { manager: String(r.areamanagerid), areaId: String(r.areaid), usage: textOrNull(r.usageid), name: textOrNull(r.areaname), lat: null, lon: null, geoEnd: null });
  }
  for (const r of garages) {
    const key = rowPair(r);
    const cur = m.get(key);
    const geo = { name: textOrNull(r.areadesc), lat: coord(r.location, "latitude"), lon: coord(r.location, "longitude"), geoEnd: typeof r.enddataarea === "string" ? r.enddataarea : null };
    m.set(key, cur ? { ...cur, name: cur.name ?? geo.name, lat: geo.lat, lon: geo.lon, geoEnd: geo.geoEnd } : { manager: String(r.areamanagerid), areaId: String(r.areaid), usage: textOrNull(r.usageid), ...geo });
  }
  return m;
}

/** `(areamanagerid = 'M' AND areaid in (…))` per manager, or the whole manager when it has many areas; OR-ed. */
export function joinWhere(entries: Iterable<Entry>): string {
  const ids = new Map<string, string[]>();
  for (const e of entries) {
    const list = ids.get(e.manager);
    if (list) list.push(e.areaId);
    else ids.set(e.manager, [e.areaId]);
  }
  return [...ids]
    .map(([manager, areas]) => {
      const m = `areamanagerid = ${sqlString(manager)}`;
      return areas.length > IN_LIST_MAX ? m : `(${m} AND ${inList("areaid", areas)})`;
    })
    .join(" OR ");
}

/** The newest row per (manager, area): specifications are kept per period. */
function newest(rows: readonly Row[], stamp: string): Map<string, Row> {
  const m = new Map<string, Row>();
  for (const r of rows) {
    const key = rowPair(r);
    const cur = m.get(key);
    if (!cur || String(r[stamp] ?? "") >= String(cur[stamp] ?? "")) m.set(key, r);
  }
  return m;
}

interface Joined {
  specs: ReadonlyMap<string, Row>;
  gebied: ReadonlyMap<string, Row>;
  beheerders: ReadonlyMap<string, Beheerder>;
  today: string;
}

function areaRow(e: Entry, j: Joined): Record<string, unknown> {
  const key = pair(e.manager, e.areaId);
  const spec = j.specs.get(key) ?? {};
  const area = j.gebied.get(key) ?? {};
  const einde = rdwDate(area.enddatearea ?? e.geoEnd);
  const hoogte = toNum(spec.maximumvehicleheight);
  return {
    areaId: e.areaId,
    naam: e.name ?? textOrNull(area.areadesc),
    gebruik: e.usage,
    capaciteit: toNum(spec.capacity),
    laadpunten: toNum(spec.chargingpointcapacity),
    // RDW writes 0 for "unknown"
    maxHoogteCm: hoogte === 0 ? null : hoogte,
    lat: e.lat,
    lon: e.lon,
    actief: einde === null || einde >= j.today,
    einde,
    exploitant: j.beheerders.get(e.manager)?.naam ?? null,
  };
}

function byName(a: Record<string, unknown>, b: Record<string, unknown>): number {
  return String(a.naam ?? a.areaId).localeCompare(String(b.naam ?? b.areaId), "nl");
}

/** Joined rows → the answer rows: ended areas out (unless asked), sorted by name, cut at `limit`. Pure. */
export function areaRows(entries: ReadonlyMap<string, Entry>, j: Joined, input: Pick<ParkingInput, "limit" | "ookBeeindigd">): { rows: Record<string, unknown>[]; totaal: number } {
  const all = [...entries.values()].map((e) => areaRow(e, j)).filter((r) => input.ookBeeindigd || r.actief === true);
  all.sort(byName);
  return { rows: all.slice(0, input.limit), totaal: all.length };
}

function cacheOf(ttlSeconds: number, key: string): { key: string; ttlSeconds: number } {
  return { key, ttlSeconds };
}

const firstRound = Effect.fn("rdw.parking.first")(function* (manager: string, soort: Soort): Effect.fn.Return<{ areas: Row[]; garages: Row[] }, UpstreamError | SourceUnavailable, Upstream | AppConfig> {
  const usage = USAGE[soort];
  const m = `areamanagerid = ${sqlString(manager)}`;
  const [areas, garages] = yield* Effect.all(
    [
      soql(
        "parkeergebied",
        { select: "areamanagerid,areaid,usageid,areaname", where: usage.length > 0 ? `${m} AND ${inList("usageid", usage)}` : m, order: "areaid", limit: AREA_LIMIT },
        { cache: cacheOf(DAY_SECONDS, `parking:areas:${manager}:${soort}`) },
      ),
      WITH_GARAGE_LIST.has(soort)
        ? soql(
            "garagesGeo",
            { select: "areamanagerid,areaid,areadesc,usageid,location,enddataarea", where: `${m} OR starts_with(areaid, ${sqlString(`${manager}_`)})`, limit: AREA_LIMIT },
            { cache: cacheOf(DAY_SECONDS, `parking:garages:${manager}`) },
          )
        : Effect.succeed<Row[]>([]),
    ],
    { concurrency: 2 },
  );
  return { areas, garages };
});

const secondRound = Effect.fn("rdw.parking.second")(function* (manager: string, soort: Soort, entries: ReadonlyMap<string, Entry>): Effect.fn.Return<{ specs: Row[]; gebied: Row[] }, UpstreamError | SourceUnavailable, Upstream | AppConfig> {
  if (entries.size === 0) return { specs: [], gebied: [] };
  const where = joinWhere(entries.values());
  const [specs, gebied] = yield* Effect.all(
    [
      soql("specificaties", { select: selectOf(SPEC_FIELDS, "areamanagerid", "areaid", "startdatespecifications"), where, limit: JOIN_LIMIT }, { cache: cacheOf(DAY_SECONDS, `parking:specs:${manager}:${soort}`) }),
      soql("gebied", { select: "areamanagerid,areaid,areadesc,startdatearea,enddatearea", where, limit: JOIN_LIMIT }, { cache: cacheOf(DAY_SECONDS, `parking:gebied:${manager}:${soort}`) }),
    ],
    { concurrency: 2 },
  );
  return { specs, gebied };
});

const managers = Effect.fn("rdw.parking.managers")(function* (): Effect.fn.Return<Beheerder[], UpstreamError | SourceUnavailable, Upstream | AppConfig> {
  const rows = yield* soql("gebiedsbeheerder", { select: "areamanagerid,areamanagerdesc,startdateareamanagerid,enddateareamanagerid", limit: MANAGER_LIMIT }, { cache: cacheOf(WEEK_SECONDS, "parking:managers") });
  return beheerderRows(rows);
});

const BASE_SOURCES: readonly DatasetKey[] = ["gebiedsbeheerder", "parkeergebied", "gebied", "specificaties"];

function sourcesOf(soort: Soort): DatasetKey[] {
  return WITH_GARAGE_LIST.has(soort) ? [...BASE_SOURCES, "garagesGeo"] : [...BASE_SOURCES];
}

export const parkingLookup = Effect.fn("rdw.parking")(function* (input: ParkingInput): Effect.fn.Return<ParkingResult, ToolInputError | UpstreamError | SourceUnavailable, Upstream | AppConfig> {
  const today = dayAt(yield* Clock.currentTimeMillis);
  const list = yield* managers();
  const gemeente = yield* fromPure(() => resolveGemeente(input.gemeente, list, today.replaceAll("-", "")));
  const first = yield* firstRound(gemeente.id, input.soort);
  const entries = entriesOf(first.areas, first.garages);
  const second = yield* secondRound(gemeente.id, input.soort, entries);
  const { rows, totaal } = areaRows(entries, { specs: newest(second.specs, "startdatespecifications"), gebied: newest(second.gebied, "startdatearea"), beheerders: byId(list, today.replaceAll("-", "")), today }, input);
  return {
    gemeente: { naam: gemeente.naam, areamanagerid: gemeente.id },
    soort: input.soort,
    totaal,
    ...(totaal > rows.length ? { afgekapt: true as const } : {}),
    gebieden: rows,
    ...(first.garages.length > 0 ? { noot: GEO_NOTE } : {}),
    bron: sourcesOf(input.soort).map(datasetPage),
  };
});
