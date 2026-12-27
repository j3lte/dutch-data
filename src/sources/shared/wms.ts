/**
 * One layer of a WMS service at one point, for any source: the caller passes its own request spec (SSRF guard,
 * breaker key, throttle). Only GET, always to the given endpoint: the URLs a capabilities document names
 * (`OnlineResource`) are never followed. Parsing and the request are src/lib/wms.ts.
 */
import { Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { inputError, isTooLarge, UpstreamError, type SourceUnavailable, type ToolInputError } from "../../core/errors.ts";
import { Upstream, type RequestSpec } from "../../core/http/upstream.ts";
import { closest } from "../../lib/closest.ts";
import { round } from "../../lib/numbers.ts";
import { CUT_RASTER, answerParams, capabilitiesUrl, featureInfoRequest, findLayer, insideExtent, parseCapabilities, parseFeatureInfo, serviceException, type WmsCrs, type WmsLayer, type WmsPoint, type WmsReading, type WmsRequest, type WmsService } from "../../lib/wms.ts";

export interface WmsCaller {
  source: string;
  spec(url: string): RequestSpec;
}

export interface WmsValue {
  layer: WmsLayer;
  service: { title: string; version: string };
  request: string;
  reading: WmsReading;
  pixelM: number;
  /** How far from the point the server may have looked. */
  reachM: number;
  crs: WmsCrs;
  /** Our own formula made the coordinates that were sent: they can be some 0.3 m off. */
  converted: boolean;
  /** Parameters of the endpoint that change the answer (time, cql_filter, …). */
  params: string[];
  /** The server stopped at its feature limit: there may be more objects. */
  cut: boolean;
}

type WmsError = ToolInputError | UpstreamError | SourceUnavailable;
type Read = { reading: WmsReading; cut: boolean };

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_REDUCED_BYTES = 4 * 1024 * 1024;
const CAPS_TTL_S = 86_400;
const VALUE_TTL_S = 3_600;
const MAX_NAMES = 30;
const NAMES_CHARS = 1_500;
const ASKED_CHARS = 100;

function hostOf(url: string): string {
  return URL.canParse(url) ? new URL(url).host : url;
}

function refusal(c: WmsCaller, url: string, reason: string): UpstreamError {
  return new UpstreamError({ source: c.source, status: 200, message: `${hostOf(url)}: ${reason}`, url, reason: "refused" });
}

/** The body of one GET, at most 8 MB; `what` names it in the message when it is larger. */
const get = Effect.fn("shared.wmsGet")(function* (c: WmsCaller, url: string, what: string): Effect.fn.Return<string, UpstreamError | SourceUnavailable, Upstream> {
  const upstream = yield* Upstream;
  return yield* upstream.text({ ...c.spec(url), maxBytes: MAX_BYTES, report: serviceException }).pipe(Effect.catchIf(isTooLarge, () => Effect.fail(refusal(c, url, `the ${what} is over 8 MB`))));
});

/** Why the reduced capabilities are not kept. */
function unkept(service: WmsService): string | undefined {
  if (!service.layers.length) return "the WMS service has no named layer";
  return Buffer.byteLength(JSON.stringify(service)) > MAX_REDUCED_BYTES ? "the WMS capabilities are too large: over 4 MB of JSON after reducing" : undefined;
}

function unusable(body: string, service: WmsService | undefined): string | undefined {
  if (service) return unkept(service);
  const report = serviceException(body);
  return report ? `no WMS capabilities: ${report}` : "no WMS capabilities document at this address";
}

/** The reduced capabilities, cached a day. A document that is none, or names no layer, fails and is not stored. */
export const wmsService = Effect.fn("shared.wmsService")(function* (c: WmsCaller, endpoint: string): Effect.fn.Return<WmsService, UpstreamError | SourceUnavailable, Upstream | Cache> {
  const url = capabilitiesUrl(endpoint);
  const fetch = Effect.gen(function* () {
    const body = yield* get(c, url, "capabilities document");
    const service = parseCapabilities(body);
    const problem = unusable(body, service);
    return problem === undefined ? (service as WmsService) : yield* refusal(c, url, problem);
  });
  return yield* (yield* Cache).cached({ source: c.source, key: `wmscaps2:${url}`, ttlSeconds: CAPS_TTL_S }, fetch);
});

/** A list for a message: at most 30 names and 1 500 characters. */
function names(list: readonly string[], total = list.length): string {
  const shown = list.slice(0, MAX_NAMES);
  const text = shown.join(", ");
  const cut = text.length > NAMES_CHARS ? `${text.slice(0, NAMES_CHARS).toWellFormed()}…` : text;
  return total > shown.length ? `${cut} (and ${total - shown.length} more)` : cut;
}

function unknownLayer(service: WmsService, name: string): ToolInputError {
  const all = service.layers.map((l) => l.name);
  const near = closest(name, all, { max: MAX_NAMES });
  return inputError(`the WMS service has no layer "${name.slice(0, ASKED_CHARS).toWellFormed()}"`, near.length ? `Near: ${names(near)}` : `Layers: ${names(all)}`);
}

/** The layer asked for when it can be read at the point, else the input error that says why not. */
function readable(service: WmsService, name: string, p: WmsPoint): WmsLayer | ToolInputError {
  const layer = findLayer(service, name);
  if (!layer) return unknownLayer(service, name);
  if (layer.childCount) return inputError(`layer "${layer.name}" is a group of layers`, `Ask one of its ${layer.childCount}: ${names(layer.children ?? [], layer.childCount)}`);
  if (!layer.queryable) return inputError(`layer "${layer.name}" is not queryable: the service only draws it`, "Pick another layer, or a dataset with rows.");
  if (!insideExtent(layer, p)) return inputError(`the point is outside the area of layer "${layer.name}"`, `The layer covers (west, south, east, north): ${(layer.extent as number[]).join(", ")}`);
  return layer;
}

function noRequest(service: WmsService, layer: WmsLayer): ToolInputError {
  if (!service.jsonFormat) return inputError("this WMS service cannot answer about a point in JSON", `GetFeatureInfo formats offered: ${service.infoFormats.length ? names(service.infoFormats) : "none (no GetFeatureInfo)"}`);
  return inputError(`layer "${layer.name}" has no coordinate system this tool can ask in`, "Needed: EPSG:28992, CRS:84, EPSG:4326 or EPSG:3857.");
}

/** The reduced answer, cached an hour. Which cell it gives depends on the point, which the URL does not carry exactly. */
const read = Effect.fn("shared.wmsRead")(function* (c: WmsCaller, req: WmsRequest): Effect.fn.Return<Read, UpstreamError | SourceUnavailable, Upstream | Cache> {
  const fetch = Effect.gen(function* () {
    const answer = parseFeatureInfo(yield* get(c, req.url, "answer"), req);
    if (!answer.ok) return yield* refusal(c, req.url, answer.reason);
    if (answer.cut && answer.reading.kind === "raster") return yield* refusal(c, req.url, CUT_RASTER);
    return { reading: answer.reading, cut: answer.cut };
  });
  return yield* (yield* Cache).cached({ source: c.source, key: `wmsfi3:${req.url}@${req.at.join()}`, ttlSeconds: VALUE_TTL_S }, fetch);
});

export const wmsValue = Effect.fn("shared.wmsValue")(function* (c: WmsCaller, endpoint: string, layer: string, p: WmsPoint): Effect.fn.Return<WmsValue, WmsError, Upstream | Cache> {
  const service = yield* wmsService(c, endpoint);
  const found = readable(service, layer, p);
  if ("_tag" in found) return yield* found;
  const req = featureInfoRequest(endpoint, service, found, p);
  if (!req) return yield* noRequest(service, found);
  const answer = yield* read(c, req);
  return {
    layer: found,
    service: { title: service.title, version: service.version },
    request: req.url,
    pixelM: req.pixelM,
    reachM: round(req.reachM, 6),
    crs: req.crs,
    converted: (p.given === "rd") !== (req.crs === "EPSG:28992"),
    params: answerParams(endpoint),
    ...answer,
  };
});
