/** rdw_parking: which areas the asked soort lists, and the sentences on what the list leaves out or folds. Pure. */
import { mergeSites } from "./parking-merge.ts";
import type { Area, AreaRow } from "./parking-rows.ts";
import type { ParkeerKlasse } from "./parking-soort.ts";

const UNCLEAR_MAX = 25;

const GEO_NOTE = "Coordinates come from RDW's garage list, last updated 2025-03-03: newer garages have none.";
const ALL_NOTE = "Nothing is merged for soort alle: a site can be listed more than once.";

/** The left-out classes as the note counts them: [class, one, more]. */
const LEFT_OUT: readonly (readonly [ParkeerKlasse, string, string])[] = [
  ["terrein", "lot", "lots"],
  ["parkride", "P+R", "P+R"],
  ["garage", "garage", "garages"],
  ["anders", "other area", "other areas"],
  ["test", "test row", "test rows"],
];
const WANTED_LABEL: Partial<Record<ParkeerKlasse, string>> = { garage: "garage", parkride: "P+R" };

/** An area under general parking whose names do not say whether it is a garage. */
export interface Unclear {
  areaId: string;
  naam: string | null;
  capaciteit: number | null;
  maxHoogteCm: number | null;
  exploitant: string | null;
}

export interface Selection {
  /** The garage or P+R class for PARKEREN areas; undefined for a soort that does not classify. */
  wanted: ParkeerKlasse | undefined;
  /** The gemeente whose double registrations are merged; undefined: nothing is merged. */
  mergeFor: string | undefined;
  all: boolean;
  limit: number;
  ookBeeindigd: boolean;
}

export interface Answer {
  totaal: number;
  afgekapt?: true;
  gebieden: AreaRow[];
  onduidelijk?: Unclear[];
  noot?: string;
}

function byName(a: { naam: string | null; areaId: string }, b: { naam: string | null; areaId: string }): number {
  return (a.naam ?? a.areaId).localeCompare(b.naam ?? b.areaId, "nl");
}

function split(areas: readonly Area[], s: Selection): { listed: Area[]; unclear: Unclear[]; leftOut: Map<ParkeerKlasse, number> } {
  const listed: Area[] = [];
  const unclear: Unclear[] = [];
  const leftOut = new Map<ParkeerKlasse, number>();
  for (const a of areas) {
    const { row, klasse } = a;
    if (!row.actief && !s.ookBeeindigd) continue;
    if (klasse === null || klasse === s.wanted) listed.push(a);
    else if (klasse !== "onduidelijk") leftOut.set(klasse, (leftOut.get(klasse) ?? 0) + 1);
    else if (row.actief) unclear.push({ areaId: row.areaId, naam: row.naam, capaciteit: row.capaciteit, maxHoogteCm: row.maxHoogteCm, exploitant: row.exploitant });
  }
  return { listed, unclear: unclear.sort(byName), leftOut };
}

function unclearNote(n: number, wanted: ParkeerKlasse | undefined): string[] {
  if (n === 0) return [];
  const [areas, say, they, are] = n === 1 ? ["area", "does", "it", "is"] : ["areas", "do", "they", "are"];
  const what = `${n} ${areas} under general parking (PARKEREN) ${say} not say whether ${they} ${are} a garage`;
  return [wanted === "garage" ? `${what}: see \`onduidelijk\`; ${they} ${are} not in \`totaal\`.` : `${what}; soort garage lists ${n === 1 ? "it" : "them"}.`];
}

function leftOutNote(leftOut: ReadonlyMap<ParkeerKlasse, number>, wanted: ParkeerKlasse | undefined): string[] {
  const parts: string[] = [];
  for (const [klasse, single, plural] of LEFT_OUT) {
    const n = leftOut.get(klasse);
    if (n) parts.push(`${n} ${n === 1 ? single : plural}`);
  }
  if (parts.length === 0 || wanted === undefined) return [];
  return [`Left out: ${parts.join(", ")} (PARKEREN areas that are no ${WANTED_LABEL[wanted]}); soort alle lists them.`];
}

function mergedNote(merged: number): string[] {
  if (merged === 0) return [];
  return [`${merged} double ${merged === 1 ? "registration of a site was" : "registrations of sites were"} merged (\`ookAls\`).`];
}

export function answer(areas: readonly Area[], s: Selection): Answer {
  const { listed, unclear, leftOut } = split(areas, s);
  const { rows, merged } = s.mergeFor === undefined ? { rows: listed.map((a) => a.row), merged: 0 } : mergeSites(listed, s.mergeFor);
  rows.sort(byName);
  const gebieden = rows.slice(0, s.limit);
  const noot = [
    ...unclearNote(unclear.length, s.wanted),
    ...leftOutNote(leftOut, s.wanted),
    ...mergedNote(merged),
    ...(s.all ? [ALL_NOTE] : []),
    ...(gebieden.some((r) => r.lat !== null) ? [GEO_NOTE] : []),
  ].join(" ");
  return {
    totaal: rows.length,
    ...(rows.length > gebieden.length ? { afgekapt: true as const } : {}),
    gebieden,
    ...(s.wanted === "garage" && unclear.length > 0 ? { onduidelijk: unclear.slice(0, UNCLEAR_MAX) } : {}),
    ...(noot ? { noot } : {}),
  };
}
