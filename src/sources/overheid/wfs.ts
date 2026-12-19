/**
 * WFS 2.0 (PDOK, provinces, municipalities): FES 2.0 filters and counts (`resultType=hits`) server-side; group and
 * order client-side on at most 10 000 features. FES filter and bbox are mutually exclusive in WFS 2.0 KVP.
 */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { fromPure, inputError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import type { ToolFailure } from "../../core/tool.ts";
import { getFeatureParams, type FeatureCollection } from "../../lib/wfs.ts";
import { escapeXml } from "../../lib/xml.ts";
import { finish, MAX_SCAN } from "./features.ts";
import { cachedFor, DAY, getJson, getText } from "./http.ts";
import { needsScan, notesOf, type Cond, type Result, type Row, type Spec } from "./spec.ts";

const FEATURE_TYPE = /<(?:wfs:)?FeatureType\b[\s\S]*?<(?:wfs:)?Name>([^<]+)<\/(?:wfs:)?Name>/g;
const NUMBER_MATCHED = /numberMatched="(\d+)"/;
const TIMEOUT_MS = 60_000;
const PAGE = 1000;

const FES_TAG: Record<Exclude<Cond["op"], "~">, string> = {
  "=": "PropertyIsEqualTo",
  "!=": "PropertyIsNotEqualTo",
  ">": "PropertyIsGreaterThan",
  ">=": "PropertyIsGreaterThanOrEqualTo",
  "<": "PropertyIsLessThan",
  "<=": "PropertyIsLessThanOrEqualTo",
};

/** wildCard, singleChar and escapeChar of our PropertyIsLike: literal in a value only when escaped with `!`. */
const FES_LIKE_SPECIAL = /[*.!]/g;

/** FES BBOX on the default geometry; the EPSG:4326 URN puts latitude first. */
function fesBbox(b: readonly number[]): string {
  const [minLon, minLat, maxLon, maxLat] = b;
  return (
    '<fes:BBOX><gml:Envelope xmlns:gml="http://www.opengis.net/gml/3.2" srsName="urn:ogc:def:crs:EPSG::4326">' +
    `<gml:lowerCorner>${minLat} ${minLon}</gml:lowerCorner><gml:upperCorner>${maxLat} ${maxLon}</gml:upperCorner></gml:Envelope></fes:BBOX>`
  );
}

/**
 * FES 2.0 filter for the conditions, ANDed with a BBOX when given. A bbox always goes in FES: WFS 2.0 KVP takes a filter
 * or a bbox, not both, and a KVP bbox with the EPSG:4326 URN is read latitude first (PDOK matches nothing lon-first).
 */
export function fesFilter(cs: readonly Cond[], bbox?: readonly number[]): string | undefined {
  if (!cs.length && !bbox) return undefined;
  const parts = cs.map((c) => {
    const v = `<fes:ValueReference>${escapeXml(c.veld)}</fes:ValueReference>`;
    if (c.op === "~")
      return `<fes:PropertyIsLike wildCard="*" singleChar="." escapeChar="!" matchCase="false">${v}<fes:Literal>*${escapeXml(c.waarde.replace(FES_LIKE_SPECIAL, "!$&"))}*</fes:Literal></fes:PropertyIsLike>`;
    const tag = FES_TAG[c.op];
    return `<fes:${tag}>${v}<fes:Literal>${escapeXml(c.waarde)}</fes:Literal></fes:${tag}>`;
  });
  if (bbox) parts.push(fesBbox(bbox));
  const body = parts.length === 1 ? (parts[0] as string) : `<fes:And>${parts.join("")}</fes:And>`;
  return `<fes:Filter xmlns:fes="http://www.opengis.net/fes/2.0">${body}</fes:Filter>`;
}

/** FeatureType names from GetCapabilities (the capabilities document itself can be MBs: only names are cached). */
function typeNames(caps: string): string[] {
  const out: string[] = [];
  for (const m of caps.matchAll(FEATURE_TYPE)) out.push((m[1] as string).trim());
  return out;
}

const featureTypes = Effect.fn("overheid.featureTypes")(function* (base: string): Effect.fn.Return<string[], ToolFailure, Upstream | Cache> {
  const url = `${base}?service=WFS&version=2.0.0&request=GetCapabilities`;
  const types = yield* cachedFor("wfs-types", url, DAY, Effect.map(getText(url, { timeoutMs: TIMEOUT_MS }), typeNames));
  if (!types.length) return yield* inputError(`no FeatureTypes in ${url}`, "Is this a WFS endpoint? Check the dataset's resources with overheid_dataset.");
  return types;
});

const wfsType = Effect.fn("overheid.wfsType")(function* (base: string, laag?: string): Effect.fn.Return<string, ToolFailure, Upstream | Cache> {
  const types = yield* featureTypes(base);
  const want = laag?.toLowerCase();
  const t = want ? types.find((x) => x === laag || x.split(":").pop()?.toLowerCase() === want) : types.length === 1 ? types[0] : undefined;
  if (!t) return yield* inputError("choose a feature type with `layer`", `Feature types: ${types.slice(0, 100).join(", ")}${types.length > 100 ? ", …" : ""}`);
  return t;
});

/** One GetFeature target: endpoint, feature type and the parameters every request shares. */
interface WfsQuery {
  base: string;
  type: string;
  common: Record<string, string>;
  notes: string[];
}

/** What paging fetched. */
interface Paged {
  first: string;
  feats: Row[];
  matched: number | undefined;
  complete: boolean;
}

/** The FES filter carries the conditions and the bbox. */
function wfsQuery(base: string, type: string, s: Spec): WfsQuery {
  const filter = fesFilter(s.filters, s.bbox);
  const common = getFeatureParams(type);
  const notes: string[] = [];
  if (filter) common.filter = filter;
  return { base, type, common, notes };
}

function wfsCount(q: WfsQuery): Effect.Effect<Result, ToolFailure, Upstream> {
  const u = `${q.base}?${new URLSearchParams({ ...q.common, resultType: "hits" })}`;
  return Effect.map(getText(u, { timeoutMs: TIMEOUT_MS }), (t) => {
    const n = NUMBER_MATCHED.exec(t)?.[1];
    return { request: u, ...(n !== undefined ? { totaal: Number(n) } : {}), rijen: [], laag: q.type, ...notesOf(q.notes) };
  });
}

/** Properties a group scan reads: the group fields and the aggregated one. Undefined when every property is needed. */
function neededProperties(s: Spec): string | undefined {
  // geometry (geo, or a bbox filter) and plain rows need the full feature; a comma in a name can't be listed
  if (!s.group || s.geo || s.bbox) return undefined;
  const names = [...s.group, ...(s.agg?.veld ? [s.agg.veld] : [])];
  return names.some((n) => n.includes(",")) ? undefined : [...new Set(names)].join(",");
}

function pageUrl(q: WfsQuery, s: Spec, page: number, start: number): string {
  const props = neededProperties(s);
  return `${q.base}?${new URLSearchParams({
    ...q.common,
    outputFormat: "application/json",
    count: String(page),
    startIndex: String(start),
    ...(props ? { propertyName: props } : {}),
    ...(s.geo ? { srsName: "EPSG:4326" } : {}),
  })}`;
}

/** Pages fetched at once after the first. */
const PAGE_CONCURRENCY = 3;

type Page = FeatureCollection<Row>;

/** Feed one page into the state; true when it was short (the scan ends there). */
function take(st: Paged, j: Page, page: number): boolean {
  st.matched ??= j.numberMatched;
  const got = j.features ?? [];
  for (const f of got) st.feats.push(f);
  if (got.length >= page) return false;
  st.complete = true;
  return true;
}

/** numberMatched as a usable total (a server may omit it, or send -1 / a string for "unknown"). */
function total(j: Page): number | undefined {
  const n = j.numberMatched;
  return typeof n === "number" && Number.isInteger(n) && n >= 0 ? n : undefined;
}

/**
 * Up to `want` features; a scan pages from the start and applies offset locally, otherwise the server skips via
 * startIndex. The first page runs alone (it tells how many there are); with a known total the remaining pages, no
 * more than the matches fill and `want` allows, run PAGE_CONCURRENCY at a time and are read in order, so rows and
 * their order equal the sequential scan's. Without a total the pages stay sequential: a short page ends the scan.
 */
const fetchFeatures = Effect.fn("overheid.fetchFeatures")(function* (q: WfsQuery, s: Spec, scan: boolean, want: number): Effect.fn.Return<Paged, ToolFailure, Upstream> {
  const page = Math.min(PAGE, want);
  const from = scan ? 0 : (s.offset ?? 0);
  const st: Paged = { first: "", feats: [], matched: undefined, complete: false };
  const get = (start: number) => getJson<Page>(pageUrl(q, s, page, start), { timeoutMs: TIMEOUT_MS });
  st.first = pageUrl(q, s, page, from);
  const head = yield* get(from);
  if (take(st, head, page) || st.feats.length >= want) return st;
  const known = total(head);
  if (known === undefined) {
    for (let start = from + page; st.feats.length < want; start += page) if (take(st, yield* get(start), page)) break;
    return st;
  }
  const rest = Math.ceil((Math.min(want, known - from) - page) / page);
  const starts = Array.from({ length: Math.max(0, rest) }, (_, i) => from + page * (i + 1));
  const pages = yield* Effect.forEach(starts, get, { concurrency: PAGE_CONCURRENCY });
  for (const j of pages) if (take(st, j, page)) return st;
  // every match is in: the sequential scan would meet an empty or short page next
  st.complete = st.feats.length < want;
  return st;
});

export const wfs = Effect.fn("overheid.wfs")(function* (endpoint: string, s: Spec): Effect.fn.Return<Result, ToolFailure, Upstream | Cache> {
  const base = endpoint.split("?")[0] as string;
  const q = wfsQuery(base, yield* wfsType(base, s.laag), s);
  if (s.count && !s.group) return yield* wfsCount(q);
  const scan = needsScan(s, []);
  const want = scan ? MAX_SCAN : s.limit;
  const st = yield* fetchFeatures(q, s, scan, want);
  const local: Spec = scan ? s : { ...s, offset: 0 };
  const capped = scan && !st.complete && st.feats.length >= want;
  const r = yield* fromPure(() => finish({ request: st.first, feats: st.feats, laag: q.type, matched: st.matched, complete: st.complete, capped }, local, []));
  if (q.notes.length) r.let = [...(r.let ?? []), ...q.notes];
  return r;
});

export const wfsSchema = Effect.fn("overheid.wfsSchema")(function* (endpoint: string, laag?: string): Effect.fn.Return<Row, ToolFailure, Upstream | Cache> {
  const base = endpoint.split("?")[0] as string;
  const type = yield* wfsType(base, laag);
  const u = `${base}?${new URLSearchParams({ ...getFeatureParams(type), outputFormat: "application/json", count: "1" })}`;
  const j = yield* getJson<FeatureCollection<{ properties?: Row }>>(u, { timeoutMs: TIMEOUT_MS });
  const props = j.features?.[0]?.properties ?? {};
  return { featuretype: type, velden: Object.entries(props).map(([k, v]) => ({ veld: k, voorbeeld: v ?? null })) };
});
