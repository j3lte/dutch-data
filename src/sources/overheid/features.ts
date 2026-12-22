/**
 * Shared last step for GeoJSON feature sources (OGC API Features, WFS): client-side filter/group/order on the
 * fetched features, or GeoJSON features as-is when geometry was asked for.
 */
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

/** The row fields a query reads. A grouped order is left out: it names a group column or the aggregate, checked as such. */
function readFields(s: Spec, local: readonly Cond[]): string[] {
  const names = local.map((c) => c.veld);
  const by = groupBy(s);
  if (by) names.push(...by, ...(s.agg?.veld ? [s.agg.veld] : []));
  else if (!s.count) names.push(...(s.order ? [s.order.veld] : []), ...(s.select ?? []));
  return names;
}

/**
 * OGC API and WFS give no complete field list (queryables are only the filterable ones), so a field on none of the
 * features may be empty everywhere or misspelled: answered with a note, not refused. No features: nothing to judge by.
 */
function fieldsOf(rows: readonly Row[], { f, s, local }: Job): { known: Set<string>; notes: string[] } {
  const known = knownFields(rows, f.velden);
  const missing = rows.length ? [...new Set(readFields(s, local))].filter((n) => !known.has(n)) : [];
  if (!missing.length) return { known, notes: [] };
  const all = [...known];
  const list = `${all.slice(0, 30).join(", ")}${all.length > 30 ? ", …" : ""}`;
  const notes = missing.map((n) => `veld '${n}' staat op geen van de ${rows.length} doorzochte features (leeg of verkeerd gespeld?); velden: ${list}`);
  for (const n of missing) known.add(n);
  return { known, notes };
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
  if (!s.group && f.matched !== undefined) return { totaal: f.matched };
  if (!local.length && !s.group && !s.count && !aggregateOnly(s)) return {};
  if (c.sawAll) return { totaal: c.n };
  if (f.capped || f.looped) return { totaalMinimaal: c.n };
  return {};
}

/** Why the features may be only part of what the server has. */
function partialNotes(f: Fetched): { let?: string[] } {
  const notes: string[] = [];
  if (f.capped) notes.push(CAPPED_NOTE);
  if (f.looped) notes.push(LOOPED_NOTE);
  return notesOf(notes);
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
function geoFeatures(job: Job): { kept: Row[]; counted: Counted; notes: string[] } {
  const { f, s, local } = job;
  const rows = f.feats.map(featureRow);
  const { known, notes } = fieldsOf(rows, job);
  const sink = createSink(propertySpec(s), local, known);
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
  return { kept: keptFeatures(res.rijen, byRow, s.select), counted: { n: res.totaal, sawAll: f.complete && !stopped }, notes };
}

export function finish(f: Fetched, s: Spec, local: readonly Cond[]): Result {
  const job: Job = { f, s, local };
  // a server with its own lower page cap ends a scan "complete" while numberMatched says there is more
  const meer = !f.complete || (f.matched ?? 0) > f.feats.length;
  const tail = { laag: f.laag, ...(meer ? { meer } : {}), ...partialNotes(f) };
  if (s.geo && !groupBy(s) && !s.count) {
    const g = geoFeatures(job);
    return { request: f.request, ...totals(job, g.counted), rijen: g.kept, ...tail, ...notesOf([...(tail.let ?? []), ...g.notes]) };
  }
  const rows = f.feats.map(featureRow);
  const fields = fieldsOf(rows, job);
  const res = localQuery(rows, s, local, fields.known);
  const notes = [...(tail.let ?? []), ...(res.let ?? []), ...fields.notes];
  return { request: f.request, ...totals(job, { n: res.totaal, sawAll: f.complete }), rijen: s.count && !groupBy(s) ? [] : res.rijen, ...tail, ...notesOf(notes) };
}
