/** rdw_parking: which areas the asked soort lists, and the sentences on what the list leaves out or folds. Pure. */
import { fold } from "../../lib/closest.ts";
import { mergeSites } from "./parking-merge.ts";
import type { Area, Site } from "./parking-rows.ts";
import type { GevraagdeKlasse, ParkeerKlasse } from "./parking-soort.ts";

const UNCLEAR_MAX = 25;

const ALL_NOTE = "Nothing is merged for soort alle: a site can be listed more than once.";

/** The left-out classes as the note counts them: [class, one, more]. */
const LEFT_OUT: readonly (readonly [ParkeerKlasse, string, string])[] = [
  ["terrein", "lot", "lots"],
  ["parkride", "P+R", "P+R"],
  ["garage", "garage", "garages"],
  ["anders", "other area", "other areas"],
  ["test", "test row", "test rows"],
];
const WANTED_LABEL: Readonly<Record<GevraagdeKlasse, string>> = { garage: "garage", parkride: "P+R" };

/** An area under general parking whose names do not say whether it is a garage. */
export interface Unclear {
  areaId: string;
  naam: string | null;
  capaciteit: number | null;
  maxHoogteCm: number | null;
  /** The end date; only with `ookBeeindigd` can it lie in the past. */
  einde: string | null;
  exploitant: string | null;
}

export interface Selection {
  /** The garage or P+R class for PARKEREN areas; undefined for a soort that does not classify. */
  wanted: GevraagdeKlasse | undefined;
  /** The gemeente whose double registrations are merged; undefined: nothing is merged. */
  mergeFor: string | undefined;
  all: boolean;
  limit: number;
  ookBeeindigd: boolean;
  /** An area id, part of a name or a usage id: only the areas it matches are listed. */
  zoek: string | undefined;
}

export interface Answer {
  totaal: number;
  afgekapt?: true;
  sites: Site[];
  onduidelijk?: Unclear[];
  /** No area at all of the soort, before `zoek`. */
  leeg: boolean;
  notes: string[];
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
    else unclear.push({ areaId: row.areaId, naam: row.naam, capaciteit: row.capaciteit, maxHoogteCm: row.maxHoogteCm, einde: row.einde, exploitant: row.exploitant });
  }
  return { listed, unclear: unclear.sort(byName), leftOut };
}

function unclearNote(n: number, wanted: GevraagdeKlasse | undefined): string[] {
  if (n === 0) return [];
  const [areas, say, they, are] = n === 1 ? ["area", "does", "it", "is"] : ["areas", "do", "they", "are"];
  const what = `${n} ${areas} under general parking (PARKEREN) ${say} not say whether ${they} ${are} a garage`;
  return [wanted === "garage" ? `${what}: see \`onduidelijk\`; ${they} ${are} not in \`totaal\`.` : `${what}; soort garage lists ${n === 1 ? "it" : "them"}.`];
}

function leftOutNote(leftOut: ReadonlyMap<ParkeerKlasse, number>, wanted: GevraagdeKlasse | undefined): string[] {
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
  return [
    `${merged} double ${merged === 1 ? "registration of a site was" : "registrations of sites were"} merged (\`ookAls\`).`,
    "A site registered under two different names can still be listed twice, so summed capacities are an upper estimate.",
  ];
}

/** Whether `zoek` means this area: its id or usage id (in full), or part of its name. Folded: case and marks ignored. */
function matcher(zoek: string | undefined): (ids: readonly string[], naam: string | null) => boolean {
  if (zoek === undefined) return () => true;
  const want = fold(zoek);
  if (want === "") return () => false;
  return (ids, naam) => ids.some((id) => fold(id) === want) || (naam !== null && fold(naam).includes(want));
}

function idsOf(site: Site): string[] {
  return [...site.refs.map((r) => r.areaId), ...(site.row.gebruik?.split(", ") ?? [])];
}

function zoekNote(zoek: string | undefined, found: number): string[] {
  return zoek === undefined || found > 0 ? [] : [`No area here matches zoek "${zoek}".`];
}

export function answer(areas: readonly Area[], s: Selection): Answer {
  const { listed, unclear, leftOut } = split(areas, s);
  const { sites, merged } = s.mergeFor === undefined ? { sites: listed.map((a) => ({ row: a.row, refs: [a.ref] })), merged: 0 } : mergeSites(listed, s.mergeFor);
  const matches = matcher(s.zoek);
  const found = sites.filter((site) => matches(idsOf(site), site.row.naam)).sort((a, b) => byName(a.row, b.row));
  const unclearFound = unclear.filter((u) => matches([u.areaId], u.naam));
  const shown = found.slice(0, s.limit);
  return {
    totaal: found.length,
    ...(found.length > shown.length ? { afgekapt: true as const } : {}),
    sites: shown,
    ...(s.wanted === "garage" && unclearFound.length > 0 ? { onduidelijk: unclearFound.slice(0, UNCLEAR_MAX) } : {}),
    leeg: sites.length === 0,
    notes: [
      ...zoekNote(s.zoek, found.length + unclearFound.length),
      ...unclearNote(unclearFound.length, s.wanted),
      ...leftOutNote(leftOut, s.wanted),
      ...mergedNote(merged),
      ...(s.all ? [ALL_NOTE] : []),
    ],
  };
}
