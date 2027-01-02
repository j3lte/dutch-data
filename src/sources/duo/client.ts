/**
 * DUO's open data portal, onderwijsdata.duo.nl: CKAN with the datastore (keyless, CC BY; probed 2026-12-22).
 *
 * `package_search` lists all datasets (under 100) with their resources. Resource ids can change when DUO republishes,
 * so a table is found by dataset name and resource name. `datastore_search` takes `filters` (JSON, a list is OR),
 * `q`, `fields`, `sort`, `limit`, `offset`; an unknown value gives total 0 (no error), an unknown column is a 409 and
 * an unknown resource a 404. `datastore_search_sql` is blocked, so sums are made here. `distinct=true` returns only
 * part of the values: never use it.
 */
import { Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { inputError, type SourceUnavailable, ToolInputError, UpstreamError } from "../../core/errors.ts";
import { holding, lacking } from "../../core/http/count.ts";
import { requestParsed } from "../../core/http/request-parsed.ts";
import type { RequestSpec, Upstream } from "../../core/http/upstream.ts";
import { cacheKey } from "../../lib/cache-key.ts";
import { closest, fold } from "../../lib/closest.ts";

export const SOURCE = "duo";
export const ORIGIN = "https://onderwijsdata.duo.nl";
export const API = `${ORIGIN}/api/3/action`;
export const THROTTLE = { key: SOURCE, perSecond: 4 } as const;
export const TTL_DAY = 86_400;
/** Whole tables are read at once (the largest used one has about 55 000 rows); more than this is never summed. */
export const ALL_ROWS = 100_000;

export type DuoError = UpstreamError | SourceUnavailable | ToolInputError;
export type DuoServices = Upstream | Cache;
export type Row = Record<string, unknown>;

export interface Resource {
  id: string;
  name: string;
  datastore: boolean;
  modified: string | null;
}

export interface Dataset {
  name: string;
  title: string;
  resources: Resource[];
}

export interface Records {
  total: number;
  fields: string[];
  records: Row[];
}

export interface Query {
  filters?: Record<string, readonly string[]>;
  q?: string;
  fields?: readonly string[];
  sort?: string;
  limit: number;
  offset?: number;
}

interface RawPackages {
  result?: { results?: { name: string; title: string; resources: { id: string; name: string; datastore_active?: boolean; last_modified?: string | null }[] }[] };
}

type RawPackage = NonNullable<NonNullable<RawPackages["result"]>["results"]>[number];

interface RawRecords {
  result?: { total?: number; fields?: { id: string }[]; records?: Row[] };
}

function spec(url: string): RequestSpec {
  return { source: SOURCE, url, throttle: THROTTLE, allowStatus: [404, 409], timeoutMs: 30_000 };
}

function shapePackages(results: readonly RawPackage[]): Dataset[] {
  return results.map((d) => ({
    name: d.name,
    title: d.title,
    resources: d.resources.map((r) => ({ id: r.id, name: r.name, datastore: r.datastore_active === true, modified: r.last_modified?.slice(0, 10) ?? null })),
  }));
}

export const datasets = Effect.fn("duo.datasets")(function* (): Effect.fn.Return<Dataset[], DuoError, DuoServices> {
  const cache = yield* Cache;
  const address = `${API}/package_search?rows=200`;
  const fetch = requestParsed<RawPackages>(spec(address)).pipe(
    Effect.flatMap((raw) => holding(raw.result, { rows: "results" }, address, SOURCE)),
    Effect.map((r) => shapePackages(r.results)),
  );
  return yield* cache.cached({ source: SOURCE, key: "datasets", ttlSeconds: TTL_DAY }, fetch);
});

export function changed(what: string): UpstreamError {
  return new UpstreamError({ source: SOURCE, status: 200, reason: "refused", message: `DUO changed its data: ${what}` });
}

/** The datastore id of the resource `resource` of dataset `dataset`. */
export const tableId = Effect.fn("duo.tableId")(function* (dataset: string, resource: string): Effect.fn.Return<string, DuoError, DuoServices> {
  const all = yield* datasets();
  const set = all.find((d) => d.name === dataset);
  const wanted = fold(resource);
  const found = set?.resources.find((r) => r.datastore && fold(r.name) === wanted);
  return found ? found.id : yield* Effect.fail(changed(`no table "${resource}" in dataset ${dataset}; duo_query lists what there is`));
});

/** A 409 names the bad parameter; a type error echoes the SQL statement, which is never passed on. */
function refusal(status: number, body: string): ToolInputError | UpstreamError | undefined {
  if (status === 404) return changed("the table is gone (404); try again tomorrow or use duo_query to list datasets");
  if (status !== 409) return undefined;
  const bad = /invalid value \\?"([^"\\]{1,80})/.exec(body)?.[1];
  const why = body ? "a value does not fit its column type" : "no reason given";
  return inputError(bad ? `DUO refused "${bad}": unknown column` : `DUO refused the query: ${why}`, "duo_query with schema=true lists the columns and a sample row");
}

function url(id: string, q: Query): string {
  const p = new URLSearchParams({ resource_id: id, limit: String(q.limit) });
  if (q.filters && Object.keys(q.filters).length > 0) p.set("filters", JSON.stringify(q.filters));
  if (q.q) {
    p.set("q", q.q);
    if (q.q.includes("*")) p.set("plain", "false");
  }
  if (q.fields) p.set("fields", q.fields.join(","));
  if (q.sort) p.set("sort", q.sort);
  if (q.offset) p.set("offset", String(q.offset));
  return `${API}/datastore_search?${p.toString()}`;
}

function rowsRoute(address: string) {
  return { source: SOURCE, key: cacheKey("rows", address), ttlSeconds: TTL_DAY };
}

/** One page of a table: an unknown value gives `total` 0, no records and still the fields. */
const fetchRecords = Effect.fn("duo.fetchRecords")(function* (address: string): Effect.fn.Return<Records, DuoError, Upstream> {
  const raw = yield* requestParsed<RawRecords>(spec(address), refusal);
  const { total, records, fields } = yield* holding(raw.result, { rows: "records", count: "total" }, address, SOURCE);
  if (!fields) return yield* lacking("no fields", address, SOURCE);
  return { total, fields: fields.map((f) => f.id).filter((f) => f !== "_id"), records };
});

export const search = Effect.fn("duo.search")(function* (id: string, q: Query): Effect.fn.Return<Records, DuoError, DuoServices> {
  const cache = yield* Cache;
  const address = url(id, q);
  return yield* cache.cached(rowsRoute(address), fetchRecords(address));
});

/** Every matching row of a named table: what gets summed must be complete. */
export const allRows = Effect.fn("duo.allRows")(function* (
  dataset: string,
  resource: string,
  q: Omit<Query, "limit" | "offset"> = {},
): Effect.fn.Return<Row[], DuoError, DuoServices> {
  const r = yield* search(yield* tableId(dataset, resource), { ...q, limit: ALL_ROWS });
  return r.total > r.records.length ? yield* Effect.fail(changed(`"${resource}" has ${r.total} rows, more than can be read at once`)) : r.records;
});

/** The rows `allRows` would give, only when the cache already holds them fresh. */
export const peekRows = Effect.fn("duo.peekRows")(function* (dataset: string, resource: string, q: Omit<Query, "limit" | "offset"> = {}): Effect.fn.Return<Row[] | undefined, DuoError, DuoServices> {
  const cache = yield* Cache;
  const address = url(yield* tableId(dataset, resource), { ...q, limit: ALL_ROWS });
  const hit = yield* cache.peek<Records>(rowsRoute(address));
  return hit && hit.total <= hit.records.length ? hit.records : undefined;
});

/** Unknown input: an error that names the nearest known values. */
export function unknown(what: string, input: string, known: readonly string[], hint?: string): ToolInputError {
  const near = closest(input, known, { max: 5 });
  return inputError(`unknown ${what} "${input}"`, near.length > 0 ? `did you mean: ${near.join("; ")}?` : (hint ?? `known: ${known.slice(0, 30).join("; ")}`));
}

export function text(v: unknown): string {
  return typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "";
}
