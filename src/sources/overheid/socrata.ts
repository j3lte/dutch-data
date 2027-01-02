/**
 * Socrata SODA (RDW Open Data): filtering, counting, grouping and ordering all run server-side in one SoQL call.
 * Socrata returns every value as a string and omits null fields; aggregate columns are turned into numbers here,
 * rows are made uniform by the caller.
 */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { fromPure, inputError, UpstreamError } from "../../core/errors.ts";
import { countIn } from "../../core/http/count.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import type { ToolFailure } from "../../core/tool.ts";
import { likeEscape, sqlString } from "../../lib/sql.ts";
import { cachedFor, DAY, getJson, SOURCE } from "./http.ts";
import { aggName, aggregateOnly, isNum, notesOf, type Agg, type Cond, type Result, type Row, type Spec } from "./spec.ts";

const SOCRATA = /^https?:\/\/([^/]+)\/(?:resource|api\/(?:v3\/)?views)\/([a-z0-9]{4}-[a-z0-9]{4})/i;
/** URLs built on this host by this module are trusted (fixed public host, our own path and query). */
const RDW_HOST = "opendata.rdw.nl";
/** `~` (contains) scans every row: RDW kentekens (~17 M rows) take 13–40 s. */
export const SOCRATA_TIMEOUT_MS = 90_000;

export function socrataParts(endpoint: string): { domain: string; id: string } {
  const m = SOCRATA.exec(endpoint);
  if (!m) throw inputError(`not a Socrata endpoint: ${endpoint}`, "Expected https://<host>/resource/<4x4-id>.json or an RDW 4x4 id such as m9d7-ebf2.");
  return { domain: (m[1] as string).toLowerCase(), id: (m[2] as string).toLowerCase() };
}

function cond(c: Cond): string {
  // Socrata casts quoted literals for number columns. SoQL has no ESCAPE clause, but runs on PostgreSQL, whose LIKE
  // escapes with a backslash by default (verified live on RDW: '%\_%' matches only values with an underscore).
  if (c.op === "~") return `upper(${c.veld}) like upper(${sqlString(`%${likeEscape(c.waarde)}%`)})`;
  return `${c.veld} ${c.op} ${sqlString(c.waarde)}`;
}

/** $select, $group, $order, $limit, $offset of an answer with rows (groups, or the plain rows). */
function setRowParams(p: URLSearchParams, s: Spec, name: string, aggExpr: string): void {
  if (s.group) {
    p.set("$select", [...s.group, `${aggExpr} as ${name}`].join(","));
    p.set("$group", s.group.join(","));
    p.set("$order", `${s.order?.veld ?? name} ${!s.order || s.order.desc ? "DESC" : "ASC"}`);
  } else {
    if (s.select?.length) p.set("$select", s.select.join(","));
    if (s.order) p.set("$order", `${s.order.veld} ${s.order.desc ? "DESC" : "ASC"}`);
  }
  p.set("$limit", String(s.limit));
  if (s.offset) p.set("$offset", String(s.offset));
}

/** SoQL URL in a fixed parameter order: $select, $group, $order, $limit, $offset, $where. */
export function socrataUrl(endpoint: string, s: Spec): string {
  const { domain, id } = socrataParts(endpoint);
  const wheres = s.filters.map(cond);
  if (s.where) wheres.push(s.where);
  const agg: Agg = s.agg ?? { fn: "count" };
  const name = aggName(agg);
  const aggExpr = agg.fn === "count" ? "count(*)" : `${agg.fn}(${agg.veld})`;
  const p = new URLSearchParams();
  if (aggregateOnly(s)) p.set("$select", `${aggExpr} as ${name}${s.count ? ",count(*) as aantal" : ""}`);
  else if (s.count && !s.group) p.set("$select", `${aggExpr} as ${name}`);
  else setRowParams(p, s, name, aggExpr);
  if (wheres.length) p.set("$where", wheres.map((w) => `(${w})`).join(" AND "));
  return `https://${domain}/resource/${id}.json?${p}`;
}

function trusted(url: string): boolean {
  return new URL(url).hostname === RDW_HOST;
}

/** `count(*)` of the one row that holds it: a count of nothing is "0". */
function countOf(url: string, rows: readonly Row[]): Effect.Effect<number, UpstreamError> {
  return countIn(Number(rows[0]?.aantal ?? Number.NaN), url, SOURCE);
}

/** An aggregate without group: its one row. A sum over nothing comes back without the column. */
function aggregateResult(url: string, rows: readonly Row[], s: Spec, name: string): Effect.Effect<Result, UpstreamError> {
  const rijen = [{ [name]: rows[0]?.[name] ?? null }];
  return s.count ? Effect.map(countOf(url, rows), (totaal) => ({ request: url, totaal, rijen })) : Effect.succeed({ request: url, rijen });
}

/** Rows with aggregate columns as numbers; a count without group is one number. */
function socrataResult(url: string, rows: Row[], s: Spec): Effect.Effect<Result, UpstreamError> {
  const name = aggName(s.agg ?? { fn: "count" });
  // only aggregate columns become numbers (text columns like "208" stay text)
  for (const r of rows) {
    const v = r[name];
    if (v !== undefined && isNum(String(v))) r[name] = Number(v);
  }
  if (aggregateOnly(s)) return aggregateResult(url, rows, s, name);
  if (s.count && !s.group) return Effect.map(countOf(url, rows), (totaal) => ({ request: url, totaal, rijen: [] }));
  // Socrata cuts the groups itself: a full page is all we can tell
  const full = Boolean(s.group) && rows.length >= s.limit;
  return Effect.succeed({ request: url, rijen: rows, ...notesOf(full ? ["limit bereikt: mogelijk meer groepen (offset)"] : []) });
}

export const socrata = Effect.fn("overheid.socrata")(function* (endpoint: string, s: Spec): Effect.fn.Return<Result, ToolFailure, Upstream> {
  const url = yield* fromPure(() => socrataUrl(endpoint, s));
  const rows = yield* getJson<unknown>(url, { trusted: trusted(url), timeoutMs: SOCRATA_TIMEOUT_MS, retries: 1 });
  if (!Array.isArray(rows))
    return yield* new UpstreamError({ source: SOURCE, status: 200, message: "Socrata answered with something other than a row list", url, reason: "refused" });
  return yield* socrataResult(url, rows as Row[], s);
});

interface SocrataView {
  name?: string;
  rowsUpdatedAt?: number;
  columns?: { fieldName?: string; dataTypeName?: string; name?: string }[];
}

export const socrataSchema = Effect.fn("overheid.socrataSchema")(function* (endpoint: string): Effect.fn.Return<Row, ToolFailure, Upstream | Cache> {
  const { domain, id } = yield* fromPure(() => socrataParts(endpoint));
  const url = `https://${domain}/api/views/${id}.json`;
  // the view document carries column stats (~100s of KB for RDW): cache only what the schema shows
  const v = yield* cachedFor(
    "socrata-view",
    url,
    DAY,
    Effect.map(getJson<SocrataView>(url, { trusted: trusted(url) }), (j) => ({
      name: j.name ?? null,
      rowsUpdatedAt: j.rowsUpdatedAt ?? null,
      columns: (j.columns ?? []).map((c) => ({ veld: c.fieldName ?? "", type: c.dataTypeName ?? null, titel: c.name ?? null })),
    })),
  );
  return {
    naam: v.name,
    rijenBijgewerkt: v.rowsUpdatedAt ? new Date(v.rowsUpdatedAt * 1000).toISOString().slice(0, 10) : null,
    velden: v.columns,
  };
});
