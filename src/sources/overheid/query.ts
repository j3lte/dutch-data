/**
 * overheid_query plumbing: resolve a dataset name / catalog URL / endpoint URL / RDW 4x4 id to an access type and
 * endpoint, then dispatch to the protocol client.
 */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { fromPure, inputError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import type { ToolFailure } from "../../core/tool.ts";
import { accessOf, classify, goneService, notCsv, wmsLinks, type CkanPackage, type CkanResource, type Toegang, type WfsNames, wfsNames } from "./access.ts";
import { arcgis, arcgisSchema } from "./arcgis.ts";
import { ckan } from "./catalog.ts";
import { alternative, indexFor, NO_INDEX, swapNote } from "./pdok-answer.ts";
import { pdokApis, type PdokIndex } from "./pdok-index.ts";
import { pdokByTitle, sameData } from "./pdok-match.ts";
import { csv, csvSchema } from "./csv.ts";
import { cachedDerived, canonical, DAY, HOUR } from "./http.ts";
import { ogc, ogcSchema } from "./ogc.ts";
import { socrata, socrataSchema } from "./socrata.ts";
import { GROUPS_CUT, notesOf, type Result, type Row, type Spec } from "./spec.ts";
import { RDW_TOOLS_BY_ID } from "../rdw/datasets.ts";
import { fmt } from "./text.ts";
import { wfs, wfsSchema } from "./wfs.ts";

/** Access types overheid_query speaks ("download" = CSV file). */
export const QUERYABLE = ["socrata", "arcgis", "ogc-api", "wfs", "download"] as const;
export const QUERY_TYPES = ["socrata", "arcgis", "ogc-api", "wfs", "csv", "download"] as const;
export type QueryType = (typeof QUERY_TYPES)[number];
/** Most rows one call can ask for (`limit`). */
export const MAX_LIMIT = 1_000;
/** The types whose `group` is computed here from the whole source, not by the server. */
const GROUPED_HERE = new Set(["download", "csv", "wfs", "ogc-api"]);
const QUERYABLE_SET = new Set<string>(QUERY_TYPES);

const RDW_ID = /^[a-z0-9]{4}-[a-z0-9]{4}$/;
const RDW_ID_ANY_CASE = /^[a-z0-9]{4}-[a-z0-9]{4}$/i;
const RDW_ENDPOINT = /^https?:\/\/opendata\.rdw\.nl\/(?:api\/(?:v3\/)?views|resource)\/([a-z0-9]{4}-[a-z0-9]{4})(?![a-z0-9-])/i;
const DATASET_URL = /^https?:\/\/data\.overheid\.nl\/(?:en\/)?(?:community\/)?dataset\//i;
const HTTP_URL = /^https?:\/\//i;
const ANY_SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const CSV_URL = /\.csv(\?|$)/i;
const PATH_TAIL = /[/?#].*$/;
const DIGITS = /^\d+$/;

export function isQueryable(type: string): boolean {
  return QUERYABLE_SET.has(type);
}

export interface Target {
  type: string;
  endpoint: string;
  dataset?: string;
  titel?: string;
  skill?: string;
  tabel?: string;
  /** "1=name (FORMAT)" per resource, for error hints. */
  resources?: string[];
  /** rdw_* tools that take precedence over a pinned RDW dataset, whether reached by 4x4 id, endpoint URL or catalog name */
  rdwTools?: string;
  /** A catalog dataset queried as WFS: the layers its record names. */
  wfs?: WfsNames;
  /** Notes for `let` from resolving the target. */
  notes?: string[];
  /** A catalog record with a WMS map layer that still exists: `point` reads it. */
  kaart?: boolean;
  /** Such a record whose download is no CSV file, so there are no rows (only without `resource` and `type`). */
  geenCsv?: boolean;
}

/** data.overheid.nl dataset URL or name → CKAN id. */
export function datasetId(arg: string): string {
  return arg.trim().replace(DATASET_URL, "").replace(PATH_TAIL, "");
}

/** Lower-case an RDW 4x4 id, or the scheme, host, path and id of an opendata.rdw.nl endpoint (the query string stays as typed). */
function normalizeRdw(a: string): string {
  if (RDW_ID_ANY_CASE.test(a)) return a.toLowerCase();
  const head = RDW_ENDPOINT.exec(a)?.[0];
  return head ? head.toLowerCase() + a.slice(head.length) : a;
}

/** An RDW 4x4 id or a direct http(s) endpoint (not a catalog page): no catalog call. Undefined for a dataset. */
function directTarget(a: string, type: string | undefined): Target | undefined {
  if (RDW_ID.test(a)) return { type: "socrata", endpoint: `https://opendata.rdw.nl/resource/${a}.json` };
  if (ANY_SCHEME.test(a) && !HTTP_URL.test(a))
    throw inputError(`only http(s) URLs can be queried, got '${a.slice(0, 40)}'`, "Pass a data.overheid.nl dataset name, a dataset URL or an http(s) endpoint.");
  if (!HTTP_URL.test(a) || DATASET_URL.test(a)) return undefined;
  const gone = goneService(a);
  if (gone) throw inputError(`this URL is on a service that no longer exists (${gone}): '${a.slice(0, 80)}'`, ELSEWHERE_HINT);
  return { type: type ?? (CSV_URL.test(a) ? "download" : classify({ name: "", res_url: [a], res_format: [] }).type), endpoint: a };
}

/** `directTarget` of a dataset argument as typed. */
export function directOf(arg: string): Target | undefined {
  return directTarget(normalizeRdw(arg.trim()), undefined);
}

/** The endpoint decides, so a 4x4 id, an endpoint URL and a catalog name that resolve to the same RDW set agree. */
function withRdwHint(t: Target): Target {
  const id = RDW_ENDPOINT.exec(t.endpoint)?.[1]?.toLowerCase();
  const tools = id === undefined ? undefined : RDW_TOOLS_BY_ID.get(id);
  return tools ? { ...t, rdwTools: tools } : t;
}

/** A resource by number (1-based) or by a word in its name. */
export function pickResource(rs: readonly CkanResource[], resource: string): CkanResource | undefined {
  const n = DIGITS.test(resource) ? Number(resource) : 0;
  if (n >= 1 && n <= rs.length) return rs[n - 1];
  const want = resource.toLowerCase();
  return rs.find((x) => x.name?.toLowerCase().includes(want));
}

/** "1=name (FORMAT)" per resource, for error hints. */
export function resourceList(rs: readonly CkanResource[]): string[] {
  return rs.slice(0, 30).map((r, i) => `${i + 1}=${r.name ?? "?"} (${fmt(r.format)})`);
}

/** The whole dataset, or only the one resource asked for (`list` names the resources in the error). */
export function scope(d: CkanPackage, rs: readonly CkanResource[], resource: string | undefined, list: readonly string[]): CkanPackage {
  if (!resource) return d;
  const r = pickResource(rs, resource);
  if (!r) throw inputError(`resource '${resource}' not found in ${d.name}`, `Resources: ${list.join(" · ")}`);
  return { ...d, identifier: undefined, resources: [r] } as CkanPackage;
}

export const ELSEWHERE_HINT = "Find a live source with overheid_route.";

/** The resources that still lead somewhere, by number, for the hint of a dead one. */
function liveResources(rs: readonly CkanResource[], list: readonly string[]): string[] {
  return list.filter((_, i) => !goneService(rs[i]?.url ?? ""));
}

/** The best other way on: the API with the record's exact title, else one that only resembles it, else a search. */
function deadHint(d: CkanPackage, index: PdokIndex): string {
  const same = sameData(d, pdokByTitle(index.apis));
  if (same) return `The national PDOK API with the same title: overheid_query {dataset: "${same.endpoint}", schema: true}`;
  const alt = alternative(d, index);
  return alt ? `Possibly related, by title (not checked to be the same data): overheid_query {dataset: "${alt.endpoint}", schema: true} ("${alt.titel}")` : ELSEWHERE_HINT;
}

/** The asked resource, or all the record links, is on a service that is gone. */
export const goneError = Effect.fn("overheid.goneError")(function* (d: CkanPackage, scoped: CkanPackage, list: readonly string[]): Effect.fn.Return<never, ToolFailure, Upstream | Cache> {
  const index = yield* pdokApis();
  const [one] = scoped === d ? [] : (scoped.resources ?? []);
  const others = one ? liveResources(d.resources ?? [], list) : [];
  const hints = [...(others.length ? [`Other resources (\`resource\`): ${others.join(" · ")}`] : []), deadHint(d, index)];
  const what = one
    ? `resource ${(d.resources ?? []).indexOf(one) + 1} of ${d.name} is on a service that no longer exists`
    : `the catalogue only links a service that no longer exists for ${d.name}`;
  return yield* inputError(what, hints.join(". "));
});

/** The record's access route. Only without `resource` and `type` may it become the PDOK API of the same title. */
export const accessFor = Effect.fn("overheid.accessFor")(function* (
  scoped: CkanPackage,
  swappable: boolean,
): Effect.fn.Return<{ t: Toegang; index: PdokIndex }, ToolFailure, Upstream | Cache> {
  if (!swappable) return { t: classify(scoped), index: NO_INDEX };
  const index = yield* indexFor(scoped);
  return { t: accessOf(scoped, pdokByTitle(index.apis)), index };
});

const datasetTarget = Effect.fn("overheid.datasetTarget")(function* (a: string, type: string | undefined, resource: string | undefined): Effect.fn.Return<Target, ToolFailure, Upstream | Cache> {
  const d = yield* ckan<CkanPackage>("package_show", { id: datasetId(a) }, DAY);
  const rs = Array.isArray(d.resources) ? d.resources : [];
  const list = resourceList(rs);
  const scoped = yield* fromPure(() => scope(d, rs, resource, list));
  const { t } = yield* accessFor(scoped, !type && !resource);
  if (t.type === "vervallen") return yield* goneError(d, scoped, list);
  const note = swapNote(scoped, t);
  const target = { ...targetOf(d, t, type, list), ...(note ? { notes: [note] } : {}), ...mapFlags(scoped, t, !type && !resource) };
  return target.type === "wfs" && t.type === "wfs" ? { ...target, wfs: wfsNames(scoped, target.endpoint) } : target;
});

/** Whether `point` can read this record, and whether that is all there is to read. */
function mapFlags(d: CkanPackage, t: Toegang, free: boolean): Pick<Target, "kaart" | "geenCsv"> {
  if (!wmsLinks(d).some((l) => !l.weg)) return {};
  return { kaart: true, ...(free && t.type === "download" && notCsv(d, t.endpoint ?? "") ? { geenCsv: true } : {}) };
}

function targetOf(d: CkanPackage, t: Toegang, type: string | undefined, list: string[]): Target {
  return {
    type: type ?? t.type,
    endpoint: t.endpoint ?? "",
    dataset: d.name,
    ...(d.title ? { titel: d.title } : {}),
    ...(t.skill ? { skill: t.skill } : {}),
    ...(t.tabel ? { tabel: t.tabel } : {}),
    resources: list,
  };
}

/** Dataset name/url, direct endpoint URL or RDW 4x4 id → { type, endpoint, dataset? }. */
export const resolveTarget = Effect.fn("overheid.resolveTarget")(function* (arg: string, type?: string, resource?: string): Effect.fn.Return<Target, ToolFailure, Upstream | Cache> {
  const a = normalizeRdw(arg.trim());
  const direct = yield* fromPure(() => directTarget(a, type));
  return withRdwHint(direct ?? (yield* datasetTarget(a, type, resource)));
});

type Query = Effect.Effect<Result, ToolFailure, Upstream | Cache>;
type SchemaQuery = Effect.Effect<Row, ToolFailure, Upstream | Cache>;

/** Row queries stay fresh 15 min, a count or group (a small aggregate of a slow-changing file) 60 min. */
const ROWS_TTL = 15 * 60;
const AGGREGATE_TTL = HOUR;
/** A stored result may stand in for a failing upstream for this long after it went stale (staleUntil counts from the fetch). */
const STALE_GRACE = HOUR;

/**
 * The shaped result of one query, cached under (type, endpoint, full spec): only the reduced result is stored, never
 * the downloaded file or the scanned pages. The endpoint is part of the key and is only fetched public-only, so a hit
 * is for a URL that passed that check. A failed query stores nothing.
 */
export function query(type: string, endpoint: string, s: Spec): Query {
  if (s.group && GROUPED_HERE.has(type)) return groupedPage(type, endpoint, s);
  return cachedQuery(type, endpoint, s);
}

function cachedQuery(type: string, endpoint: string, s: Spec): Query {
  const ttl = s.count || s.group || s.agg ? AGGREGATE_TTL : ROWS_TTL;
  return cachedDerived(`query-${type}`, canonical([endpoint, s]), ttl, runQuery(type, endpoint, s), ttl + STALE_GRACE);
}

/**
 * A group of these types reads the whole source and is cut at the end, so `limit` and `offset` would only repeat that
 * read: cache the largest page and cut here. A page past it is queried as asked.
 */
function groupedPage(type: string, endpoint: string, s: Spec): Query {
  const from = s.offset ?? 0;
  const to = from + s.limit;
  if (to > MAX_LIMIT) return cachedQuery(type, endpoint, s);
  const { offset: _, ...rest } = s;
  return Effect.map(cachedQuery(type, endpoint, { ...rest, limit: MAX_LIMIT }), (r) => {
    // the cached page is cut at MAX_LIMIT: this one may be cut earlier
    const notes = r.rijen.length > to && !r.let?.includes(GROUPS_CUT) ? [...(r.let ?? []), GROUPS_CUT] : (r.let ?? []);
    return { ...r, rijen: r.rijen.slice(from, to), ...notesOf(notes) };
  });
}

/** The query itself, uncached (for a caller that keeps only its own reduction of the answer). */
export function runQuery(type: string, endpoint: string, s: Spec): Query {
  switch (type) {
    case "socrata":
      return socrata(endpoint, s);
    case "arcgis":
      return arcgis(endpoint, s);
    case "ogc-api":
      return ogc(endpoint, s);
    case "wfs":
      return wfs(endpoint, s);
    case "download":
    case "csv":
      return csv(endpoint, s);
  }
  return Effect.fail(inputError(`type '${type}' cannot be queried`, `Queryable types: ${QUERYABLE.join(", ")}.`));
}

export function schema(type: string, endpoint: string, laag?: string): SchemaQuery {
  switch (type) {
    case "socrata":
      return socrataSchema(endpoint);
    case "arcgis":
      return arcgisSchema(endpoint, laag);
    case "ogc-api":
      return ogcSchema(endpoint, laag);
    case "wfs":
      return wfsSchema(endpoint, laag);
    case "download":
    case "csv":
      return csvSchema(endpoint);
  }
  return Effect.fail(inputError(`no schema for type '${type}'`, `Queryable types: ${QUERYABLE.join(", ")}.`));
}
