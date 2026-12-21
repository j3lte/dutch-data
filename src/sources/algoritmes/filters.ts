/**
 * The filters of algoritmes_search → the register's query body. Pure: bad input throws a ToolInputError (run it
 * through `fromPure`). Upstream matches every value exactly and case-sensitively (`GM0344`, `verkeer`, `in gebruik`
 * and `IAMA` all give 0 hits or a 422), so each value is resolved to its upstream spelling first: from constants (no
 * request), except organisations (organisation-name.ts) and suppliers, which need the facet lists.
 */
import { inputError } from "../../core/errors.ts";
import { words } from "../../lib/prefix-pick.ts";
import { norm } from "../../lib/text.ts";
import { ABBREVIATIONS, CATEGORIES, IMPACT_ASSESSMENTS, MINISTRIES, ORGANISATION_TYPES, REGIONAL, REGIONAL_TYPES, type Ministry } from "./constants.ts";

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
export const MAX_CANDIDATES = 10;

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

/** The value lists a filter is resolved against: the constants, or those plus what the live facets hold. */
export interface Lists {
  categories: readonly string[];
  ministries: readonly Ministry[];
  types: readonly string[];
}

export const KNOWN: Lists = { categories: CATEGORIES, ministries: MINISTRIES, types: ORGANISATION_TYPES };

/** The value of `options` that `value` names: exact (ignoring case and accents), else the one containing it. */
export function pickOne(value: string, options: readonly string[], field: string, hint = ""): string {
  const q = norm(value);
  const exact = options.find((o) => norm(o) === q);
  if (exact !== undefined) return exact;
  const part = q === "" ? [] : options.filter((o) => norm(o).includes(q));
  if (part.length === 1) return part[0] as string;
  const why = part.length > 1 ? `matches ${part.length} values` : "is not a known value";
  throw inputError(`${field} "${value}" ${why}`, `Use one of: ${options.join("; ")}.${hint}`);
}

const SHORT_FORM = /\(([^)]+)\)$/;

/** An impact assessment by its label or its short form (IAMA, DPIA, DEDA, FRAIA, …). */
export function impactAssessment(value: string): string {
  const q = norm(value);
  const short = IMPACT_ASSESSMENTS.find((l) => norm(SHORT_FORM.exec(l)?.[1] ?? "") === q);
  return short ?? pickOne(value, IMPACT_ASSESSMENTS, "impacttoets");
}

export interface Resolved {
  key: string;
  note?: string;
}

/** An organisation type key: `gemeente`, `Zelfstandig bestuursorgaan` and `zelfstandig-bestuursorgaan` all work. */
export function organisationType(value: string, types: readonly string[] = ORGANISATION_TYPES): Resolved {
  const key = typeKey(value);
  if (types.includes(key)) return { key };
  if (REGIONAL_TYPES.has(key)) return { key: REGIONAL, note: `The register files organisatietype "${value}" under ${REGIONAL} (Regionaal samenwerkingsorgaan), with veiligheidsregio's, omgevingsdiensten and GGD's together.` };
  throw inputError(`organisatietype "${value}" is not a known type`, `Use one of: ${types.join(", ")}.`);
}

export function typeKey(value: string): string {
  return words(value).replace(/ /g, "_");
}

const MINISTRY_OF = /^ministerie van /;

/** A ministry's name without "Ministerie van", for comparison. */
export function ministryName(s: string): string {
  return words(s).replace(MINISTRY_OF, "");
}

const TRAILING_PARENS = /\s*\([^()]*\)\s*$/;
const MINISTRY_WORD = /^ministerie (?:van )?/;

/** A name without an addition in brackets, as `words`: "Dienst Uitvoering Onderwijs (DUO)" → "dienst uitvoering onderwijs". */
export function bareName(name: string): string {
  return words(name.replace(TRAILING_PARENS, ""));
}

/** The full name behind an abbreviation ("uwv", also "ministerie van bzk"), given as `words`; undefined when it is none. */
export function expand(q: string): string | undefined {
  const own = ABBREVIATIONS.get(q);
  if (own !== undefined) return own;
  const short = q.replace(MINISTRY_WORD, "");
  const ministry = short === q ? undefined : ABBREVIATIONS.get(short);
  return ministry?.startsWith("ministerie ") ? ministry : undefined;
}

const MINISTRY_HINT = " This filter finds the bodies related to a ministry; for a ministry's own algorithms use organisatie.";

/**
 * The `relatie_ministerie` key for a ministry named by key, full name or abbreviation. One ministry can have two keys
 * ("Economische Zaken" and "Economische Zaken en Klimaat"); the note names the other one.
 */
export function ministry(value: string, ministries: readonly Ministry[] = MINISTRIES): Resolved {
  const bare = bareName(value);
  const full = expand(bare) ?? bare;
  const name = ministryName(full);
  const hit =
    ministries.find((m) => words(m.label) === full) ??
    ministries.find((m) => words(m.key) === name) ??
    ministries.find((m) => ministryName(m.label) === name);
  const key = hit?.key ?? pickOne(value, ministries.map((m) => m.key), "ministerie", MINISTRY_HINT);
  const own = ministries.find((m) => m.key === key);
  const twin = ministries.find((m) => m.key !== key && own !== undefined && ministryName(m.label) === ministryName(own.label));
  return twin ? { key, note: `ministerie is "${key}"; the register also files bodies of this ministry under "${twin.key}": query that too.` } : { key };
}

export interface ProviderRow {
  key: string;
  aantal: number;
}

function quoted(p: ProviderRow): string {
  return `${JSON.stringify(p.key)} (${p.aantal})`;
}

/**
 * The supplier's spelling to send. The register keeps every spelling apart ("Xxllnc", "xxllnc", "Microsoft " with a
 * trailing blank), so: the exact key, else the most used key with the same words; the other spellings go in a note,
 * because the filter takes one at a time. Unknown → as typed, with what looks like it.
 */
export function provider(typed: string, rows: readonly ProviderRow[]): Resolved {
  const q = words(typed);
  const sorted = [...rows].sort((a, b) => b.aantal - a.aantal || (a.key < b.key ? -1 : 1));
  const pick = sorted.find((p) => p.key === typed) ?? (q === "" ? undefined : sorted.find((p) => words(p.key) === q));
  const similar = q === "" ? [] : sorted.filter((p) => p !== pick && ` ${words(p.key)} `.includes(` ${q} `));
  const list = similar.slice(0, MAX_CANDIDATES).map(quoted).join("; ");
  const rest = similar.length > MAX_CANDIDATES ? ` and ${similar.length - MAX_CANDIDATES} more` : "";
  if (!pick) return { key: typed, note: list ? `No leverancier is spelled "${typed}"; similar: ${list}${rest}.` : `No leverancier like "${typed}" in the register.` };
  if (!list) return { key: pick.key };
  return { key: pick.key, note: `Only leverancier ${quoted(pick)} is counted; other spellings are separate values: ${list}${rest}.` };
}

type FilterBody = Omit<Body, "page" | "limit">;

export interface ResolvedFilters {
  body: FilterBody;
  notes: string[];
}

/** The filters (all but organisatie and leverancier) in the register's spelling, as body keys in a fixed order. */
export function resolvedFilters(f: Filters, lists: Lists = KNOWN): ResolvedFilters {
  const body: FilterBody = {};
  const notes: string[] = [];
  const take = (r: Resolved): string => {
    if (r.note !== undefined) notes.push(r.note);
    return r.key;
  };
  if (f.zoek) body.searchtext = f.zoek;
  if (f.organisatietype) body.organisationtype = take(organisationType(f.organisatietype, lists.types));
  if (f.ministerie) body.relatie_ministerie = take(ministry(f.ministerie, lists.ministries));
  if (f.categorie) body.category = pickOne(f.categorie, lists.categories, "categorie");
  if (f.status) body.status = f.status;
  if (f.publicatiecategorie) body.publicationcategory = f.publicatiecategorie;
  if (f.impacttoets) body.impact_assessment = impactAssessment(f.impacttoets);
  return { body, notes };
}
