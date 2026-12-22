/**
 * Which lists of an election a party name means. List names change over the years ("Partij van de Arbeid
 * (P.v.d.A.)", "GROENLINKS / Partij van de Arbeid (PvdA)"), so a query is compared with the full name, the
 * abbreviation in brackets and each part of a joint list. No fuzzy matching: a wrong party is worse than none.
 */
import { fold } from "../../lib/closest.ts";

/** Abbreviation and names one party went by, where a list name may hold only one of them. All folded. */
const ALIASES: readonly (readonly string[])[] = [
  ["pvda", "partijvandearbeid"],
  ["vvd", "volkspartijvoorvrijheidendemocratie"],
  ["d66", "democraten66"],
  ["cda", "christendemocratischappel"],
  ["pvv", "partijvoordevrijheid"],
  ["sp", "socialistischepartij"],
  ["gl", "groenlinks"],
  ["cu", "christenunie"],
  ["sgp", "staatkundiggereformeerdepartij"],
  ["pvdd", "partijvoordedieren"],
  ["fvd", "forumvoordemocratie"],
  ["bbb", "boerburgerbeweging"],
  ["nsc", "nieuwsociaalcontract"],
  ["lpf", "lijstpimfortuyn", "fortuyn"],
  ["bvnl", "belangvannederland"],
  ["fnp", "fryskenasjonalepartij"],
  ["trots", "trotsopnederland"],
  ["lp", "libertarischepartij", "libertairepartij"],
  ["volt", "voltnederland"],
];

const GROUPS: ReadonlyMap<string, readonly string[]> = new Map(ALIASES.flatMap((group) => group.map((name) => [name, group] as const)));

const BRACKETS = /\(([^()]*)\)/g;
/** Joint lists are written A/B, A_B, A - B and A-B; a bare hyphen only joins the christian parties. */
const SEPARATOR = /\s*[/_+]\s*|\s+-\s+|(?<=christenunie|cu|sgp|gpv|rpf)-(?=christenunie|cu|sgp|gpv|rpf)/i;

function parts(name: string): string[] {
  return name.split(SEPARATOR).filter((p) => p !== "");
}

/** A list of two or more parties. */
export function isJoint(name: string): boolean {
  return parts(name).length > 1;
}

/** A part and what is in and outside its brackets. */
function forms(part: string): string[] {
  const inner = [...part.matchAll(BRACKETS)].map((m) => m[1] ?? "");
  return [part, part.replace(BRACKETS, ""), ...inner];
}

function keys(name: string): Set<string> {
  const out = new Set<string>();
  for (const piece of [name, ...parts(name)].flatMap(forms)) {
    const key = fold(piece);
    if (key === "") continue;
    for (const k of GROUPS.get(key) ?? [key]) out.add(k);
  }
  return out;
}

/** 0 the full name, 1 a list of its own, 2 a joint list; undefined when it does not match. */
function tier(wanted: ReadonlySet<string>, folded: string, name: string): number | undefined {
  if (fold(name) === folded) return 0;
  const own = keys(name);
  for (const k of wanted) if (own.has(k)) return isJoint(name) ? 2 : 1;
  return undefined;
}

/** The names that are the party asked for, best first (the order of `names` within a tier). */
export function matchLists(query: string, names: readonly string[]): string[] {
  const folded = fold(query);
  if (folded === "") return [];
  const wanted = new Set(forms(query).flatMap((f) => GROUPS.get(fold(f)) ?? [fold(f)]));
  wanted.delete("");
  const tiers: string[][] = [[], [], []];
  for (const name of names) {
    const t = tier(wanted, folded, name);
    if (t !== undefined) tiers[t]?.push(name);
  }
  return tiers.flat();
}
