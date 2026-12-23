/**
 * rdw_parking: one site is often registered more than once (the gemeente's own general parking row next to the former
 * and the present operator). Active registrations with the same comparable name are one row.
 */
import type { Area, AreaRow } from "./parking-rows.ts";
import { siteName } from "./parking-soort.ts";

/** The registration to keep first: one with a capacity, then the newest, then by id to be stable. */
function preference(a: Area, b: Area): number {
  return Number(Boolean(b.row.capaciteit)) - Number(Boolean(a.row.capaciteit)) || b.start.localeCompare(a.start) || a.row.areaId.localeCompare(b.row.areaId);
}

/** How `ookAls` names a registration: its id, and its capacity when that differs from the kept one. */
function alias(other: AreaRow, kept: AreaRow): string {
  return other.capaciteit && other.capaciteit !== kept.capaciteit ? `${other.areaId} (${other.capaciteit})` : other.areaId;
}

function one(group: Area[]): AreaRow {
  const [first, ...others] = group.sort(preference);
  const kept = (first as Area).row;
  if (others.length === 0) return kept;
  // coordinates hang on one registration's id; they are the site's
  const located = kept.lat === null ? others.find((o) => o.row.lat !== null)?.row : undefined;
  return {
    ...kept,
    ...(located ? { lat: located.lat, lon: located.lon } : {}),
    ookAls: others.map((o) => alias(o.row, kept)).sort().join(", "),
  };
}

/** The areas with double registrations folded into one row, and how many were folded away. Ended areas stay apart. */
export function mergeSites(areas: readonly Area[], gemeente: string): { rows: AreaRow[]; merged: number } {
  const groups = new Map<string, Area[]>();
  const apart: AreaRow[] = [];
  for (const a of areas) {
    const site = a.row.actief && a.row.naam !== null ? siteName(a.row.naam, gemeente) : "";
    if (site === "") {
      apart.push(a.row);
      continue;
    }
    const group = groups.get(site);
    if (group) group.push(a);
    else groups.set(site, [a]);
  }
  const rows = [...apart, ...Array.from(groups.values(), one)];
  return { rows, merged: areas.length - rows.length };
}
