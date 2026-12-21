/**
 * A filter value as typed → the value(s) upstream knows. Upstream matches exactly and case-sensitively and answers an
 * unknown value with 0 results, so every name is looked up in the live facet list first. Pure: no or too many matches
 * throw a ToolInputError with candidates (run it through `fromPure`).
 */
import { closest } from "../../lib/closest.ts";
import { inputError } from "../../core/errors.ts";
import { ABBREVIATIONS, WATER_BOARD_PREFIXES, bareName, expandAbbreviation, firstOf, placeVariants, sharingAWord } from "../../lib/org-name.ts";
import { pickByPrefix, words } from "../../lib/prefix-pick.ts";
import type { Count, Field } from "./client.ts";

export type { Field } from "./client.ts";

export interface Resolved {
  namen: string[];
  notes: string[];
}

const MINISTRY = "ministerie van ";

/** Woo keeps former ministries apart: each abbreviation means the ministry that carried it. */
const WOO_ABBREVIATIONS: ReadonlyMap<string, string> = new Map([
  ...ABBREVIATIONS,
  ...Object.entries({
    ez: "economische zaken",
    ezk: "economische zaken en klimaat",
    kgg: "klimaat en groene groei",
    lnv: "landbouw natuur en voedselkwaliteit",
    lvvn: "landbouw visserij voedselzekerheid en natuur",
    venj: "veiligheid en justitie",
    "v j": "veiligheid en justitie",
    aenm: "asiel en migratie",
    fin: "financien",
    def: "defensie",
  }).map(([short, name]) => [short, `${MINISTRY}${name}`] as const),
]);

/** Ministries that succeeded or split from each other: their documents stay under their own name. */
const FAMILIES: readonly (readonly string[])[] = [
  ["economische zaken", "economische zaken en klimaat", "klimaat en groene groei"],
  ["landbouw natuur en voedselkwaliteit", "landbouw visserij voedselzekerheid en natuur"],
  ["justitie en veiligheid", "veiligheid en justitie"],
].map((f) => f.map((n) => `${MINISTRY}${n}`));
const FAMILY_OF: ReadonlyMap<string, readonly string[]> = new Map(FAMILIES.flatMap((f) => f.map((name) => [name, f] as const)));

/** Woo requests are filed under two categories, one of them nearly empty: both are asked. */
const WOO_CATEGORIES = ["woo verzoeken", "woo verzoeken en besluiten"];
const GROUPS: Partial<Record<Field, ReadonlyMap<string, readonly string[]>>> = {
  categorie: new Map(["woo", "woo verzoeken", "woo besluiten", "wob"].map((k) => [k, WOO_CATEGORIES])),
};

const PREFIXES = ["gemeente", "provincie", "ministerie van", ...WATER_BOARD_PREFIXES] as const;
const MAX_CANDIDATES = 8;
/** A list this short is given whole when a value matches nothing. */
const SHORT_LIST = 20;

interface Item {
  naam: string;
  aantal: number;
  words: string;
}

function byCount(a: Count, b: Count): number {
  return b.aantal - a.aantal || a.naam.localeCompare(b.naam, "nl");
}

function label(c: Count): string {
  return `${c.naam} (${c.aantal})`;
}

function named(items: readonly Item[], qs: readonly string[]): Item[] | undefined {
  return firstOf(qs, (q) => {
    const hits = items.filter((i) => i.words === q);
    return hits.length ? hits : undefined;
  });
}

/** The values that hold every word of the first variant that has any. */
function holding(items: readonly Item[], qs: readonly string[]): Item[] {
  const sets = items.map((item) => ({ item, have: new Set(item.words.split(" ")) }));
  return (
    firstOf(qs, (q) => {
      const hits = sets.filter((s) => q.split(" ").every((w) => s.have.has(w))).map((s) => s.item);
      return q !== "" && hits.length ? hits : undefined;
    }) ?? []
  );
}

function suggestions(value: string, qs: readonly string[], items: readonly Item[]): string[] {
  const near = closest(value, items.map((i) => i.naam), { max: 5 });
  const shared = sharingAWord(qs, items, (i) => i.naam).sort(byCount).slice(0, 5).map((i) => i.naam);
  return [...new Set([...near, ...shared])].slice(0, MAX_CANDIDATES);
}

function unknown(field: Field, value: string, qs: readonly string[], items: readonly Item[]): never {
  const near = items.length <= SHORT_LIST ? items.map((i) => i.naam) : suggestions(value, qs, items);
  const hint = near.length ? `Nearest: ${near.join("; ")}. ` : "";
  throw inputError(`${field} "${value}" matches no value on open.overheid.nl`, `${hint}woo_search with groepeerOp: "${field}" lists them.`);
}

function ambiguous(field: Field, value: string, hits: readonly Item[]): never {
  const top = [...hits].sort(byCount).slice(0, MAX_CANDIDATES);
  throw inputError(`${field} "${value}" matches ${hits.length} values`, `Use the full name: ${top.map(label).join("; ")}.`);
}

/** The only value holding the words, said in a note; else an error. */
function onlyOneHolding(field: Field, value: string, qs: readonly string[], items: readonly Item[]): Resolved {
  const hits = holding(items, qs);
  if (hits.length === 0) return unknown(field, value, qs, items);
  if (new Set(hits.map((h) => h.words)).size > 1) return ambiguous(field, value, hits);
  const namen = hits.map((h) => h.naam);
  return { namen, notes: [`${field} "${value}" is taken as ${namen.join(" + ")}.`] };
}

function exact(hits: readonly Item[]): Resolved {
  return { namen: hits.map((h) => h.naam), notes: [] };
}

/** The names a person may mean, as `words`. */
function organisationVariants(value: string): string[] {
  const typed = bareName(value);
  const full = expandAbbreviation(typed, WOO_ABBREVIATIONS);
  if (full !== undefined) return [full];
  return [...new Set([words(value), typed, ...placeVariants(typed)])].filter((q) => q !== "");
}

/** "Utrecht" → gemeente Utrecht (and a note when a provincie has the name too). */
function prefixed(value: string, qs: readonly string[], items: readonly Item[]): Resolved | undefined {
  const hit = firstOf(qs, (q) => pickByPrefix(q, items, (i) => i.naam, PREFIXES));
  if (!hit) return undefined;
  const resolved = exact(hit.hits);
  if (hit.other) resolved.notes.push(`"${value}" is ${resolved.namen.join(" + ")}; ${hit.other.naam} is also there: give its full name for that one.`);
  return resolved;
}

function siblingNote(r: Resolved, items: readonly Item[]): string[] {
  const picked = new Set(r.namen.map(words));
  const family = [...picked].flatMap((name) => FAMILY_OF.get(name) ?? []);
  const others = items.filter((i) => family.includes(i.words) && !picked.has(i.words));
  return others.length ? [`Related ministries file under their own name and are not included: ${others.map(label).join("; ")}.`] : [];
}

function organisation(value: string, items: readonly Item[]): Resolved {
  const qs = organisationVariants(value);
  const hits = named(items, qs);
  const resolved = hits ? exact(hits) : (prefixed(value, qs, items) ?? onlyOneHolding("organisatie", value, qs, items));
  resolved.notes.push(...siblingNote(resolved, items));
  return resolved;
}

function listed(field: Field, value: string, items: readonly Item[]): Resolved {
  const q = words(value);
  const group = GROUPS[field]?.get(q);
  const hits = group ? items.filter((i) => group.includes(i.words)) : named(items, [q]);
  return hits?.length ? exact(hits) : onlyOneHolding(field, value, [q], items);
}

export function resolveName(field: Field, value: string, rows: readonly Count[]): Resolved {
  const items = rows.map(({ naam, aantal }) => ({ naam, aantal, words: words(naam) }));
  return field === "organisatie" ? organisation(value, items) : listed(field, value, items);
}
