/**
 * publiek.broservices.nl: the circle search per register and one drilling object. A search is a read-only POST that
 * BRO answers in full or refuses (more than 2000 objects), so there is never a silently cut list.
 */
import { Data, Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { inputError, UpstreamError, type SourceUnavailable } from "../../core/errors.ts";
import { Upstream } from "../../core/http/upstream.ts";
import { decode } from "../../lib/xml.ts";
import { BRO_BREAKER, DAY_S, HEAVY, SOURCE } from "./client.ts";
import { parseObjects, type BroObject, type Register } from "./objects.ts";
import type { BodemFn } from "./types.ts";

export const BRO = "https://publiek.broservices.nl";

export const REGISTERS: Record<Register, { naam: string; path: string }> = {
  cpt: { naam: "CPT", path: "sr/cpt/v1" },
  bhrgt: { naam: "BHR-GT", path: "sr/bhrgt/v2" },
  bhrg: { naam: "BHR-G", path: "sr/bhrg/v3" },
  bhrp: { naam: "BHR-P", path: "sr/bhrp/v2" },
};

export function objectUrl(register: Register, id: string): string {
  return `${BRO}/${REGISTERS[register].path}/objects/${id}`;
}

export interface Centre {
  lat: number;
  lon: number;
}

/** BRO refuses an end depth of 1000; 200 is accepted and is below any CPT. */
export const MAX_DEPTH_M = 200;
/** 2000 CPTs are about 3.5 MB. */
const SEARCH_BYTES = 8_000_000;
const OBJECT_DAYS = 7;
/** Real objects are 15 to 30 kB; parsing tens of MB would hold up the event loop. */
const OBJECT_BYTES = 2_000_000;

const REASON = /<(?:\w+:)?rejectionReason>([^<]*)</;

/** The body is a BRO answer (dispatch or rejection), not an error page. */
function isBroAnswer(body: string): boolean {
  return body.includes("responseType>");
}

const REQUEST = { source: SOURCE, breakerKey: BRO_BREAKER, ...HEAVY, allowStatus: [400], acceptBody: isBroAnswer, acceptBodyMessage: "BRO did not answer with its XML" } as const;

/** A 400 comes back as a body too: without BRO's XML it is as unreadable as any other wrong answer. */
function unreadable(url: string, message: string): UpstreamError {
  return new UpstreamError({ source: SOURCE, status: 200, message, url, reason: "status" });
}

function refusal(body: string, url: string): UpstreamError | undefined {
  const reason = REASON.exec(body)?.[1];
  if (reason !== undefined) return new UpstreamError({ source: SOURCE, status: 400, message: `BRO refused the request: ${decode(reason)}`, url, reason: "status" });
  return isBroAnswer(body) ? undefined : unreadable(url, "BRO did not answer with its XML");
}

function tooMany(register: Register, minDepth: number | undefined) {
  const depth = register !== "cpt" ? "" : minDepth === undefined ? ", or set minDiepteM" : ", or raise minDiepteM";
  return inputError(`BRO holds more than 2000 objects of register ${REGISTERS[register].naam} in this circle and gives none of them`, `Shrink straalM${depth}.`);
}

const fetchSearch = Effect.fn("bodem.searchFetch")(function* (register: Register, url: string, body: string, minDepth: number | undefined): BodemFn<BroObject[]> {
  const up = yield* Upstream;
  const answer = yield* up.text({ ...REQUEST, url, method: "POST", body, headers: { "content-type": "application/json", accept: "application/xml" }, maxBytes: SEARCH_BYTES });
  if (REASON.exec(answer)?.[1]?.includes("groter dan 2000")) return yield* tooMany(register, minDepth);
  const refused = refusal(answer, url);
  if (refused) return yield* refused;
  const { documents, parsed, objects } = parseObjects(answer, register);
  if (documents === null || parsed !== documents) return yield* unreadable(url, `BRO announced ${documents ?? "no number of"} objects, ${parsed} could be read`);
  return objects;
});

/** The objects of one register in a circle; `minDiepteM` is filtered by BRO for CPT only. */
export const searchCircle = Effect.fn("bodem.searchCircle")(function* (register: Register, centre: Centre, radiusM: number, minDiepteM?: number): BodemFn<BroObject[]> {
  const url = `${BRO}/${REGISTERS[register].path}/characteristics/searches`;
  const depth = register === "cpt" && minDiepteM !== undefined && minDiepteM < MAX_DEPTH_M ? minDiepteM : undefined;
  const body = JSON.stringify({
    area: { enclosingCircle: { center: { lat: centre.lat, lon: centre.lon }, radius: radiusM / 1000 } },
    ...(depth === undefined ? {} : { depthInterval: { beginDepth: depth, endDepth: MAX_DEPTH_M } }),
  });
  const cache = yield* Cache;
  return yield* cache.cached({ source: SOURCE, key: `search:${register}:${body}`, ttlSeconds: DAY_S }, fetchSearch(register, url, body, minDiepteM));
});

/** A miss leaves the cached fetch as a failure, so it is not stored: the object may be delivered tomorrow. */
class NotInRegister extends Data.TaggedError("NotInRegister") {}

const fetchObject = Effect.fn("bodem.objectFetch")(function* (url: string): Effect.fn.Return<string, NotInRegister | UpstreamError | SourceUnavailable, Upstream> {
  const up = yield* Upstream;
  const answer = yield* up.text({ ...REQUEST, url, headers: { accept: "application/xml" }, maxBytes: OBJECT_BYTES });
  if (REASON.exec(answer)?.[1]?.includes("bestaat niet")) return yield* new NotInRegister();
  const refused = refusal(answer, url);
  if (refused) return yield* refused;
  return answer;
});

/** The XML of one object, or undefined when this register does not hold the id. */
export const drillingObject = Effect.fn("bodem.drillingObject")(function* (register: Register, id: string): BodemFn<string | undefined> {
  const cache = yield* Cache;
  const url = objectUrl(register, id);
  return yield* cache
    .cached({ source: SOURCE, key: `object:${register}:${id}`, ttlSeconds: OBJECT_DAYS * DAY_S }, fetchObject(url))
    .pipe(Effect.catchTag("NotInRegister", () => Effect.succeed(undefined)));
});
