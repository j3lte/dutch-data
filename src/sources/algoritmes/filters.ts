/**
 * The filters of algoritmes_search → the register's query body. Pure: bad input throws a ToolInputError (run it
 * through `fromPure`). Upstream matches every value exactly and case-sensitively (`GM0344`, `verkeer`, `in gebruik`
 * and `IAMA` all give 0 hits or a 422), so each value is resolved to its upstream spelling first, from constants
 * (no request) except organisation names (the facet list) and leveranciers (a hint after an empty answer).
 */
import { inputError } from "../../core/errors.ts";
import { pickByPrefix, words } from "../../lib/prefix-pick.ts";
import { norm, placeAlias } from "../../lib/text.ts";
import { CATEGORIES, IMPACT_ASSESSMENTS, MINISTRIES, ORGANISATION_TYPES } from "./constants.ts";

export interface Filters {
  zoek?: string | undefined;
  organisatie?: string | undefined;
  organisatietype?: string | undefined;
  ministerie?: string | undefined;
  categorie?: string | undefined;
  status?: string | undefined;
  publicatiecategorie?: string | undefined;
  impacttoets?: string | undefined;
  leverancier?: string | undefined;
}

export const MAX_ZOEK = 1000;
const MAX_CANDIDATES = 10;

/** The query body of the register's `AlgoritmeQuery`; only the keys that are set. */
export interface Body {
  page: number;
  limit: number;
  searchtext?: string;
  organisation?: string;
  include_children?: boolean;
  organisationtype?: string;
  relatie_ministerie?: string;
  category?: string;
  status?: string;
  publicationcategory?: string;
  impact_assessment?: string;
  provider?: string;
}

/** A facet row of the organisation list. */
export interface OrgRow {
  key: string;
  label: string;
  aantal: number;
  heeftOnderdelen: boolean;
}

/** An org id as the register keys them: gm0344, pv26, mnre1090, so0854, zb000312, 189378. Names contain no such digits. */
const ORG_ID = /^(?:[a-z]{1,6})?\d{2,}$/i;

export function isOrgId(s: string): boolean {
  return ORG_ID.test(s.trim());
}

/** The value of `options` that `value` names: exact (ignoring case and accents), else the one containing it. */
export function pickOne(value: string, options: readonly string[], field: string): string {
  const q = norm(value);
  const exact = options.find((o) => norm(o) === q);
  if (exact !== undefined) return exact;
  const part = q === "" ? [] : options.filter((o) => norm(o).includes(q));
  if (part.length === 1) return part[0] as string;
  const why = part.length > 1 ? `matches ${part.length} values` : "is not a known value";
  throw inputError(`${field} "${value}" ${why}`, `Use one of: ${options.join("; ")}.`);
}

const SHORT_FORM = /\(([^)]+)\)$/;

/** An impact assessment by its label or its short form (IAMA, DPIA, DEDA, FRAIA, …). */
export function impactAssessment(value: string): string {
  const q = norm(value);
  const short = IMPACT_ASSESSMENTS.find((l) => norm(SHORT_FORM.exec(l)?.[1] ?? "") === q);
  const exact = IMPACT_ASSESSMENTS.find((l) => norm(l) === q);
  return exact ?? short ?? pickOne(value, IMPACT_ASSESSMENTS, "impacttoets");
}

/** An organisation type key: `gemeente`, `Zelfstandig bestuursorgaan` and `zelfstandig-bestuursorgaan` all work. */
export function organisationType(value: string): string {
  const key = words(value).replace(/ /g, "_");
  const found = ORGANISATION_TYPES.find((t) => t === key);
  if (found !== undefined) return found;
  throw inputError(`organisatietype "${value}" is not a known type`, `Use one of: ${ORGANISATION_TYPES.join(", ")}.`);
}

/** The `relatie_ministerie` key for a ministry named by key or full name ("Financiën", "Ministerie van Financiën"). */
export function ministry(value: string): string {
  const q = norm(value);
  const byKey = MINISTRIES.find((m) => norm(m.key) === q);
  const byLabel = MINISTRIES.find((m) => norm(m.label) === q);
  const hit = byKey ?? byLabel;
  if (hit) return hit.key;
  return pickOne(value, MINISTRIES.map((m) => m.key), "ministerie");
}

const STEER: Readonly<Record<string, readonly string[]>> = {
  gemeente: ["gemeente"],
  provincie: ["provincie"],
  waterschap: ["waterschap", "hoogheemraadschap"],
  ministerie: ["ministerie van"],
  veiligheidsregio: ["veiligheidsregio"],
  omgevingsdienst: ["omgevingsdienst"],
  inspectie: ["inspectie"],
};
const DEFAULT_PREFIXES = ["gemeente", "provincie"] as const;

export interface OrgPick {
  row?: OrgRow;
  note?: string;
  /** Rows that share a word with the name, when nothing matched. */
  suggestions?: string[];
}

function label(o: OrgRow): string {
  return `${o.label} (${o.key}, ${o.aantal})`;
}

function ambiguous(name: string, rows: readonly OrgRow[]): never {
  const top = [...rows].sort((a, b) => b.aantal - a.aantal || a.label.localeCompare(b.label)).slice(0, MAX_CANDIDATES);
  throw inputError(`organisatie "${name}" matches ${rows.length} organisations`, `Use the exact name or an id: ${top.map(label).join("; ")}.`);
}

/** The names a person may mean: as typed, and the common name's alias ("Den Bosch" → 's-Hertogenbosch). */
function queries(name: string): string[] {
  const alias = placeAlias(name);
  return [...new Set([words(name), ...(alias === undefined ? [] : [words(alias)])])].filter((q) => q !== "");
}

function exactLabel(qs: readonly string[], rows: readonly OrgRow[]): OrgRow[] {
  for (const q of qs) {
    const hit = rows.filter((r) => words(r.label) === q);
    if (hit.length) return hit;
  }
  return [];
}

function prefixed(qs: readonly string[], rows: readonly OrgRow[], prefixes: readonly string[]): { hits: OrgRow[]; other?: OrgRow } | undefined {
  for (const q of qs) {
    const hit = pickByPrefix(q, rows, (r) => r.label, prefixes);
    if (hit) return hit;
  }
  return undefined;
}

function containing(qs: readonly string[], rows: readonly OrgRow[]): OrgRow[] {
  for (const q of qs) {
    const need = q.split(" ");
    const hit = rows.filter((r) => {
      const have = new Set(words(r.label).split(" "));
      return need.every((w) => have.has(w));
    });
    if (hit.length) return hit;
  }
  return [];
}

function nearby(qs: readonly string[], rows: readonly OrgRow[]): string[] {
  const need = new Set(qs.flatMap((q) => q.split(" ")).filter((w) => w.length >= 4));
  return rows
    .filter((r) => words(r.label).split(" ").some((w) => need.has(w)))
    .sort((a, b) => b.aantal - a.aantal)
    .slice(0, 5)
    .map(label);
}

function single(name: string, hits: readonly OrgRow[]): OrgRow {
  if (hits.length === 1) return hits[0] as OrgRow;
  return ambiguous(name, hits);
}

/**
 * The organisation a name means, among the organisations that have registered algorithms: exact name, else
 * "Gemeente <name>" then "Provincie <name>" (the type, when given, picks the prefix: provincie + Utrecht → Provincie
 * Utrecht), else the one organisation whose name contains all the words. Several matches → an input error with the
 * candidates; none → no row, with the nearest names.
 */
export function pickOrganisation(name: string, rows: readonly OrgRow[], type?: string): OrgPick {
  const qs = queries(name);
  const exact = exactLabel(qs, rows);
  if (exact.length) return { row: single(name, exact) };
  const prefixes = (type === undefined ? undefined : STEER[type]) ?? DEFAULT_PREFIXES;
  const byPrefix = prefixed(qs, rows, prefixes);
  if (byPrefix) {
    const other = byPrefix.other;
    const note = other ? `"${name}" is ${(byPrefix.hits[0] as OrgRow).label}; ${other.label} (${other.key}) is also in the register: give its name or id for that one` : undefined;
    return { row: single(name, byPrefix.hits), ...(note ? { note } : {}) };
  }
  const part = containing(qs, rows);
  if (part.length) return { row: single(name, part) };
  return { suggestions: nearby(qs, rows) };
}

/** The filters (all but the organisation name) resolved to the register's spelling, as body keys. */
export function resolvedFilters(f: Filters): Omit<Body, "page" | "limit"> {
  const out: Omit<Body, "page" | "limit"> = {};
  const zoek = f.zoek?.trim();
  if (zoek) {
    if (zoek.length > MAX_ZOEK) throw inputError(`zoek is ${zoek.length} characters`, `Use at most ${MAX_ZOEK}.`);
    out.searchtext = zoek;
  }
  if (f.organisatietype) out.organisationtype = organisationType(f.organisatietype);
  if (f.ministerie) out.relatie_ministerie = ministry(f.ministerie);
  if (f.categorie) out.category = pickOne(f.categorie, CATEGORIES, "categorie");
  if (f.status) out.status = f.status;
  if (f.publicatiecategorie) out.publicationcategory = f.publicatiecategorie;
  if (f.impacttoets) out.impact_assessment = impactAssessment(f.impacttoets);
  if (f.leverancier) out.provider = f.leverancier.trim();
  return out;
}
