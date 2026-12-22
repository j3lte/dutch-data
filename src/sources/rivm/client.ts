/**
 * RIVM's StatLine tables on dataderden.cbs.nl (OData v3, catalog RIVM). Metadata is cached 7 days, data 1 day.
 *
 * Quirks, all answering HTTP 200 with wrong or no rows, so requests stay inside what is safe:
 * - `$orderby` on a measure and `$filter` on a measure or text column are silently ignored: filter on dimensions
 *   only and rank locally.
 * - `eq` on a dimension matches the key with its padding ("NL01  "): without it the answer is empty. Use the keys
 *   exactly as the code list gives them (`padKey` for region codes).
 */
import { Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { inputError, type SourceUnavailable, type ToolInputError, type UpstreamError } from "../../core/errors.ts";
import { getJson, type ODataSpec } from "../../core/http/odata.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { lit, or, qs, type ODataPage, type RawRow } from "../../lib/odata.ts";
import { isRowCap } from "../../lib/odata-cap.ts";

export const SOURCE = "rivm";
export const BASE = "https://dataderden.cbs.nl/ODataApi/OData";
export const CATALOG = "https://dataderden.cbs.nl/ODataCatalog/Tables";
export const META_TTL_S = 7 * 86_400;
export const DATA_TTL_S = 86_400;

export type RivmError = UpstreamError | SourceUnavailable | ToolInputError;
export type RivmServices = Upstream | Cache;
export type RivmFn<A> = Effect.fn.Return<A, RivmError, RivmServices>;

const UNKNOWN_COLUMN = /Could not find a property/;

/** A 500 that is the caller's query, not an outage: no retry, and the model is told what to change. */
function refuse(body: string, message: string): ToolInputError | undefined {
  if (isRowCap(body)) return inputError("the query asks for more than 10 000 rows", "Narrow it: fewer areas, one period, or wijken/buurten within one gemeente.");
  if (UNKNOWN_COLUMN.test(body)) return inputError(message, "The table may have changed; see cbs_table_info for its columns.");
  return undefined;
}

const SPEC: ODataSpec<ToolInputError> = { source: SOURCE, timeoutMs: 60_000, retries: 1, refuse };

/** The rows of one URL, cached under it. */
const cachedRows = Effect.fn("rivm.cachedRows")(function* (url: string, ttlSeconds: number): RivmFn<RawRow[]> {
  const cache = yield* Cache;
  const fetch = Effect.map(getJson<ODataPage<RawRow>, ToolInputError>(url, SPEC), (p) => p.value);
  return yield* cache.cached({ source: SOURCE, key: url, ttlSeconds }, fetch);
});

export interface Query {
  filter?: string | undefined;
  select?: readonly string[] | undefined;
}

function url(path: string, q: Query): string {
  return `${path}${qs({ $format: "json", $filter: q.filter, $select: q.select?.join(",") })}`;
}

/** Rows of a table's TypedDataSet (the figures). */
export function dataRows(table: string, filter: string, select: readonly string[]): Effect.Effect<RawRow[], RivmError, RivmServices> {
  return cachedRows(url(`${BASE}/${table}/TypedDataSet`, { filter, select }), DATA_TTL_S);
}

export interface Code {
  /** As upstream stores it, padding included: what a `eq` filter has to say. */
  key: string;
  title: string;
}

/** A dimension's codes (all of them, or those `filter` keeps). */
export function codes(table: string, dim: string, filter?: string): Effect.Effect<Code[], RivmError, RivmServices> {
  return Effect.map(cachedRows(url(`${BASE}/${table}/${dim}`, { filter, select: ["Key", "Title"] }), META_TTL_S), (rows) =>
    rows.map((r) => ({ key: String(r.Key), title: String(r.Title).trim() })),
  );
}

export interface Column {
  key: string;
  title: string;
  /** Empty unless asked for: the descriptions of the health table alone are 50 kB. */
  description: string;
  unit: string;
}

/** A table's figure columns. Found by title: the number suffix of a key changes per edition. */
export function columns(table: string, also: readonly ("Description" | "Unit")[] = []): Effect.Effect<Column[], RivmError, RivmServices> {
  // Unit sits on Topic only: selecting it is a 500, so asking for it takes every field
  const select = also.includes("Unit") ? undefined : ["Key", "Title", "Type", ...also];
  return Effect.map(cachedRows(url(`${BASE}/${table}/DataProperties`, { select }), META_TTL_S), (rows) => {
    const out: Column[] = [];
    for (const r of rows)
      if (r.Type === "Topic") out.push({ key: String(r.Key), title: String(r.Title).trim(), description: String(r.Description ?? ""), unit: String(r.Unit ?? "") });
    return out;
  });
}

/** The column titled `title`; a missing one means a new edition renamed it. */
export function columnByTitle(all: readonly Column[], title: string): Column | ToolInputError {
  return all.find((c) => c.title === title) ?? inputError(`the table has no column "${title}"`, "A new edition may have renamed it; see cbs_table_info.");
}

export const needColumn = Effect.fn("rivm.needColumn")(function* (all: readonly Column[], title: string): Effect.fn.Return<string, ToolInputError> {
  const hit = columnByTitle(all, title);
  return "key" in hit ? hit.key : yield* hit;
});

const INDELING = /indeling\s+van\s+(\d{4})/;

/** The year of the gemeente borders a table follows, for the tables whose title does not say: from its description. */
export function indelingOf(table: string): Effect.Effect<string | undefined, RivmError, RivmServices> {
  return Effect.map(cachedRows(url(`${BASE}/${table}/TableInfos`, { select: ["ShortDescription"] }), META_TTL_S), (rows) => INDELING.exec(String(rows[0]?.ShortDescription ?? ""))?.[1]);
}

/** The catalog of RIVM tables. */
export function catalogRows(): Effect.Effect<RawRow[], RivmError, RivmServices> {
  return cachedRows(url(CATALOG, { filter: "Catalog eq 'RIVM'", select: ["Identifier", "Title", "Modified"] }), META_TTL_S);
}

/** A trimmed text value. */
export function text(v: RawRow[string]): string {
  return String(v ?? "").trim();
}

/** A figure; null stays null (not published, never 0). */
export function num(v: RawRow[string]): number | null {
  return typeof v === "number" ? v : null;
}

/** `dim eq 'a' or dim eq 'b'`, with the keys as given (padded). */
export function anyKey(dim: string, keys: readonly string[]): string {
  return or(keys.map((k) => `${dim} eq ${lit(k)}`));
}
