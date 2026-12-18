/** rws_raw: one DD-API service with the caller's JSON body (POST), for queries the rws_* tools don't make. */
import { Effect } from "effect";
import { fromPure, inputError, type SourceUnavailable, type ToolInputError, type UpstreamError } from "../../core/errors.ts";
import { Upstream } from "../../core/http/upstream.ts";
import { ddapiAnswer, ddapiSpec } from "./ddapi.ts";

/** DD-API services and their paths (rijkswaterstaatdata.nl). */
export const SERVICES = {
  OphalenWaarnemingen: "/ONLINEWAARNEMINGENSERVICES/OphalenWaarnemingen",
  OphalenLaatsteWaarnemingen: "/ONLINEWAARNEMINGENSERVICES/OphalenLaatsteWaarnemingen",
  OphalenAantalWaarnemingen: "/ONLINEWAARNEMINGENSERVICES/OphalenAantalWaarnemingen",
  CheckWaarnemingenAanwezig: "/ONLINEWAARNEMINGENSERVICES/CheckWaarnemingenAanwezig",
  OphalenCatalogus: "/METADATASERVICES/OphalenCatalogus",
} as const;
export type Service = keyof typeof SERVICES;
/** A raw reply lands in the chat: two years of 10-minute values are 76 MB, so keep periods short. */
const RAW_MAX_BYTES = 2 * 1024 * 1024;

function parseBody(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    throw inputError("body is not JSON", 'The DD-API takes a JSON body, e.g. {"LocatieLijst":[{"Code":"hoekvanholland"}], …}.');
  }
}

export const rawDdapi = Effect.fn("rws.rawDdapi")(function* (i: {
  dienst: Service;
  body: string;
}): Effect.fn.Return<unknown, ToolInputError | UpstreamError | SourceUnavailable, Upstream> {
  const parsed = yield* fromPure(() => parseBody(i.body));
  const spec = { ...ddapiSpec(SERVICES[i.dienst], parsed, 60_000), maxBytes: RAW_MAX_BYTES, allowStatus: [400] };
  const up = yield* Upstream;
  // not cached, so the real status is at hand: a 200 from any DD-API service passes as it is
  const [status, text] = yield* Effect.scoped(Effect.flatMap(up.request(spec), (res) => Effect.map(up.read(res, spec), (t) => [res.status, t] as const)));
  return yield* fromPure(() => ddapiAnswer(status, text, spec.url));
});
