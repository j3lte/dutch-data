/** rdw_parking: the joined rows of the registry → the rows of the answer. Pure. */
import type { Row } from "./client.ts";
import { rdwDate } from "./dates.ts";
import { textOrNull, toNum } from "./fields.ts";
import type { Beheerder } from "./parking-gemeente.ts";
import { classifyParkeren, type ParkeerKlasse } from "./parking-soort.ts";

export interface AreaRow {
  areaId: string;
  naam: string | null;
  gebruik: string | null;
  capaciteit: number | null;
  laadpunten: number | null;
  maxHoogteCm: number | null;
  lat: number | null;
  lon: number | null;
  actief: boolean;
  einde: string | null;
  exploitant: string | null;
  ookAls: string | null;
}

/** An answer row with what only the selection and merging need. */
export interface Area {
  row: AreaRow;
  /** Start of the newest period, `YYYYMMDD`; "" when unknown. */
  start: string;
  /** What a PARKEREN area is; null when the usage id already says it, or nothing is classified. */
  klasse: ParkeerKlasse | null;
}

/** One area of the registry's list, with the garage list's coordinates when it has them. */
export interface Entry {
  manager: string;
  areaId: string;
  /** The usage id; several are joined ("BETAALDP, GPK"). */
  usage: string | null;
  name: string | null;
  lat: number | null;
  lon: number | null;
}

export interface Joined {
  specs: ReadonlyMap<string, Row>;
  gebied: ReadonlyMap<string, Row>;
  beheerders: ReadonlyMap<string, Beheerder>;
  today: string;
}

const SEPARATORS = /^[\s_-]+/;

/** The key of a row: an areaid alone is not unique. */
export function rowPair(r: Row): string {
  return `${String(r.areamanagerid ?? "")}|${String(r.areaid ?? "")}`;
}

function coord(location: unknown, axis: "latitude" | "longitude"): number | null {
  return location && typeof location === "object" ? toNum((location as Record<string, unknown>)[axis]) : null;
}

function addUsage(e: Entry, usage: string | null, name: string | null): void {
  e.name ??= name;
  if (usage !== null && usage !== e.usage) e.usage = e.usage === null ? usage : `${e.usage}, ${usage}`;
}

/**
 * The areas of the registry, keyed on (manager, area): it has one row per usage of an area. The garage list only gives
 * coordinates: what is only there is not listed (mostly the same garages under an id that is gone from the registry).
 */
export function entriesOf(areas: readonly Row[], garages: readonly Row[]): Map<string, Entry> {
  const m = new Map<string, Entry>();
  for (const r of areas) {
    const key = rowPair(r);
    const usage = textOrNull(r.usageid);
    const name = textOrNull(r.areaname);
    const known = m.get(key);
    if (known) addUsage(known, usage, name);
    else m.set(key, { manager: String(r.areamanagerid), areaId: String(r.areaid), usage, name, lat: null, lon: null });
  }
  for (const r of garages) {
    const e = m.get(rowPair(r));
    if (!e) continue;
    e.lat = coord(r.location, "latitude");
    e.lon = coord(r.location, "longitude");
  }
  return m;
}

/** The newest row per (manager, area): specifications and areas are kept per period. */
export function newest(rows: readonly Row[], stamp: string): Map<string, Row> {
  const m = new Map<string, Row>();
  for (const r of rows) {
    const key = rowPair(r);
    const cur = m.get(key);
    if (!cur || String(r[stamp] ?? "") >= String(cur[stamp] ?? "")) m.set(key, r);
  }
  return m;
}

/** The registered name without the area's own id in front ("GAR002KVD Garage Kop van Diemen"), else the description, else the id. */
function nameOf(e: Entry, desc: string | null): string | null {
  if (e.name === null) return desc;
  if (!e.name.startsWith(e.areaId)) return e.name;
  const rest = e.name.slice(e.areaId.length);
  if (rest !== "" && !SEPARATORS.test(rest)) return e.name;
  return rest.replace(SEPARATORS, "") || (desc ?? e.name);
}

function areaOf(e: Entry, j: Joined, classify: boolean): Area {
  const key = `${e.manager}|${e.areaId}`;
  const spec = j.specs.get(key) ?? {};
  const area = j.gebied.get(key) ?? {};
  const einde = rdwDate(area.enddatearea);
  const hoogte = toNum(spec.maximumvehicleheight);
  const desc = textOrNull(area.areadesc);
  return {
    row: {
      areaId: e.areaId,
      naam: nameOf(e, desc),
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
      ookAls: null,
    },
    start: textOrNull(area.startdatearea) ?? "",
    klasse: classify && e.usage === "PARKEREN" ? classifyParkeren([e.name, desc]) : null,
  };
}

export function areasOf(entries: Iterable<Entry>, j: Joined, classify: boolean): Area[] {
  return Array.from(entries, (e) => areaOf(e, j, classify));
}
