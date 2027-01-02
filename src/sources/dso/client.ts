/**
 * The two Omgevingswet APIs of the DSO: Presenteren v8 (documents of the Omgevingswet) and Ruimtelijke plannen v4 (old
 * plans). Both are only read. Each has one GET and one search; a search is the one POST there is, to `.../_zoek`, with a
 * body built by a typed function below: both APIs ignore an unknown field without a word, and no caller passes a URL or
 * a method. Callers cache what they reduce from a reply, never the reply itself.
 */
import { Effect } from "effect";
import type { DownloadRequest, Downloads } from "../../core/downloads.ts";
import type { SourceUnavailable } from "../../core/errors.ts";
import { ToolInputError, UpstreamError } from "../../core/errors.ts";
import { requestParsed } from "../../core/http/request-parsed.ts";
import { INVALID_JSON, type Upstream } from "../../core/http/upstream.ts";
import type { ThrottleSpec } from "../../core/http/throttle.ts";
import { AppConfig, type Config } from "../../core/config.ts";
import { keyRefused, withKey, type KeyInfo } from "../../core/keys.ts";
import { PLANNEN_KEY, PRESENTEREN_KEY } from "./keys.ts";

export const SOURCE = "dso";
/** Said by Presenteren when a document has no articles. */
export const NO_ARTICLES = "ondersteunt geen Regeltekst";

/** [x, y] in RD, already through `safePoint`. */
export type Xy = readonly [number, number];
export type Geometry = { type: "Point"; coordinates: Xy } | { type: "MultiPoint"; coordinates: readonly Xy[] };

export function geometryOf(points: readonly Xy[]): Geometry {
  const [first, second] = points;
  return first && !second ? { type: "Point", coordinates: first } : { type: "MultiPoint", coordinates: points };
}

export function documentsAt(geometry: Geometry) {
  return { geometrie: geometry };
}

/** `code`: a bevoegd gezag such as gm0344. */
export function documentsOf(code: string) {
  return { bevoegdGezag: [code] };
}

/** `contains` takes one point; for several it would ask for a plan that holds them all. */
export function plansAt(geometry: Geometry) {
  return { _geo: geometry.type === "Point" ? { contains: geometry } : { intersects: geometry } };
}

export function objectsWith(relation: "intersects" | "contains", geometry: Geometry) {
  return { _geo: { [relation]: geometry } };
}

export type PresenterenBody = ReturnType<typeof documentsAt> | ReturnType<typeof documentsOf>;
export type PlannenBody = ReturnType<typeof plansAt> | ReturnType<typeof objectsWith>;

interface Api {
  base: string;
  key: KeyInfo;
  throttle: ThrottleSpec;
  headers: Record<string, string>;
  /** Added when there is a body. */
  bodyHeaders: Record<string, string>;
  /** Whether a 404 with this body is the API's own "I do not have that id". */
  unknownId: (body: string) => boolean;
}

/** Both APIs can answer with a problem document that names it; any other 404 is a gateway or a wrong path. */
function notFoundReply(body: string): boolean {
  try {
    return (JSON.parse(body) as { title?: unknown } | null)?.title === "Resource niet gevonden";
  } catch {
    return false;
  }
}

const HAL = "application/hal+json";

const PRESENTEREN: Api = {
  base: "https://service.omgevingswet.overheid.nl/publiek/omgevingsdocumenten/api/presenteren/v8",
  key: PRESENTEREN_KEY,
  throttle: { key: "dso-presenteren", perSecond: 10 },
  headers: { accept: HAL },
  bodyHeaders: { "content-type": "application/json", "content-crs": "http://www.opengis.net/def/crs/EPSG/0/28992" },
  unknownId: notFoundReply,
};

const PLANNEN: Api = {
  base: "https://ruimte.omgevingswet.overheid.nl/ruimtelijke-plannen/api/opvragen/v4",
  key: PLANNEN_KEY,
  throttle: { key: "dso-plannen", perSecond: 4, maxInFlight: 3 },
  headers: { accept: HAL, "accept-crs": "epsg:28992" },
  bodyHeaders: { "content-type": "application/json", "content-crs": "epsg:28992" },
  // seen for an unknown plan id: a 404 without a body
  unknownId: (body) => body === "" || notFoundReply(body),
};

type Query = Readonly<Record<string, string>>;
export type DsoError = ToolInputError | UpstreamError | SourceUnavailable;
export type DsoServices = Upstream | AppConfig | Downloads;

/** A reply that is not what was asked for: counted, and a stored answer may stand in. Never "nothing found". */
export function outage(url: string, message: string): UpstreamError {
  return new UpstreamError({ source: SOURCE, status: 503, message, url, reason: "status" });
}

function detailOf(body: string): string {
  try {
    const { detail } = JSON.parse(body) as { detail?: unknown };
    if (typeof detail === "string") return detail;
  } catch {
    // not JSON: the start of the body says what it says
  }
  return body.slice(0, 300);
}

/** Both APIs answer a bad key with 401; Presenteren also with a 400 that names this concept. */
const UNAUTHORISED = "fout/id/concept/Ongeautoriseerd";

function refusal(config: Config, api: Api, url: string) {
  return (status: number, body: string): UpstreamError | undefined => {
    const spec = { source: SOURCE, url };
    if (status === 401 || (status === 400 && body.includes(UNAUTHORISED))) return keyRefused(config, api.key, spec, status);
    if (status === 400) return new UpstreamError({ ...spec, status, message: `our request was refused as bad: ${detailOf(body)}`, reason: "refused" });
    if (status === 404) {
      if (!api.unknownId(body)) return outage(url, "the API answered 404 without saying that it does not have this");
      return new UpstreamError({ ...spec, status, message: "unknown document or plan: not found", reason: "refused" });
    }
    return undefined;
  };
}

function urlOf(api: Api, segments: readonly string[], search: boolean, query: Query): string {
  const path = segments.map((s) => encodeURIComponent(s)).join("/");
  // a space as %20: a `+` means a space only to servers that read a query as a form
  const params = new URLSearchParams(query).toString().replaceAll("+", "%20");
  return `${api.base}/${path}${search ? "/_zoek" : ""}${params ? `?${params}` : ""}`;
}

const send = Effect.fn("dso.send")(function* (api: Api, segments: readonly string[], query: Query, body?: object): Effect.fn.Return<unknown, DsoError, DsoServices> {
  const url = urlOf(api, segments, body !== undefined, query);
  const search = body === undefined ? { headers: api.headers } : { method: "POST" as const, headers: { ...api.headers, ...api.bodyHeaders }, body: JSON.stringify(body) };
  const spec = yield* withKey({ source: SOURCE, url, ...search, throttle: api.throttle, breakerKey: api.throttle.key, allowStatus: [400, 401, 404] }, api.key);
  const config = yield* AppConfig;
  // whole errors: a 404 without a body says that there is no such plan, one that broke off does not
  return yield* requestParsed<unknown>({ ...spec, wholeErrors: true }, refusal(config, api, url)).pipe(
    // a page instead of data: `requestParsed` calls that a refusal, which no stored answer may replace
    Effect.catchIf(
      (e) => e instanceof UpstreamError && e.message.startsWith(INVALID_JSON),
      () => Effect.fail(outage(url, "the API answered with something else than data")),
    ),
  );
});

export function getPresenteren(segments: readonly string[], query: Query = {}) {
  return send(PRESENTEREN, segments, query);
}

export function searchPresenteren(segments: readonly string[], body: PresenterenBody, query: Query = {}) {
  return send(PRESENTEREN, segments, query, body);
}

export function getPlannen(segments: readonly string[], query: Query = {}) {
  return send(PLANNEN, segments, query);
}

export function searchPlannen(segments: readonly string[], body: PlannenBody, query: Query = {}) {
  return send(PLANNEN, segments, query, body);
}

/** Its own key: a download stays open as long as the reader takes, and must never hold a place of the tools. */
const DOWNLOAD: ThrottleSpec = { key: "dso-presenteren-download", perSecond: 1, maxInFlight: 2 };

/** The GET that a download link stands for, key included. `uri`: a document's id as the path takes it. */
export function structureDownload(uri: string, day: string) {
  const url = urlOf(PRESENTEREN, ["regelingen", uri, "documentstructuur"], false, { geldigOp: day, inWerkingOp: day });
  // the download route adds `-download` to the breaker key itself
  const spec: DownloadRequest = { source: SOURCE, url, headers: PRESENTEREN.headers, throttle: DOWNLOAD, breakerKey: PRESENTEREN.throttle.key };
  return withKey(spec, PRESENTEREN.key);
}
