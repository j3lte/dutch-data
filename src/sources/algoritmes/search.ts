/** algoritmes_search: filters → one register query; rows (newest registered first) or, with groepeerOp, the counts per value. */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { fromPure } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { query, type AlgError } from "./client.ts";
import { GROUPS, type GroupBy } from "./constants.ts";
import { provider, resolvedFilters, type Body, type Filters, type ResolvedFilters } from "./filters.ts";
import { NOTE_INCOMPLETE, NOTE_MINISTRY, NOTE_MULTI, NOTE_OVERLAP, NOTE_TOP, noteFiltered, noteFuzzy } from "./notes.ts";
import { facets, liveLists, resolveOrganisation, type Org } from "./organisation.ts";
import { PROBE_ROWS, countsOf, pageOf, providerRows, type Answer, type Counts, type Group, type Obj, type Page } from "./shape.ts";

type Run<A> = Effect.fn.Return<A, AlgError, Upstream | Cache>;

/** Groups shown when top is not given. */
export const DEFAULT_TOP = 25;

export interface SearchInput extends Filters {
  groepeerOp?: GroupBy | undefined;
  limit: number;
  top: number;
  pagina: number;
}

/** A checked query: the body's filters, and what there is to say about how they were read. */
interface Plan extends ResolvedFilters {
  org: Org | undefined;
}

/** The filters in the register's spelling. A value the constants do not know is looked up in the live lists before it is refused. */
const resolveLists = Effect.fn("algoritmes.lists")(function* (i: SearchInput): Run<ResolvedFilters> {
  const known = fromPure(() => resolvedFilters(i));
  if (!i.organisatietype && !i.ministerie && !i.categorie) return yield* known;
  return yield* Effect.catchTag(known, "ToolInputError", (refused) =>
    Effect.matchEffect(facets(), {
      onFailure: () => Effect.fail(refused),
      onSuccess: (live) => fromPure(() => resolvedFilters(i, liveLists(live))),
    }),
  );
});

const planOf = Effect.fn("algoritmes.plan")(function* (i: SearchInput): Run<Plan> {
  const { body, notes } = yield* resolveLists(i);
  const org = yield* resolveOrganisation(i);
  if (org?.key !== undefined) {
    body.organisation = org.key;
    // a body with units (a ministry's agencies) counts as the site does: the whole tree
    body.include_children = true;
  }
  if (i.leverancier) {
    const p = provider(i.leverancier, providerRows(yield* facets()));
    body.provider = p.key;
    if (p.note !== undefined) notes.push(p.note);
  }
  return { body, notes, org };
});

function orgOutput(org: Org | undefined): Obj {
  if (org?.key === undefined) return {};
  return { organisatie: { naam: org.naam ?? null, orgId: org.key, ...(org.heeftOnderdelen ? { inclusiefOnderdelen: true } : {}) } };
}

/** Why a query for one organisation gave nothing: an unknown id, or a type it does not have. */
function emptyNotes(i: SearchInput, plan: Plan): string[] {
  const org = plan.org;
  if (org?.key === undefined) return [];
  if (org.unknown) return [`No organisation in the register has id ${org.key}.`];
  if (!i.organisatietype) return [];
  const { organisation: _o, include_children: _c, organisationtype: _t, ...others } = plan.body;
  const name = org.naam ?? org.key;
  return Object.keys(others).length
    ? [`${name} may not be of organisatietype "${i.organisatietype}": try without it.`]
    : [`Nothing is both organisatie ${name} and organisatietype "${i.organisatietype}": leave organisatietype out.`];
}

/** The notes rows and counts share, the ones that change how the numbers read first. */
function commonNotes(i: SearchInput, plan: Plan, answer: { totaal: number; fuzzy: boolean }): string[] {
  const ministry = plan.org?.naam?.startsWith("Ministerie van") || plan.org?.key?.startsWith("mnre");
  return [
    ...(answer.fuzzy && i.zoek ? [noteFuzzy(i.zoek)] : []),
    ...(answer.totaal === 0 ? emptyNotes(i, plan) : []),
    ...(plan.org?.notes ?? []),
    ...plan.notes,
    ...(ministry ? [NOTE_MINISTRY] : []),
  ];
}

/** A name the register does not list: said as such, never as "uses no algorithms". */
function unknownOrganisation(i: SearchInput, org: Org): Obj {
  const near = org.suggestions?.length ? ` Nearest: ${org.suggestions.join("; ")}.` : "";
  const notities = [`No organisation found under the name "${i.organisatie}": it may be registered under another name or not at all. Try the full official name, or groepeerOp organisatie for the list.${near}`, NOTE_INCOMPLETE];
  const empty = i.groepeerOp ? { groepeerOp: i.groepeerOp, groepen: [] } : { pagina: i.pagina, getoond: 0, algoritmes: [] };
  return { totaal: 0, ...empty, notities };
}

function pagingNotes(i: SearchInput, page: Page): string[] {
  if (page.totaal > 0 && page.rows.length === 0) return [`pagina ${i.pagina} is past the last page.`];
  const left = page.totaal - (i.pagina - 1) * i.limit - page.rows.length;
  return left > 0 ? [`${left} more: pagina ${i.pagina + 1}`] : [];
}

/** The counts of a filter set: every answer carries those of all fields, so one cached request serves every groepeerOp. */
const countsFor = Effect.fn("algoritmes.counts")(function* (plan: Plan): Run<Counts> {
  const body: Body = { page: 1, limit: plan.body.searchtext === undefined ? 1 : PROBE_ROWS, ...plan.body };
  return yield* query("counts", body, (a: Answer) => countsOf(a, body));
});

/**
 * One page. A text search is judged on the first records of page 1 (PROBE_ROWS); a later or smaller page does not hold
 * those, and past the end its total is a fallback's, so there verdict and total come from the counts.
 */
const pageFor = Effect.fn("algoritmes.page")(function* (i: SearchInput, plan: Plan): Run<Page> {
  const body: Body = { page: i.pagina, limit: i.limit, ...plan.body };
  const own = query("rows", body, (a: Answer) => pageOf(a, body));
  if (body.searchtext === undefined || (i.pagina === 1 && i.limit >= PROBE_ROWS)) return yield* own;
  const [page, { totaal, fuzzy }] = yield* Effect.all([own, countsFor(plan)], { concurrency: 2 });
  // past the end upstream can return a fallback's records: they belong to no page of this search
  const rows = (i.pagina - 1) * i.limit < totaal ? page.rows : [];
  return { totaal, fuzzy, rows };
});

const rows = Effect.fn("algoritmes.rows")(function* (i: SearchInput, plan: Plan): Run<Obj> {
  const page = yield* pageFor(i, plan);
  const notities = [...commonNotes(i, plan, page), ...pagingNotes(i, page), ...(i.top === DEFAULT_TOP ? [] : [NOTE_TOP]), NOTE_INCOMPLETE];
  return { totaal: page.totaal, pagina: i.pagina, getoond: page.rows.length, ...orgOutput(plan.org), algoritmes: page.rows, notities };
});

function groupNotes(i: SearchInput, dim: GroupBy, shown: readonly Group[], left: number): string[] {
  return [
    ...(dim !== "organisatie" && i[dim] !== undefined ? [noteFiltered(dim)] : []),
    ...(dim === "organisatie" && shown.some((g) => g.hasChildren) ? [NOTE_OVERLAP] : []),
    ...(dim === "categorie" || dim === "impacttoets" ? [NOTE_MULTI] : []),
    ...(left > 0 ? [`${left} more groups; raise top`] : []),
    NOTE_INCOMPLETE,
  ];
}

function groupRow(dim: GroupBy, g: Group): Obj {
  return { waarde: g.waarde, label: g.label, aantal: g.aantal, ...(dim === "organisatie" ? { heeftOnderdelen: g.hasChildren } : {}) };
}

const grouped = Effect.fn("algoritmes.grouped")(function* (i: SearchInput, dim: GroupBy, plan: Plan): Run<Obj> {
  const c = yield* countsFor(plan);
  const all = [...(c.facets[GROUPS[dim]] ?? [])].sort((a, b) => b.aantal - a.aantal || a.label.localeCompare(b.label, "nl"));
  const shown = all.slice(0, i.top);
  const notities = [...commonNotes(i, plan, c), ...groupNotes(i, dim, shown, all.length - shown.length)];
  return { totaal: c.totaal, ...orgOutput(plan.org), groepeerOp: dim, groepen: shown.map((g) => groupRow(dim, g)), notities };
});

export const searchRun = Effect.fn("algoritmes.search")(function* (i: SearchInput): Run<Obj> {
  const plan = yield* planOf(i);
  if (plan.org && plan.org.key === undefined) return unknownOrganisation(i, plan.org);
  return yield* (i.groepeerOp ? grouped(i, i.groepeerOp, plan) : rows(i, plan));
});
