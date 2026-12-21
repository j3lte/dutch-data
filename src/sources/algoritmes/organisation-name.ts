/**
 * An organisation name → the register's organisation. Pure: an ambiguous name throws a ToolInputError with the
 * candidates (run it through `fromPure`); no match is not an error, because the register only lists organisations that
 * registered something, and a name can also simply be spelled differently there.
 */
import { inputError } from "../../core/errors.ts";
import { pickByPrefix, words } from "../../lib/prefix-pick.ts";
import { placeAlias } from "../../lib/text.ts";
import { MINISTRIES } from "./constants.ts";
import { MAX_CANDIDATES, bareName, expand, ministryName, typeKey } from "./filters.ts";

/** A facet row of the organisation list. */
export interface OrgRow {
  key: string;
  label: string;
  aantal: number;
  heeftOnderdelen: boolean;
}

/** An org id as the register keys them: gm0344, pv26, mnre1090, so0854, zb000312, 189378. No name looks like one. */
const ORG_ID = /^(?:[a-z]{1,6})?\d{2,}$/i;
/** The id in a candidate as our own messages print it: "Gemeente Utrecht (gm0344, 45)". */
const LABEL_ID = /\(((?:[a-z]{1,6})?\d{2,})(?:,\s*\d+)?\)$/i;

/** The org id that `s` is or ends with (lower case, as upstream wants it), or undefined for a name. */
export function orgId(s: string): string | undefined {
  const t = s.trim();
  return (ORG_ID.test(t) ? t : LABEL_ID.exec(t)?.[1])?.toLowerCase();
}

const DEFAULT_PREFIXES = ["gemeente", "provincie"] as const;
const WATER = ["waterschap", "hoogheemraadschap", "wetterskip"] as const;
/** The name prefixes an organisatietype (as typed) stands for. */
const STEER: Readonly<Record<string, readonly string[]>> = {
  gemeente: ["gemeente"],
  provincie: ["provincie"],
  waterschap: WATER,
  ministerie: ["ministerie van"],
  veiligheidsregio: ["veiligheidsregio", "omgevingsdienst", "ggd"],
  omgevingsdienst: ["omgevingsdienst"],
  ggdregio: ["ggd"],
  ggd: ["ggd"],
  inspectie: ["inspectie"],
};

/** The register writes "Den Haag" where `placeAlias` goes to the official 's-Gravenhage. */
const REGISTER_PLACE: Readonly<Record<string, string>> = { "s gravenhage": "den haag", "the hague": "den haag" };
const KIND = /^(gemeente|provincie) (.+)$/;
const WATER_KIND = /^(?:waterschap|hoogheemraadschap|wetterskip) (.+)$/;

function placeNames(place: string): string[] {
  const alias = placeAlias(place);
  return [REGISTER_PLACE[place], alias === undefined ? undefined : words(alias)].filter((x) => x !== undefined);
}

/** A ministry under its present or former name → the name the register uses. */
function ministryLabels(q: string): string[] {
  const name = ministryName(q);
  return MINISTRIES.filter((m) => words(m.key) === name).map((m) => words(m.label));
}

/** The names a person may mean, as `words`: as typed, then under other names of the same place, water board or ministry. */
export function nameVariants(name: string): string[] {
  const typed = bareName(name);
  const full = expand(typed);
  if (full !== undefined) return [full];
  const [, kind, place] = KIND.exec(typed) ?? [];
  const water = WATER_KIND.exec(typed)?.[1];
  const variants = [
    words(name), // the register itself has names with an addition in brackets
    typed,
    ...placeNames(typed),
    ...(kind === undefined || place === undefined ? [] : placeNames(place).map((p) => `${kind} ${p}`)),
    ...(water === undefined ? [] : WATER.map((w) => `${w} ${water}`)),
    ...ministryLabels(typed),
  ];
  return [...new Set(variants)].filter((q) => q !== "");
}

export interface OrgPick {
  row?: OrgRow;
  note?: string;
  /** Rows that share a distinctive word with the name, when nothing matched. */
  suggestions?: string[];
}

function label(o: OrgRow): string {
  return `${o.label} (${o.key}, ${o.aantal})`;
}

function byCount(a: OrgRow, b: OrgRow): number {
  return b.aantal - a.aantal || a.label.localeCompare(b.label);
}

function single(name: string, hits: readonly OrgRow[]): OrgRow {
  if (hits.length === 1) return hits[0] as OrgRow;
  const top = [...hits].sort(byCount).slice(0, MAX_CANDIDATES);
  throw inputError(`organisatie "${name}" matches ${hits.length} organisations`, `Use the exact name or an id: ${top.map(label).join("; ")}.`);
}

/** The result of the first variant that has one. */
function firstOf<T>(variants: readonly string[], find: (q: string) => T | undefined): T | undefined {
  for (const q of variants) {
    const hit = find(q);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

function some(rows: OrgRow[]): OrgRow[] | undefined {
  return rows.length ? rows : undefined;
}

/** Words that say what kind of body it is, not which one: useless for "did you mean". */
const GENERIC = new Set(["gemeente", "gemeenten", "provincie", "ministerie", "waterschap", "hoogheemraadschap", "dienst", "stichting", "organisatie", "regeling", "gemeenschappelijke", "nederland", "nederlandse", "nationaal", "centraal", "bureau", "instituut", "autoriteit", "inspectie", "veiligheidsregio", "omgevingsdienst", "regio", "regionale", "voor", "zaken"]);

function nearby(variants: readonly string[], rows: readonly OrgRow[]): string[] {
  const need = new Set(variants.flatMap((q) => q.split(" ")).filter((w) => w.length >= 4 && !GENERIC.has(w)));
  return rows
    .filter((r) => words(r.label).split(" ").some((w) => need.has(w)))
    .sort(byCount)
    .slice(0, 5)
    .map(label);
}

/**
 * The organisation a name means, among those with registered algorithms: exact name, else "Gemeente <name>" then
 * "Provincie <name>" (organisatietype, when given, picks the prefix: provincie + Utrecht → Provincie Utrecht), else the
 * one organisation whose name contains all the words (said in the note). Several matches → an input error with the
 * candidates; none → no row, with the nearest names.
 */
export function pickOrganisation(name: string, rows: readonly OrgRow[], type?: string): OrgPick {
  const variants = nameVariants(name);
  const items = rows.map((row) => ({ row, name: words(row.label) }));
  const exact = firstOf(variants, (q) => some(items.filter((i) => i.name === q).map((i) => i.row)));
  if (exact) return { row: single(name, exact) };

  const prefixes = (type === undefined ? undefined : STEER[typeKey(type)]) ?? DEFAULT_PREFIXES;
  const prefixed = firstOf(variants, (q) => pickByPrefix(q, rows, (r) => r.label, prefixes));
  if (prefixed) {
    const row = single(name, prefixed.hits);
    const other = prefixed.other;
    return other ? { row, note: `"${name}" is ${row.label}; ${other.label} (${other.key}) is also in the register: give its name or id for that one.` } : { row };
  }

  const wordSets = items.map((i) => ({ row: i.row, have: new Set(i.name.split(" ")) }));
  const part = firstOf(variants, (q) => some(wordSets.filter((i) => q.split(" ").every((w) => i.have.has(w))).map((i) => i.row)));
  if (part) {
    const row = single(name, part);
    return { row, note: `"${name}" is taken as ${row.label} (${row.key}), the only registered organisation with that in its name.` };
  }
  return { suggestions: nearby(variants, rows) };
}
