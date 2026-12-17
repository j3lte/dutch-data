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

export function fesFilter(cs: readonly Cond[]): string | undefined {
  if (!cs.length) return undefined;
  const parts = cs.map((c) => {
    const v = `<fes:ValueReference>${escapeXml(c.veld)}</fes:ValueReference>`;
    if (c.op === "~")
      return `<fes:PropertyIsLike wildCard="*" singleChar="." escapeChar="!" matchCase="false">${v}<fes:Literal>*${escapeXml(c.waarde.replace(FES_LIKE_SPECIAL, "!$&"))}*</fes:Literal></fes:PropertyIsLike>`;
    const tag = FES_TAG[c.op];
    return `<fes:${tag}>${v}<fes:Literal>${escapeXml(c.waarde)}</fes:Literal></fes:${tag}>`;
  });
  const body = parts.length === 1 ? (parts[0] as string) : `<fes:And>${parts.join("")}</fes:And>`;
  return `<fes:Filter xmlns:fes="http://www.opengis.net/fes/2.0">${body}</fes:Filter>`;
}

/** FeatureType names from GetCapabilities (the capabilities document itself can be MBs: only names are cached). */
function typeNames(caps: string): string[] {
  const out: string[] = [];
  for (const m of caps.matchAll(FEATURE_TYPE)) out.push((m[1] as string).trim());
  return out;
}

function featureTypes(base: string): Effect.Effect<string[], ToolFailure, Upstream | Cache> {
  return Effect.gen(function* () {
    const url = `${base}?service=WFS&version=2.0.0&request=GetCapabilities`;
    const types = yield* cachedFor("wfs-types", url, DAY, Effect.map(getText(url, { timeoutMs: TIMEOUT_MS }), typeNames));
    if (!types.length) return yield* inputError(`no FeatureTypes in ${url}`, "Is this a WFS endpoint? Check the dataset's resources with overheid_dataset.");
    return types;
  });
}

function wfsType(base: string, laag?: string): Effect.Effect<string, ToolFailure, Upstream | Cache> {
  return Effect.gen(function* () {
    const types = yield* featureTypes(base);
    const want = laag?.toLowerCase();
    const t = want ? types.find((x) => x === laag || x.split(":").pop()?.toLowerCase() === want) : types.length === 1 ? types[0] : undefined;
    if (!t) return yield* inputError("choose a feature type with `layer`", `Feature types: ${types.slice(0, 100).join(", ")}${types.length > 100 ? ", …" : ""}`);
    return t;
  });
}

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

/** FES filter, else bbox: WFS 2.0 KVP takes only one of them (a dropped bbox gets a note). */
function wfsQuery(base: string, type: string, s: Spec): WfsQuery {
  const filter = fesFilter(s.filters);
  const common = getFeatureParams(type);
  const notes: string[] = [];
  if (filter) {
    common.filter = filter;
    if (s.bbox) notes.push("bbox genegeerd: WFS 2.0 combineert geen filter met bbox");
  } else if (s.bbox) common.bbox = `${s.bbox.join(",")},urn:ogc:def:crs:EPSG::4326`;
  return { base, type, common, notes };
}

function wfsCount(q: WfsQuery): Effect.Effect<Result, ToolFailure, Upstream> {
  const u = `${q.base}?${new URLSearchParams({ ...q.common, resultType: "hits" })}`;
  return Effect.map(getText(u, { timeoutMs: TIMEOUT_MS }), (t) => {
    const n = NUMBER_MATCHED.exec(t)?.[1];
    return { request: u, ...(n !== undefined ? { totaal: Number(n) } : {}), rijen: [], laag: q.type, ...notesOf(q.notes) };
  });
}

function pageUrl(q: WfsQuery, s: Spec, page: number, start: number): string {
  return `${q.base}?${new URLSearchParams({
    ...q.common,
    outputFormat: "application/json",
    count: String(page),
    startIndex: String(start),
    ...(s.geo ? { srsName: "EPSG:4326" } : {}),
  })}`;
}

/** Up to `want` features; a scan pages from the start and applies offset locally, otherwise the server skips via startIndex. */
function fetchFeatures(q: WfsQuery, s: Spec, scan: boolean, want: number): Effect.Effect<Paged, ToolFailure, Upstream> {
  return Effect.gen(function* () {
    const page = Math.min(PAGE, want);
    const st: Paged = { first: "", feats: [], matched: undefined, complete: false };
    // sequential on purpose: a short page ends the scan
    for (let start = scan ? 0 : (s.offset ?? 0); st.feats.length < want; start += page) {
      const u = pageUrl(q, s, page, start);
      st.first ||= u;
      const j = yield* getJson<FeatureCollection<Row>>(u, { timeoutMs: TIMEOUT_MS });
      st.matched ??= j.numberMatched;
      const got = j.features ?? [];
      for (const f of got) st.feats.push(f);
      if (got.length < page) {
        st.complete = true;
        break;
      }
    }
    return st;
  });
}

export function wfs(endpoint: string, s: Spec): Effect.Effect<Result, ToolFailure, Upstream | Cache> {
  return Effect.gen(function* () {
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
}

export function wfsSchema(endpoint: string, laag?: string): Effect.Effect<Row, ToolFailure, Upstream | Cache> {
  return Effect.gen(function* () {
    const base = endpoint.split("?")[0] as string;
    const type = yield* wfsType(base, laag);
    const u = `${base}?${new URLSearchParams({ ...getFeatureParams(type), outputFormat: "application/json", count: "1" })}`;
    const j = yield* getJson<FeatureCollection<{ properties?: Row }>>(u, { timeoutMs: TIMEOUT_MS });
    const props = j.features?.[0]?.properties ?? {};
    return { featuretype: type, velden: Object.entries(props).map(([k, v]) => ({ veld: k, voorbeeld: v ?? null })) };
  });
}
