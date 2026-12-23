/**
 * rdw_parking: gives the listed rows their lat/lon (and shape). A garage, P+R or lot takes its vehicle entrance, else
 * its own shape; a zone takes a point in its shape, else one in the shape of its parent area. Pure.
 */
import { ancestors, shapeKey, type Point, type Shape } from "./parking-geo.ts";
import type { AreaRef, AreaRow, Site } from "./parking-rows.ts";

/** The usage ids of places with an entrance; every other usage is a zone. */
const SITE_USAGE: ReadonlySet<string> = new Set(["GARAGEP", "PARKRIDE", "CARPOOL", "TERREINP", "PARKEREN"]);
/** WKT characters in one answer: shapes go up to about 50 000 each. */
const WKT_BUDGET = 60_000;
const POINT_NOTE = "lat/lon of a zone is a point inside its largest part, not an address.";

/** What was found; undefined: that request failed, so nothing is known. */
export interface Places {
  shapes: Readonly<Record<string, Shape>> | undefined;
  entrances: ReadonlyMap<string, Point> | undefined;
}

export interface Wanted {
  entrances: AreaRef[];
  shapes: AreaRef[];
}

export interface LocatedRow extends AreaRow {
  vorm?: string | null;
}

export interface Located {
  gebieden: LocatedRow[];
  notes: string[];
}

export function isSite(gebruik: string | null): boolean {
  return gebruik !== null && gebruik.split(", ").some((u) => SITE_USAGE.has(u));
}

/** What to ask for: the entrances of the sites, and the shapes of every row plus, for zones, of their parent areas. */
export function wanted(sites: readonly Site[]): Wanted {
  const entrances: AreaRef[] = [];
  const shapes: AreaRef[] = [];
  for (const { row, refs } of sites) {
    const site = isSite(row.gebruik);
    for (const ref of refs) {
      shapes.push(ref);
      if (site) entrances.push(ref);
      else for (const areaId of ancestors(ref.areaId)) shapes.push({ manager: ref.manager, areaId });
    }
  }
  return { entrances, shapes };
}

interface Place {
  lat: number | null;
  lon: number | null;
  locatie: string | null;
}

const NOWHERE: Place = { lat: null, lon: null, locatie: null };

function first<T>(refs: readonly AreaRef[], at: (ref: AreaRef) => T | undefined): T | undefined {
  for (const ref of refs) {
    const found = at(ref);
    if (found !== undefined) return found;
  }
  return undefined;
}

function placed(p: Point, locatie: string): Place {
  return { lat: p.lat, lon: p.lon, locatie };
}

function parentShape(ref: AreaRef, places: Places): Shape | undefined {
  return first(
    ancestors(ref.areaId).map((areaId) => ({ manager: ref.manager, areaId })),
    (r) => places.shapes?.[shapeKey(r.manager, r.areaId)],
  );
}

/** A merged site's registrations are tried in order: the point hangs on any one of their ids. */
function placeOf(site: Site, own: Shape | undefined, places: Places): Place {
  const atSite = isSite(site.row.gebruik);
  const entrance = atSite ? first(site.refs, (r) => places.entrances?.get(shapeKey(r.manager, r.areaId))) : undefined;
  if (entrance) return placed(entrance, "ingang");
  if (own) return placed(own, own.vlak ? "vlak" : "punt");
  const parent = atSite ? undefined : first(site.refs, (r) => parentShape(r, places));
  return parent ? placed(parent, `oudergebied ${parent.areaId}`) : NOWHERE;
}

/** The shapes within the budget, in row order; the rest null. Returns how many were left out. */
function withinBudget(rows: LocatedRow[]): number {
  let left = WKT_BUDGET;
  let dropped = 0;
  for (const row of rows) {
    const size = row.vorm?.length ?? 0;
    if (size > left) {
      row.vorm = null;
      dropped++;
    } else left -= size;
  }
  return dropped;
}

/** Whether every set that could place this row answered: only then does a missing point mean that there is none. */
function lookedUp(row: LocatedRow, places: Places): boolean {
  return places.shapes !== undefined && (places.entrances !== undefined || !isSite(row.gebruik));
}

function missingNote(rows: readonly LocatedRow[], places: Places): string[] {
  const missing = rows.filter((r) => r.locatie === null && lookedUp(r, places));
  if (missing.length === 0) return [];
  const what = missing.some((r) => isSite(r.gebruik)) ? "entrance or shape" : "shape";
  return [`${missing.length} of ${rows.length} listed areas ${missing.length === 1 ? "has" : "have"} no ${what} in the registry (locatie null).`];
}

function parentNote(rows: readonly LocatedRow[]): string[] {
  const n = rows.filter((r) => r.locatie?.startsWith("oudergebied ")).length;
  if (n === 0) return [];
  return [n === 1 ? "1 sub-area takes the point of its parent area." : `${n} sub-areas take the point of their parent area.`];
}

function droppedNote(dropped: number): string[] {
  if (dropped === 0) return [];
  return [`${dropped} ${dropped === 1 ? "shape is" : "shapes are"} left out (vorm null) to keep the answer small: ask for fewer areas with zoek, or see vormenUrl.`];
}

/** The rows with their point, and with `vorm` when asked, plus the sentences on what the points are and which lack. */
export function locate(sites: readonly Site[], places: Places, vorm: boolean): Located {
  const gebieden: LocatedRow[] = sites.map((site) => {
    const own = first(site.refs, (r) => places.shapes?.[shapeKey(r.manager, r.areaId)]);
    const row: LocatedRow = { ...site.row, ...placeOf(site, own, places) };
    if (vorm) row.vorm = own?.wkt ?? null;
    return row;
  });
  const dropped = vorm ? withinBudget(gebieden) : 0;
  const zonePoint = gebieden.some((r) => r.locatie === "vlak" && !isSite(r.gebruik));
  return { gebieden, notes: [...(zonePoint ? [POINT_NOTE] : []), ...missingNote(gebieden, places), ...parentNote(gebieden), ...droppedNote(dropped)] };
}
