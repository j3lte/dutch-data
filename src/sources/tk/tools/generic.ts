/** Generic OData access: counts, distributions, change counts, raw queries (read-only GETs on the gegevensmagazijn). */
import { Effect, Schema } from "effect";
import { inputError, ToolInputError, UpstreamError } from "../../../core/errors.ts";
import { optBool, optInt, optStr, optStrList, str } from "../../../core/schema.ts";
import { defineTool, type ToolDef } from "../../../core/tool.ts";
import { applyPages, clean, count, counted, groupBy, list, MAX_APPLY_PAGES, one, PAGE, truncatedNavs, type ListResult, type Params, type Tk, type TkFn } from "../odata.ts";
import { isDay, nlDate } from "../../../lib/dates.ts";
import { failOnV4Names } from "../v5-check.ts";

const ENTITY_SET = /^[A-Z][A-Za-z]+$/;
/** EntitySet, optional key `(guid)` or `/guid`, optional navigation / $count segments. No `..`, no query string. */
const RAW_PATH = /^[A-Z][A-Za-z]+(\([0-9a-fA-F-]{36}\)|\/[0-9a-fA-F-]{36})?(\/[A-Za-z$][A-Za-z0-9_]*)*$/;
const ISO_OR_DAY = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:\d{2}))?$/;
const MAX_RAW = 1000;
/** A key, a $count or a key at the end: one response, not a collection to page. */
const SINGLE_PATH = /\(|\/\$count$|\/[0-9a-fA-F-]{36}$/;
/** What hangs under one entity: a list (Persoon/<guid>/PersoonReis), one entity or one value, which only the answer tells. */
const UNDER_ENTITY = /\/[0-9a-fA-F-]{36}\//;
/** The address of a count, or of a later page of a list: a 204 there is no "nothing". */
const COUNT_OR_LATER_PAGE = /\/\$count(?:\?|$)|skip(?:token)?=/i;

const DEFAULT_SETS = [
  "Persoon",
  "Fractie",
  "Commissie",
  "Zaak",
  "Document",
  "Besluit",
  "Stemming",
  "Activiteit",
  "Agendapunt",
  "Toezegging",
  "Vergadering",
  "Verslag",
  "Kamerstukdossier",
] as const;

const entitySet = str("Entity set, e.g. Zaak, Stemming, ZaakActor", { pattern: ENTITY_SET, message: "expected an entity set name such as Zaak" });

// The OData service answered a 3 000-character $filter and failed (500) at 4 000; a 100-GUID `in` list is ~1 200
// characters (probed 2026-12). Expression arguments may go up to that; the rest keep the 2 000 default.
const ODATA_EXPRESSION_MAX = 4000;

const filter = optStr("OData $filter incl. Verwijderd eq false; dates as 2026-12-01T00:00:00+01:00", { min: 1 });

const countTool = defineTool({
  name: "tk_count",
  title: "Count rows (OData)",
  description: "Count rows of an entity set matching an OData $filter (1 tiny call) instead of downloading them. Distribution: " + "tk_group_by.",
  parameters: Schema.Struct({ entitySet, filter }),
  readOnly: true,
  argLimits: { filter: ODATA_EXPRESSION_MAX },
  positional: ["entitySet"],
  handler({ entitySet: set, filter: f }) {
    return Effect.flatMap(failOnV4Names(set, { $filter: f }), () => Effect.map(count(set, f), (n) => ({ [set]: n })));
  },
});

const groupByTool = defineTool({
  name: "tk_group_by",
  title: "Distribution / ranking (OData $apply)",
  description: "Server-side groupby with counts, largest first: distributions, rankings and exact Soort/Status values without " + "downloading rows.",
  parameters: Schema.Struct({
    entitySet,
    properties: str('Comma-separated properties, e.g. "Naam,FractieNaam"', { min: 1, commaList: true }),
    filter,
    top: optInt(`Only the N largest groups; default all (up to ${MAX_APPLY_PAGES * PAGE})`, { min: 1, max: PAGE }),
  }),
  readOnly: true,
  argLimits: { filter: ODATA_EXPRESSION_MAX },
  positional: ["entitySet", "properties"],
  handler({ entitySet: set, properties, filter: f, top }) {
    // the properties are looked up like a $select: a comma-separated list of names
    return Effect.flatMap(failOnV4Names(set, { $select: properties, $filter: f }), () =>
      Effect.map(groupBy(set, properties, { filter: f, orderby: "n desc", top }), ({ rows, afgekapt }) => ({ groepen: rows.length, afgekapt, rows })),
    );
  },
});

const changes = defineTool({
  name: "tk_changes",
  title: "What changed since",
  description: 'Rows changed (ApiGewijzigdOp) since a moment, per entity set: a cheap "what\'s new" check before re-querying.',
  parameters: Schema.Struct({
    since: str("Day or ISO timestamp", {
      pattern: ISO_OR_DAY,
      message: "expected YYYY-MM-DD or an ISO timestamp",
      refine: { test: (v) => isDay(v.slice(0, 10)), message: "not a real calendar date" },
    }),
    entitySets: optStrList(`Entity sets; default the ${DEFAULT_SETS.length} main ones`, { item: { pattern: ENTITY_SET } }),
  }),
  readOnly: true,
  positional: ["since"],
  handler: Effect.fn("tk.tk_changes")(function* ({ since, entitySets }) {
    const sets: readonly string[] = entitySets?.length ? entitySets : DEFAULT_SETS;
    const at = nlDate(since);
    const n = yield* Effect.forEach(sets, (set) => count(set, `ApiGewijzigdOp gt ${at}`), { concurrency: 6 });
    const out: Record<string, number> = {};
    for (let i = 0; i < sets.length; i++) out[sets[i] as string] = n[i] ?? 0;
    return out;
  }),
});

const raw = defineTool({
  name: "tk_raw",
  raw: true,
  title: "Raw OData query",
  description:
    "Read-only OData v5 query for what other tk_ tools don't cover. Verwijderd eq false on root and every expand; " + "$search is ignored (use contains).",
  parameters: Schema.Struct({
    path: str("Entity set or path: Zaak, Persoon(<guid>)/PersoonReis, Zaak/$count", {
      pattern: RAW_PATH,
      message: "expected EntitySet, EntitySet(<guid>), EntitySet/<guid>/Nav or EntitySet/$count",
    }),
    filter: optStr("$filter", { min: 1 }),
    select: optStr("$select", { min: 1 }),
    expand: optStr("$expand, e.g. ZaakActor($select=Naam)", { min: 1 }),
    orderby: optStr("$orderby", { min: 1 }),
    apply: optStr("$apply", { min: 1 }),
    compute: optStr("$compute", { min: 1 }),
    count: optBool("Add $count=true"),
    top: optInt("Max rows; default 25 (with apply: all)", { min: 1, max: MAX_RAW }),
  }),
  readOnly: true,
  argLimits: { filter: ODATA_EXPRESSION_MAX, expand: ODATA_EXPRESSION_MAX, apply: ODATA_EXPRESSION_MAX, compute: ODATA_EXPRESSION_MAX },
  positional: ["path"],
  handler(o) {
    return rawQuery(o);
  },
});

interface RawInput {
  path: string;
  filter?: string;
  select?: string;
  expand?: string;
  orderby?: string;
  apply?: string;
  compute?: string;
  count?: boolean;
  top?: number;
}

/**
 * Raw GETs stay stored 15 minutes: the Kamer changes daily, and the keys hold the final URL (or the max) with every
 * param. Only a success is stored.
 */
const RAW_TTL_S = 15 * 60;

const rawQuery = Effect.fn("tk.rawQuery")(function* (o: RawInput): TkFn<unknown> {
  if (o.path.endsWith("/resource"))
    return yield* inputError("binary resources are not returned by tk_raw", "Read documents with tk_text, stenograms with tk_transcript.");
  yield* failOnV4Names(o.path, { $filter: o.filter, $select: o.select, $expand: o.expand, $orderby: o.orderby, $apply: o.apply, $compute: o.compute });
  const p: Params = {
    $filter: o.filter,
    $select: o.select,
    $expand: o.expand,
    $orderby: o.orderby,
    $apply: o.apply,
    $compute: o.compute,
    $count: o.count ? "true" : undefined,
  };
  // a single entity or a $count is one response, not a collection to page
  if (SINGLE_PATH.test(o.path) && !o.apply) return yield* orNone(Effect.map(one<unknown>(o.path, p, RAW_TTL_S), clean));
  if (o.apply) {
    // $top above 250 is an HTTP 400 with $apply too: larger tops are reached by following the pages
    if (o.top !== undefined && o.top <= PAGE) p.$top = o.top;
    const r = yield* applyPages<unknown>(o.path, p, o.top ?? MAX_RAW, RAW_TTL_S);
    return shaped(r.rows, undefined, r.afgekapt);
  }
  const max = o.top ?? 25;
  const under = UNDER_ENTITY.test(o.path);
  // from 250 rows on no $top is sent, and a $count makes the server tell one entity from a list in its place
  if (max >= PAGE && under) p.$count = "true";
  const page: Tk<ListResult<unknown>> = (p.$count ? counted : list)(o.path, p, max, RAW_TTL_S);
  const found = page.pipe(
    Effect.map((r) => shaped(r.rows, o.count ? r.count : undefined, r.more === true)),
    Effect.catchIf(isNoCollection, () => Effect.map(one<unknown>(o.path, { ...p, $count: o.count ? "true" : undefined }, RAW_TTL_S), clean)),
  );
  return yield* under ? orNone(found) : found;
});

/**
 * The refusal of a page size on a path to one entity or value, such as `FractieZetelPersoon/<guid>/Persoon`: "The
 * requested resource is not a collection. Query options $filter, $orderby, $count, $skip, and $top can be applied only
 * on collections." (live 2027-01-02). Without it the same path gives what it leads to.
 */
function isNoCollection(e: unknown): boolean {
  return e instanceof ToolInputError && e.message.includes("is not a collection");
}

/** What a path from one entity leads to; null for the 204 by which OData says that there is nothing. */
function orNone(found: Tk<unknown>): Tk<unknown> {
  return Effect.catchIf(found, (e) => e instanceof UpstreamError && e.status === 204 && !COUNT_OR_LATER_PAGE.test(e.url ?? ""), () => Effect.succeed(null));
}

/** Rows as is, or an object when there is a count or a truncation to report. */
function shaped(rows: unknown[], c: number | undefined, more: boolean): unknown {
  const cleaned = clean(rows);
  const nested = truncatedNavs(rows);
  if (c === undefined && !more && !nested.length) return cleaned;
  const notes: string[] = [];
  if (more) notes.push("meer rijen beschikbaar: verhoog top (max 1000) of vernauw filter");
  if (nested.length) notes.push(`geneste lijst(en) afgekapt op 250 rijen: ${nested.join(", ")}`);
  return {
    ...(c === undefined ? {} : { count: c }),
    rows: cleaned,
    afgekapt: more || nested.length > 0,
    ...(notes.length ? { let_op: notes.join("; ") } : {}),
  };
}

export const genericTools: ToolDef[] = [countTool, groupByTool, changes, raw];
