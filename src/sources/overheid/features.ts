/**
 * Shared last step for GeoJSON feature sources (OGC API Features, WFS): client-side filter/group/order on the
 * fetched features, or GeoJSON features as-is when geometry was asked for.
 */
import { inputError } from "../../core/errors.ts";
import { aggregateOnly, createSink, groupBy, localQuery, notesOf, project, type Cond, type Result, type Row, type Spec } from "./spec.ts";

/** Most features fetched for a client-side scan (group, order, non-server filters, count without numberMatched). */
export const MAX_SCAN = 10_000;

interface Feature {
  id?: unknown;
  properties?: Row | null;
}

/** What the protocol client fetched. */
export interface Fetched {
  /** First request URL (cited in the output). */
  request: string;
  feats: readonly Row[];
  laag: string;
  /** Field names the server declares (OGC queryables), besides those the features carry. */
  velden?: readonly string[];
  /**
   * The server's numberMatched, only when it counts exactly the rows asked for: the caller leaves it out when a
   * filter was (or had to be) applied locally.
   */
  matched?: number | undefined;
  /** Every feature the server matched was fetched (no next page). */
  complete: boolean;
  /** The scan stopped at MAX_SCAN features: local results cover only those. */
  capped: boolean;
  /** The server stopped giving features before numberMatched was reached (a page cap that could not be passed). */
  short?: boolean;
  /** Paging stopped at a `next` link fetched before (a looping cursor): there may be more features than fetched. */
  looped?: boolean;
}

/** A feature as a plain row: its id plus its properties. */
export function featureRow(f: Row): Row {
  const ft = f as Feature;
  return ft.id !== undefined ? { id: ft.id, ...ft.properties } : { ...ft.properties };
}

/**
 * Every field any feature has, plus the declared ones: a server may leave an empty property out, so the first feature
 * alone does not tell which fields exist.
 */
function knownFields(rows: readonly Row[], declared: readonly string[] | undefined): Set<string> {
  const known = new Set(declared);
  for (const r of rows) for (const k in r) known.add(k);
  return known;
}

/**
 * The row fields a query reads besides its filters. A grouped order is left out: it names a group column or the
 * aggregate, checked as such.
 */
function readFields(s: Spec): string[] {
  const names: string[] = [];
  const by = groupBy(s);
  if (by) names.push(...by, ...(s.agg?.veld ? [s.agg.veld] : []));
  else if (!s.count) names.push(...(s.order ? [s.order.veld] : []), ...(s.select ?? []));
  return names;
}

function fieldList(known: ReadonlySet<string>): string {
  const all = [...known];
  return `${all.slice(0, 30).join(", ")}${all.length > 30 ? ", …" : ""}`;
}

/** What the features (and the declared fields) say about the fields a query names. */
interface Fields {
  known: Set<string>;
  /** Filters that could not be judged: they go first, and there is no total. */
  unjudged: string[];
  notes: string[];
}

/**
 * A filter on a field that no feature carries would give a confident count (none or all): after a complete scan that
 * is an input error; after a cut one, or with no features at all, nothing tells, so no total is given. The fields it
 * names are added to `known`.
 */
function judgeFilters(rows: readonly Row[], { f, local }: Job, known: Set<string>): string[] {
  const missing = [...new Set(local.map((c) => c.veld))].filter((n) => !known.has(n));
  if (!missing.length) return [];
  if (rows.length && f.complete)
    throw inputError(
      `unknown field '${missing[0]}': on none of the ${rows.length} features searched`,
      `Fields: ${fieldList(known)} (overheid_query with schema: true lists them).`,
    );
  for (const n of missing) known.add(n);
  const searched = rows.length ? `op geen van de ${rows.length} doorzochte features (niet alles doorzocht)` : "niet te controleren (geen features)";
  return missing.map((n) => `filter op '${n}' is niet betrouwbaar: veld ${searched}; verkeerd gespeld? Geen totaal`);
}

/**
 * OGC API and WFS give no complete field list (queryables are only the filterable ones), so a field on none of the
 * features may be empty everywhere or misspelled: in select, order and agg it is answered with a note, not refused.
 */
function fieldsOf(rows: readonly Row[], job: Job): Fields {
  const known = knownFields(rows, job.f.velden);
  const unjudged = judgeFilters(rows, job, known);
  const missing = rows.length ? [...new Set(readFields(job.s))].filter((n) => !known.has(n)) : [];
  if (!missing.length) return { known, unjudged, notes: [] };
  const list = fieldList(known);
  const notes = missing.map((n) => `veld '${n}' staat op geen van de ${rows.length} doorzochte features (leeg of verkeerd gespeld?); velden: ${list}`);
  for (const n of missing) known.add(n);
  return { known, unjudged, notes };
}

/** One finishing job: what was fetched, what was asked, and the filters still to apply here. */
interface Job {
  f: Fetched;
  s: Spec;
  local: readonly Cond[];
}

/** What the local step counted, and whether it saw every matching feature. */
interface Counted {
  n: number;
  sawAll: boolean;
}

const CAPPED_NOTE = `alleen de eerste ${MAX_SCAN} features doorzocht; verfijn met filter (server-side =) of bbox`;
const LOOPED_NOTE =
  "paging gestopt: de server gaf een next-link die eerder al was opgehaald (rondlopende cursor), dus er kunnen meer " +
  "features zijn dan hier doorzocht; verfijn met filter of bbox";

/**
 * Total to report. A local count is exact only when every matching feature was seen; when the scan hit its cap or a
 * looping cursor it is a minimum (totaalMinimaal), never presented as the total.
 */
function totals({ f, s, local }: Job, c: Counted): Pick<Result, "totaal" | "totaalMinimaal"> {
  // an aggregate over part of the matches must not stand under their full count
  if (!s.group && f.matched !== undefined && !((f.short || f.capped) && aggregateOnly(s))) return { totaal: f.matched };
  if (!local.length && !s.group && !s.count && !aggregateOnly(s)) return {};
  if (c.sawAll) return { totaal: c.n };
  if (f.capped || f.looped || f.short) return { totaalMinimaal: c.n };
  return {};
}

/** Why the features may be only part of what the server has. */
function partialNotes(f: Fetched): string[] {
  const notes: string[] = [];
  if (f.capped) notes.push(CAPPED_NOTE);
  if (f.looped) notes.push(LOOPED_NOTE);
  if (f.short) notes.push(`de server gaf maar ${f.feats.length} ${f.matched === undefined ? "" : `van ${f.matched} `}features (eigen paginagrens): resultaten onvolledig`);
  return notes;
}

/** The property-level spec of a geo answer: order and paging only (filters come as `local`, select after). */
function propertySpec(s: Spec): Spec {
  return { filters: [], limit: s.limit, ...(s.offset ? { offset: s.offset } : {}), ...(s.order ? { order: s.order } : {}) };
}

/** GeoJSON features as they came, or with only the selected properties. */
function keptFeatures(rows: readonly Row[], byRow: ReadonlyMap<Row, Row>, select: readonly string[] | undefined): Row[] {
  const kept: Row[] = [];
  for (const row of rows) {
    const ft = byRow.get(row);
    if (!ft) continue;
    kept.push(select ? { ...ft, properties: project(row, select) } : ft);
  }
  return kept;
}

/**
 * Filter and order on the feature rows first, then project: a filter may use a column that `select` drops. The rows
 * are featureRow's (id + properties), as without geo, so a filter or order on `id` works the same either way.
 */
function geoFeatures(job: Job): { kept: Row[]; counted: Counted; fields: Fields; notes: string[] } {
  const { f, s, local } = job;
  const rows = f.feats.map(featureRow);
  const fields = fieldsOf(rows, job);
  const sink = createSink(propertySpec(s), local, fields.known);
  const byRow = new Map<Row, Row>();
  let stopped = false;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i] as Row;
    byRow.set(row, f.feats[i] as Row);
    if (sink.add(row)) {
      stopped = true;
      break;
    }
  }
  const res = sink.result();
  return { kept: keptFeatures(res.rijen, byRow, s.select), counted: { n: res.totaal, sawAll: f.complete && !stopped }, fields, notes: res.let ?? [] };
}

/** The total (none when a filter could not be judged) and the notes, those on unjudged filters first. */
function judged(job: Job, counted: Counted, fields: Fields, notes: readonly string[]): Pick<Result, "totaal" | "totaalMinimaal" | "let"> {
  const all = [...fields.unjudged, ...notes, ...fields.notes];
  return { ...(fields.unjudged.length ? {} : totals(job, counted)), ...notesOf(all) };
}

export function finish(f: Fetched, s: Spec, local: readonly Cond[]): Result {
  const job: Job = { f, s, local };
  // a server with its own lower page cap ends a scan "complete" while numberMatched says there is more
  const meer = !f.complete || (f.matched ?? 0) > f.feats.length;
  const tail = { laag: f.laag, ...(meer ? { meer } : {}) };
  const partial = partialNotes(f);
  if (s.geo && !groupBy(s) && !s.count) {
    const g = geoFeatures(job);
    return { request: f.request, ...tail, rijen: g.kept, ...judged(job, g.counted, g.fields, [...partial, ...g.notes]) };
  }
  const rows = f.feats.map(featureRow);
  const fields = fieldsOf(rows, job);
  const res = localQuery(rows, s, local, fields.known);
  const rijen = s.count && !groupBy(s) ? [] : res.rijen;
  return { request: f.request, ...tail, rijen, ...judged(job, { n: res.totaal, sawAll: f.complete }, fields, [...partial, ...(res.let ?? [])]) };
}
