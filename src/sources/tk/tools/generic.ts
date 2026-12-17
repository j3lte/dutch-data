/** Generic OData access: counts, distributions, change counts, raw queries (read-only GETs on the gegevensmagazijn). */
import { z } from "zod";
import { ToolInputError } from "../../../errors.ts";
import { defineTool, type ToolDef } from "../../types.ts";
import { applyPages, clean, count, groupBy, list, MAX_APPLY_PAGES, one, PAGE, truncatedNavs, type Params } from "../odata.ts";
import { pool } from "../../../lib/concurrency.ts";
import { isDay, nlDate } from "../../../lib/dates.ts";

const ENTITY_SET = /^[A-Z][A-Za-z]+$/;
/** EntitySet, optional key `(guid)` or `/guid`, optional navigation / $count segments. No `..`, no query string. */
const RAW_PATH = /^[A-Z][A-Za-z]+(\([0-9a-fA-F-]{36}\)|\/[0-9a-fA-F-]{36})?(\/[A-Za-z$][A-Za-z0-9_]*)*$/;
const ISO_OR_DAY = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:\d{2}))?$/;
const MAX_RAW = 1000;
/** A key, a $count or a key at the end: one response, not a collection to page. */
const SINGLE_PATH = /\(|\/\$count$|\/[0-9a-fA-F-]{36}$/;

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

const entitySet = z
  .string()
  .regex(ENTITY_SET, "expected an entity set name such as Zaak")
  .describe("Entity set, e.g. Zaak, Stemming, ZaakActor");

const filter = z
  .string()
  .min(1)
  .optional()
  .describe("OData $filter incl. Verwijderd eq false; dates as 2026-12-01T00:00:00+01:00");

const countTool = defineTool({
  name: "tk_count",
  title: "Count rows (OData)",
  description:
    "Count rows of an entity set matching an OData $filter (1 tiny call) instead of downloading them. Distribution: " +
    "tk_group_by.",
  inputSchema: z.object({ entitySet, filter }),
  readOnly: true,
  positional: ["entitySet"],
  async handler({ entitySet: set, filter: f }) {
    return { [set]: await count(set, f) };
  },
});

const groupByTool = defineTool({
  name: "tk_group_by",
  title: "Distribution / ranking (OData $apply)",
  description:
    "Server-side groupby with counts, largest first: distributions, rankings and exact Soort/Status values without " +
    "downloading rows.",
  inputSchema: z.object({
    entitySet,
    properties: z.string().min(1).describe('Comma-separated properties, e.g. "ActorNaam,ActorFractie"'),
    filter,
    top: z.number().int().min(1).max(PAGE).optional().describe(`Only the N largest groups; default all (up to ${MAX_APPLY_PAGES * PAGE})`),
  }),
  readOnly: true,
  positional: ["entitySet", "properties"],
  async handler({ entitySet: set, properties, filter: f, top }) {
    const { rows, afgekapt } = await groupBy(set, properties, { filter: f, orderby: "n desc", top });
    return { groepen: rows.length, afgekapt, rows };
  },
});

const changes = defineTool({
  name: "tk_changes",
  title: "What changed since",
  description:
    "Rows changed (ApiGewijzigdOp) since a moment, per entity set: a cheap \"what's new\" check before re-querying.",
  inputSchema: z.object({
    since: z
      .string()
      .regex(ISO_OR_DAY, "expected YYYY-MM-DD or an ISO timestamp")
      .refine((v) => isDay(v.slice(0, 10)), "not a real calendar date")
      .describe("Day or ISO timestamp"),
    entitySets: z.array(z.string().regex(ENTITY_SET)).optional().describe(`Entity sets; default the ${DEFAULT_SETS.length} main ones`),
  }),
  readOnly: true,
  positional: ["since"],
  async handler({ since, entitySets }) {
    const sets: readonly string[] = entitySets?.length ? entitySets : DEFAULT_SETS;
    const at = nlDate(since);
    const n = await pool(sets, (set) => count(set, `ApiGewijzigdOp gt ${at}`), 6);
    const out: Record<string, number> = {};
    for (let i = 0; i < sets.length; i++) out[sets[i] as string] = n[i] ?? 0;
    return out;
  },
});

const raw = defineTool({
  name: "tk_raw",
  raw: true,
  title: "Raw OData query",
  description:
    "Read-only OData v4 query for what other tk_ tools don't cover. Verwijderd eq false on root and every expand; " +
    "$search is ignored (use contains).",
  inputSchema: z.object({
    path: z
      .string()
      .regex(RAW_PATH, "expected EntitySet, EntitySet(<guid>), EntitySet/<guid>/Nav or EntitySet/$count")
      .describe("Entity set or path: Zaak, Persoon(<guid>)/PersoonReis, Zaak/$count"),
    filter: z.string().min(1).optional().describe("$filter"),
    select: z.string().min(1).optional().describe("$select"),
    expand: z.string().min(1).optional().describe("$expand, e.g. ZaakActor($select=ActorNaam)"),
    orderby: z.string().min(1).optional().describe("$orderby"),
    apply: z.string().min(1).optional().describe("$apply"),
    compute: z.string().min(1).optional().describe("$compute"),
    count: z.boolean().optional().describe("Add $count=true"),
    top: z
      .number()
      .int()
      .min(1)
      .max(MAX_RAW)
      .optional()
      .describe("Max rows; default 25 (with apply: all)"),
  }),
  readOnly: true,
  positional: ["path"],
  async handler(o) {
    if (o.path.endsWith("/resource")) throw new ToolInputError("binary resources are not returned by tk_raw", "Read documents with tk_text, stenograms with tk_transcript.");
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
    if (SINGLE_PATH.test(o.path) && !o.apply) return clean(await one<unknown>(o.path, p));
    if (o.apply) {
      // $top above 250 is an HTTP 400 with $apply too: larger tops are reached by following the pages
      if (o.top !== undefined && o.top <= PAGE) p.$top = o.top;
      const r = await applyPages<unknown>(o.path, p, o.top ?? MAX_RAW);
      return shaped(r.rows, undefined, r.afgekapt);
    }
    const r = await list<unknown>(o.path, p, o.top ?? 25);
    return shaped(r.rows, r.count, r.more === true);
  },
});

/** Rows as is, or an object when there is a count or a truncation to report. */
function shaped(rows: unknown[], c: number | undefined, more: boolean): unknown {
  const cleaned = clean(rows);
  const nested = truncatedNavs(rows);
  if (c === undefined && !more && !nested.length) return cleaned;
  const notes: string[] = [];
  if (more) notes.push("meer rijen beschikbaar: verhoog top (max 1000) of vernauw filter");
  if (nested.length) notes.push(`geneste lijst(en) afgekapt op 250 rijen: ${nested.join(", ")}`);
  return { ...(c === undefined ? {} : { count: c }), rows: cleaned, afgekapt: more || nested.length > 0, ...(notes.length ? { let_op: notes.join("; ") } : {}) };
}

export const genericTools: ToolDef[] = [countTool, groupByTool, changes, raw];
