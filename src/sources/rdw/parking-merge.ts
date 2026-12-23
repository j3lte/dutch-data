/**
 * rdw_parking: one site is often registered more than once (the gemeente's own general parking row next to the former
 * and the present operator). Active registrations with the same comparable name are one row.
 */
import { pushTo } from "../../lib/multimap.ts";
import type { Area, AreaRow, Site } from "./parking-rows.ts";
import { siteName } from "./parking-soort.ts";

/** The registration to keep first: one with a capacity, then the newest, then by id to be stable. */
function preference(a: Area, b: Area): number {
  return Number(Boolean(b.row.capaciteit)) - Number(Boolean(a.row.capaciteit)) || b.start.localeCompare(a.start) || a.row.areaId.localeCompare(b.row.areaId);
}

/** How `ookAls` names a registration: its id, with its manager when the kept one has the same id, and its capacity when that differs. */
function alias(other: AreaRow, kept: AreaRow): string {
  const details = [other.areaId === kept.areaId ? other.exploitant : null, other.capaciteit !== kept.capaciteit ? other.capaciteit : null].filter(Boolean);
  return details.length > 0 ? `${other.areaId} (${details.join(", ")})` : other.areaId;
}

function one(group: Area[]): Site {
  const [first, ...others] = group.sort(preference);
  const { row: kept, ref } = first as Area;
  if (others.length === 0) return { row: kept, refs: [ref] };
  return {
    row: { ...kept, ookAls: others.map((o) => alias(o.row, kept)).sort().join(", ") },
    refs: [ref, ...others.map((o) => o.ref)],
  };
}

/** The areas with double registrations folded into one site, and how many were folded away. Ended areas stay apart. */
export function mergeSites(areas: readonly Area[], gemeente: string): { sites: Site[]; merged: number } {
  const groups = new Map<string, Area[]>();
  const apart: Site[] = [];
  for (const a of areas) {
    const name = a.row.actief && a.row.naam !== null ? siteName(a.row.naam, gemeente) : "";
    if (name === "") apart.push(one([a]));
    else pushTo(groups, name, a);
  }
  const sites = [...apart, ...Array.from(groups.values(), one)];
  return { sites, merged: areas.length - sites.length };
}
