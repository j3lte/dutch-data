/** woo_search: filter names resolved, one /zoek request; rows or, with groepeerOp, the counts per value. */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { fromPure, inputError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { FIELDS, facetList, search, searchRoute, type Field, type Page, type WooError } from "./client.ts";
import { resolveName } from "./names.ts";
import { NOTE_NO_HITS, preferenceNotes } from "./notes.ts";

type Obj = Record<string, unknown>;
type Run<A> = Effect.fn.Return<A, WooError, Upstream | Cache>;

export interface SearchInput {
  zoek?: string | undefined;
  organisatie?: string | undefined;
  categorie?: string | undefined;
  soort?: string | undefined;
  thema?: string | undefined;
  van?: string | undefined;
  tot?: string | undefined;
  sorteer?: "relevantie" | "nieuw" | undefined;
  groepeerOp?: Field | undefined;
  top?: number | undefined;
  limit: number;
  offset?: number | undefined;
}

export const DEFAULT_TOP = 25;
export const PAGE_SIZES = [10, 20, 50] as const;

interface Plan {
  filters: [Field, string[]][];
  notes: string[];
}

/** The filter names in upstream's spelling; the facet list is only fetched when there is a name to look up. */
const planOf = Effect.fn("woo.plan")(function* (i: SearchInput): Run<Plan> {
  const asked = (Object.keys(FIELDS) as Field[]).flatMap((field) => {
    const value = i[field];
    return value ? [[field, value] as const] : [];
  });
  const plan: Plan = { filters: [], notes: [] };
  if (asked.length === 0) return plan;
  const facets = yield* facetList();
  for (const [field, value] of asked) {
    const resolved = yield* fromPure(() => resolveName(field, value, facets[field]));
    plan.filters.push([field, resolved.namen]);
    plan.notes.push(...resolved.notes);
  }
  return plan;
});

/** YYYY-MM-DD (checked by the schema) → upstream's dd-mm-yyyy. */
export function dutchDate(day: string): string {
  return day.split("-").reverse().join("-");
}

/** Upstream splits a filter value on commas (and then finds nothing) unless the comma arrives still encoded. */
function filterValue(name: string): string {
  return name.replaceAll(",", "%2C");
}

/** The query without paging, in one fixed order (it is the cache key). */
function queryOf(i: SearchInput, plan: Plan): URLSearchParams {
  const q = new URLSearchParams();
  if (i.zoek) q.set("zoektekst", i.zoek);
  for (const [field, names] of plan.filters) for (const name of names) q.append(FIELDS[field], filterValue(name));
  if (i.van) q.set("publicatiedatumVan", dutchDate(i.van));
  if (i.tot) q.set("publicatiedatumTot", dutchDate(i.tot));
  return q;
}

/** Upstream knows three page sizes: the smallest that holds `limit`. */
export function pageSize(limit: number): number {
  return PAGE_SIZES.find((n) => n >= limit) ?? PAGE_SIZES[2];
}

function filtered(plan: Plan): Obj {
  return plan.filters.length ? { gefilterd: Object.fromEntries(plan.filters) } : {};
}

function withNotes(out: Obj, notes: string[]): Obj {
  return notes.length ? { ...out, notes } : out;
}

/** The notes rows and counts share. */
function commonNotes(i: SearchInput, plan: Plan, page: Page): string[] {
  return [...plan.notes, ...(page.totaal === 0 && i.zoek ? [NOTE_NO_HITS] : []), ...preferenceNotes(page.facets)];
}

const rows = Effect.fn("woo.rows")(function* (i: SearchInput, plan: Plan): Run<Obj> {
  const q = queryOf(i, plan);
  if ((i.sorteer ?? (i.zoek ? "relevantie" : "nieuw")) === "nieuw") q.set("sort", "publicatiedatum");
  q.set("aantalResultaten", String(pageSize(i.limit)));
  const offset = i.offset ?? 0;
  if (offset) q.set("start", String(offset));
  const page = yield* search(q, searchRoute("s", q));
  const shown = page.rows.slice(0, i.limit);
  const next = offset + shown.length;
  const notes = commonNotes(i, plan, page);
  if (page.totaal > 0 && shown.length === 0) notes.push(`offset ${offset} is past the end.`);
  const more = shown.length > 0 && next < page.totaal ? { volgende: next } : {};
  return withNotes({ totaal: page.totaal, getoond: shown.length, ...more, ...filtered(plan), documenten: shown }, notes);
});

/** Why the counts may not add up to the total. */
const GROUP_NOTES: Partial<Record<Field, string>> = {
  categorie: "Many documents have no category, so the counts add up to less than totaal.",
  thema: "A document can have several themes: the counts overlap.",
};

function groupNotes(i: SearchInput, plan: Plan, field: Field, left: number): string[] {
  const own = plan.filters.some(([f]) => f === field);
  const why = GROUP_NOTES[field];
  return [
    ...(own ? [`${field} is filtered, so only the selected values are counted.`] : []),
    ...(why && !own ? [why] : []),
    ...(left > 0 ? [`${left} more values: raise top.`] : []),
  ];
}

/** Every answer counts its filtered set per value, so the counts cost one request with the smallest page. */
const grouped = Effect.fn("woo.grouped")(function* (i: SearchInput, field: Field, plan: Plan): Run<Obj> {
  const q = queryOf(i, plan);
  q.set("aantalResultaten", String(PAGE_SIZES[0]));
  const page = yield* search(q, searchRoute("g", q));
  const all = [...page.facets[field]].sort((a, b) => b.aantal - a.aantal || a.naam.localeCompare(b.naam, "nl"));
  const shown = all.slice(0, i.top ?? DEFAULT_TOP);
  const notes = [...commonNotes(i, plan, page), ...groupNotes(i, plan, field, all.length - shown.length)];
  return withNotes({ totaal: page.totaal, ...filtered(plan), groepeerOp: field, groepen: shown }, notes);
});

export const searchRun = Effect.fn("woo.search")(function* (i: SearchInput): Run<Obj> {
  if (i.van && i.tot && i.van > i.tot) return yield* Effect.fail(inputError(`van ${i.van} is after tot ${i.tot}`, "Swap the dates."));
  const plan = yield* planOf(i);
  return yield* i.groepeerOp ? grouped(i, i.groepeerOp, plan) : rows(i, plan);
});
