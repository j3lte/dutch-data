/**
 * Socrata SODA (RDW Open Data): filtering, counting, grouping and ordering all run server-side in one SoQL call.
 * Socrata returns every value as a string and omits null fields; aggregate columns are turned into numbers here,
 * rows are made uniform by the caller.
 */
import { ToolInputError, UpstreamError } from "../../errors.ts";
import { cachedFor, DAY, getJson, SOURCE } from "./http.ts";
import { aggName, isNum, likeEscape, sqlLit, type Agg, type Cond, type Result, type Row, type Spec } from "./spec.ts";

const SOCRATA = /^https?:\/\/([^/]+)\/(?:resource|api\/(?:v3\/)?views)\/([a-z0-9]{4}-[a-z0-9]{4})/;
/** URLs built on this host by this module are trusted (fixed public host, our own path and query). */
const RDW_HOST = "opendata.rdw.nl";
/** `~` (contains) scans every row: RDW kentekens (~17 M rows) take 13–40 s. */
const TIMEOUT_MS = 90_000;

export function socrataParts(endpoint: string): { domain: string; id: string } {
  const m = SOCRATA.exec(endpoint);
  if (!m) throw new ToolInputError(`not a Socrata endpoint: ${endpoint}`, "Expected https://<host>/resource/<4x4-id>.json or an RDW 4x4 id such as m9d7-ebf2.");
  return { domain: (m[1] as string).toLowerCase(), id: m[2] as string };
}

function cond(c: Cond): string {
  // Socrata casts quoted literals for number columns. SoQL has no ESCAPE clause, but runs on PostgreSQL, whose LIKE
  // escapes with a backslash by default (verified live on RDW: '%\_%' matches only values with an underscore).
  if (c.op === "~") return `upper(${c.veld}) like upper(${sqlLit(`%${likeEscape(c.waarde)}%`)})`;
  return `${c.veld} ${c.op} ${sqlLit(c.waarde)}`;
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
  if (s.count && !s.group) {
    p.set("$select", `${aggExpr} as ${name}`);
  } else {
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
  if (wheres.length) p.set("$where", wheres.map((w) => `(${w})`).join(" AND "));
  return `https://${domain}/resource/${id}.json?${p}`;
}

function trusted(url: string): boolean {
  return new URL(url).hostname === RDW_HOST;
}

export async function socrata(endpoint: string, s: Spec): Promise<Result> {
  const url = socrataUrl(endpoint, s);
  const rows = await getJson<unknown>(url, { trusted: trusted(url), timeoutMs: TIMEOUT_MS, retries: 1 });
  if (!Array.isArray(rows)) throw new UpstreamError(SOURCE, 200, "Socrata answered with something other than a row list", url);
  const name = aggName(s.agg ?? { fn: "count" });
  // only aggregate columns become numbers (text columns like "208" stay text)
  for (const r of rows as Row[]) {
    const v = r[name];
    if (v !== undefined && isNum(String(v))) r[name] = Number(v);
  }
  if (s.count && !s.group) {
    const first = rows[0] as Row | undefined;
    const v = first ? Object.values(first)[0] : 0;
    return { request: url, totaal: Number(v ?? 0), rijen: [] };
  }
  return { request: url, rijen: rows as Row[] };
}

interface SocrataView {
  name?: string;
  rowsUpdatedAt?: number;
  columns?: { fieldName?: string; dataTypeName?: string; name?: string }[];
}

export async function socrataSchema(endpoint: string): Promise<Row> {
  const { domain, id } = socrataParts(endpoint);
  const url = `https://${domain}/api/views/${id}.json`;
  // the view document carries column stats (~100s of KB for RDW): cache only what the schema shows
  const v = await cachedFor("socrata-view", url, DAY, async () => {
    const j = await getJson<SocrataView>(url, { trusted: trusted(url) });
    return {
      name: j.name ?? null,
      rowsUpdatedAt: j.rowsUpdatedAt ?? null,
      columns: (j.columns ?? []).map((c) => ({ veld: c.fieldName ?? "", type: c.dataTypeName ?? null, titel: c.name ?? null })),
    };
  });
  return {
    naam: v.name,
    rijenBijgewerkt: v.rowsUpdatedAt ? new Date(v.rowsUpdatedAt * 1000).toISOString().slice(0, 10) : null,
    velden: v.columns,
  };
}
