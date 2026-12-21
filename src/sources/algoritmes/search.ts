/** algoritmes_search: filters → one register query; rows (newest registered first) or, with groepeerOp, the counts per value. */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { fromPure, inputError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { query, type AlgError } from "./client.ts";
import { GROUPS } from "./constants.ts";
import { resolvedFilters, type Body, type Filters } from "./filters.ts";
import { NOTE_INCOMPLETE, NOTE_MINISTRY, NOTE_MULTI, NOTE_OVERLAP } from "./notes.ts";
import { facets, resolveOrganisation, type Org } from "./organisation.ts";
import { facetRows, pageOf, type Answer, type Page } from "./shape.ts";

type Obj = Record<string, unknown>;
type GroupBy = keyof typeof GROUPS;
type Run<A> = Effect.fn.Return<A, AlgError, Upstream | Cache>;

export interface SearchInput extends Filters {
  groepeerOp?: GroupBy | undefined;
  top: number;
  pagina: number;
}

/** The register serves at most 100 rows a page. */
export const MAX_ROWS = 100;
const MAX_CANDIDATES = 10;

interface Counted {
  totaal: number;
  groups: { waarde: string; label: string; aantal: number; hasChildren: boolean }[];
}

function counted(facet: string) {
  return (a: Answer): Counted => ({ totaal: a.total_count ?? 0, groups: facetRows(a, facet) });
}

function bodyOf(i: SearchInput, org: Org | undefined, page: number, limit: number): Body {
  const body: Body = { page, limit, ...resolvedFilters(i) };
  if (org?.key) {
    body.organisation = org.key;
    // a body with units (a ministry's agencies, a gemeenschappelijke regeling) counts as the site does: the whole tree
    body.include_children = true;
  }
  return body;
}

function orgOutput(org: Org | undefined, page: Page | undefined): Obj {
  if (!org?.key) return {};
  const naam = org.naam ?? page?.rows.find((r) => r.orgId === org.key)?.organisatie ?? null;
  return { organisatie: { naam, orgId: org.key, ...(org.heeftOnderdelen ? { inclusiefOnderdelen: true } : {}) } };
}

function orgNotes(org: Org | undefined): string[] {
  if (!org) return [];
  const ministry = org.naam?.startsWith("Ministerie van") || org.key?.startsWith("mnre");
  return [...org.notes, ...(ministry ? [NOTE_MINISTRY] : [])];
}

/** A name nobody registered under: an honest empty answer with the nearest names. */
function unknownOrganisation(i: SearchInput, org: Org): Obj {
  const near = org.suggestions?.length ? ` Nearest: ${org.suggestions.join("; ")}.` : "";
  const notities = [`No organisation named "${i.organisatie}" has registered algorithms.${near}`, NOTE_INCOMPLETE];
  const empty = i.groepeerOp ? { groepen: [] } : { getoond: 0, pagina: i.pagina, algoritmes: [] };
  return { totaal: 0, ...empty, notities };
}

/** A leverancier that matched nothing: retry in the register's spelling, or name the closest providers. */
const providerHint = Effect.fn("algoritmes.providerHint")(function* (name: string): Run<{ retry?: string; hint: string }> {
  const names = (yield* facets()).leveranciers;
  const q = name.trim().toLowerCase();
  const same = names.filter((n) => n.toLowerCase() === q);
  const retry = same.length === 1 ? same[0] : undefined;
  if (retry !== undefined && retry !== name) return { retry, hint: `leverancier "${name}" is spelled "${retry}" in the register` };
  const near = names.filter((n) => n.toLowerCase().includes(q)).slice(0, MAX_CANDIDATES);
  return { hint: near.length ? `No exact leverancier "${name}"; similar: ${near.join("; ")}` : `No leverancier like "${name}" in the register` };
});

function rowsNotes(i: SearchInput, page: Page, extra: readonly string[], org: Org | undefined): string[] {
  const end = (i.pagina - 1) * i.top + page.rows.length;
  const more = page.totaal > end ? [`${page.totaal - end} more: pagina ${i.pagina + 1}`] : [];
  return [...orgNotes(org), ...extra, ...more, NOTE_INCOMPLETE];
}

const rows = Effect.fn("algoritmes.rows")(function* (i: SearchInput, org: Org | undefined): Run<Obj> {
  const body = bodyOf(i, org, i.pagina, i.top);
  let page = yield* query("rows", body, pageOf);
  const extra: string[] = [];
  if (page.totaal === 0 && i.leverancier) {
    const h = yield* providerHint(i.leverancier);
    if (h.retry !== undefined) page = yield* query("rows", { ...body, provider: h.retry }, pageOf);
    extra.push(h.hint);
  }
  return { totaal: page.totaal, pagina: i.pagina, getoond: page.rows.length, ...orgOutput(org, page), algoritmes: page.rows, notities: rowsNotes(i, page, extra, org) };
});

function groupNotes(i: SearchInput, dim: GroupBy, c: Counted, cut: number, org: Org | undefined): string[] {
  const notes = orgNotes(org);
  // a filtered dimension's facet lists only the selected value (the organisation facet lists the selected tree)
  if (dim !== "organisatie" && i[dim] !== undefined) notes.push(`Filtered by ${dim}: only the selected value is counted.`);
  if (c.groups.some((g) => g.hasChildren)) notes.push(NOTE_OVERLAP);
  if (dim === "categorie" || dim === "impacttoets") notes.push(NOTE_MULTI);
  if (cut > 0) notes.push(`${cut} more groups; raise top`);
  notes.push(NOTE_INCOMPLETE);
  return notes;
}

function groupRows(dim: GroupBy, c: Counted, top: number): Obj[] {
  const sorted = [...c.groups].sort((a, b) => b.aantal - a.aantal || a.label.localeCompare(b.label, "nl"));
  return sorted.slice(0, top).map((g) => ({ waarde: g.waarde, label: g.label, aantal: g.aantal, ...(dim === "organisatie" ? { heeftOnderdelen: g.hasChildren } : {}) }));
}

const grouped = Effect.fn("algoritmes.grouped")(function* (i: SearchInput, dim: GroupBy, org: Org | undefined): Run<Obj> {
  // limit 1: the facet counts of the filtered set come with any answer
  const c = yield* query(`groups:${dim}`, bodyOf(i, org, 1, 1), counted(GROUPS[dim]));
  return { totaal: c.totaal, ...orgOutput(org, undefined), groepeerOp: dim, groepen: groupRows(dim, c, i.top), notities: groupNotes(i, dim, c, Math.max(0, c.groups.length - i.top), org) };
});

/** Checks every filter before any request; returns the validated organisation type key. */
function prepare(i: SearchInput): string | undefined {
  if (!i.groepeerOp && i.top > MAX_ROWS) throw inputError(`top ${i.top} is more than ${MAX_ROWS} rows`, `Use top up to ${MAX_ROWS} with pagina for more, or groepeerOp for counts (top up to 400).`);
  return resolvedFilters(i).organisationtype;
}

export const searchRun = Effect.fn("algoritmes.search")(function* (i: SearchInput): Run<Obj> {
  const type = yield* fromPure(() => prepare(i));
  const org = yield* resolveOrganisation(i, type);
  if (org && !org.key) return unknownOrganisation(i, org);
  return yield* (i.groepeerOp ? grouped(i, i.groepeerOp, org) : rows(i, org));
});
