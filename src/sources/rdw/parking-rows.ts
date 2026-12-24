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
  /** Where lat/lon come from; null: nowhere. */
  locatie: string | null;
  actief: boolean;
  einde: string | null;
  exploitant: string | null;
  ookAls: string | null;
}

/** An area of the registry: an areaid alone is not unique. */
export interface AreaRef {
  manager: string;
  areaId: string;
}

/** The ids a sub-area may hang under: `A_B_C` → `A_B`, `A`. */
export function ancestors(areaId: string): string[] {
  const out: string[] = [];
  for (let at = areaId.lastIndexOf("_"); at > 0; at = areaId.lastIndexOf("_", at - 1)) out.push(areaId.slice(0, at));
  return out;
}

/** A row of the answer with the registrations behind it, the kept one first. */
export interface Site {
  row: AreaRow;
  refs: readonly AreaRef[];
}

/** An answer row with what only the selection and merging need. */
export interface Area {
  row: AreaRow;
  ref: AreaRef;
  /** Start of the newest period, `YYYYMMDD`; "" when unknown. */
  start: string;
  /** What a PARKEREN area is; null when the usage id already says it, or nothing is classified. */
  klasse: ParkeerKlasse | null;
}

/** One area of the registry's list. */
export interface Entry extends AreaRef {
  /** The usage id; several are joined ("BETAALDP, GPK"). */
  usage: string | null;
  name: string | null;
  /** The NPR ids of its rows, lowercase: an area can have several. */
  uuids: string[];
}

export interface Joined {
  specs: ReadonlyMap<string, Row>;
  gebied: ReadonlyMap<string, Row>;
  beheerders: ReadonlyMap<string, Beheerder>;
  today: string;
}

const SEPARATORS = /^[\s_-]+/;

/** The key of an area, as `rowPair` makes it of a row. */
export function areaKey(ref: AreaRef): string {
  return `${ref.manager}|${ref.areaId}`;
}

/** The key of a row: an areaid alone is not unique. */
export function rowPair(r: Row): string {
  return `${String(r.areamanagerid ?? "")}|${String(r.areaid ?? "")}`;
}

function addRow(e: Entry, usage: string | null, name: string | null, uuid: string | null): void {
  e.name ??= name;
  if (uuid !== null && !e.uuids.includes(uuid)) e.uuids.push(uuid);
  if (usage !== null && usage !== e.usage) e.usage = e.usage === null ? usage : `${e.usage}, ${usage}`;
}

/** The areas of the registry, keyed on (manager, area): it has one row per usage of an area. */
export function entriesOf(areas: readonly Row[]): Map<string, Entry> {
  const m = new Map<string, Entry>();
  for (const r of areas) {
    const key = rowPair(r);
    const usage = textOrNull(r.usageid);
    const name = textOrNull(r.areaname);
    const uuid = textOrNull(r.uuid)?.toLowerCase() ?? null;
    const known = m.get(key);
    if (known) addRow(known, usage, name, uuid);
    else m.set(key, { manager: String(r.areamanagerid), areaId: String(r.areaid), usage, name, uuids: uuid === null ? [] : [uuid] });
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
  const key = areaKey(e);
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
      lat: null,
      lon: null,
      locatie: null,
      actief: einde === null || einde >= j.today,
      einde,
      exploitant: j.beheerders.get(e.manager)?.naam ?? null,
      ookAls: null,
    },
    ref: { manager: e.manager, areaId: e.areaId },
    start: textOrNull(area.startdatearea) ?? "",
    klasse: classify && e.usage === "PARKEREN" ? classifyParkeren([e.name, desc]) : null,
  };
}

export function areasOf(entries: Iterable<Entry>, j: Joined, classify: boolean): Area[] {
  return Array.from(entries, (e) => areaOf(e, j, classify));
}
