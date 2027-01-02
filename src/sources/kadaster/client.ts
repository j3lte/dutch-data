/**
 * The BAG API of the Kadaster (individuele bevragingen v2), read only: one typed function per request, no caller passes
 * a path. Each reply is reduced to what an answer uses (model.ts) and that is what is cached, for ten minutes: the
 * register is to be read when it is used, not copied.
 */
import { Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { AppConfig, type Config } from "../../core/config.ts";
import { inputError, UpstreamError, type SourceUnavailable, type ToolInputError } from "../../core/errors.ts";
import type { ThrottleSpec } from "../../core/http/throttle.ts";
import { Upstream, type RequestSpec } from "../../core/http/upstream.ts";
import { keyRefused, withKey } from "../../core/keys.ts";
import { BAG_KEY } from "./keys.ts";
import * as model from "./model.ts";

export const SOURCE = "kadaster";

const BASE = "https://api.bag.kadaster.nl/lvbag/individuelebevragingen/v2";
/**
 * A tenth of the 50 a second the API allows. One call of the tool makes about 70 requests at most, without retries
 * (14 s at this pace), and a plain one far fewer. The parts: 20 to find the object of an address that PDOK does not
 * know (5 address searches, 7 street histories, 8 object lookups), 1 object, 3 panden, 2 addresses, 2 streets, 36
 * lists (2 days, 3 panden, the day and the day before, 3 pages), 4 footprint searches and 3 for the other object on a
 * date.
 */
const THROTTLE: ThrottleSpec = { key: SOURCE, perSecond: 5, maxInFlight: 3 };
const TTL_SECONDS = 600;
const RD = "epsg:28992";
const PAGE_SIZE = "100";
const MAX_PAGES = 3;
/** The documented limit per key. */
const DAY_LIMIT = 50_000;
/** What is left is counted by several servers and goes up and down by a few: stop a little early. */
const DAY_MARGIN = 5;
const TOO_FAST = "more requests a second than this key may make";
/** Put in the message of a 404 whose body says `notFound`: the body itself is not in the error. */
const NOT_FOUND_MARK = "the reply says notFound";

const PLURAL = { verblijfsobject: "verblijfsobjecten", ligplaats: "ligplaatsen", standplaats: "standplaatsen", pand: "panden", nummeraanduiding: "nummeraanduidingen", openbareruimte: "openbareruimten" } as const;

export type Kind = keyof typeof PLURAL;
export type KadasterError = ToolInputError | UpstreamError | SourceUnavailable;
export type KadasterServices = Upstream | AppConfig | Cache;

interface Request {
  /** Path and query after the base, every value encoded. */
  path: string;
  /** What a 404 `notFound` means; without it such a reply is an outage. */
  what?: string;
  shape: Shape;
  headers?: Record<string, string>;
}

/** `lvc` is the whole history of one object. */
export function lvcUrl(kind: Kind, id: string): string {
  return `${BASE}/${PLURAL[kind]}/${encodeURIComponent(id)}/lvc`;
}

/** A space as %20: a `+` means a space only to servers that read a query as a form. Commas stay, for a bbox. */
function queryOf(params: Readonly<Record<string, string | undefined>>): string {
  return Object.entries(params)
    .flatMap(([name, value]) => (value === undefined ? [] : [`${name}=${encodeURIComponent(value).replaceAll("%2C", ",")}`]))
    .join("&");
}

/** A reply that is not what was asked for: counted, and a stored answer may stand in. Never "nothing found". */
function outage(url: string, message: string): UpstreamError {
  return new UpstreamError({ source: SOURCE, status: 503, message, url, reason: "status" });
}

function parsed(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** What a 200 of a request holds. */
interface Shape {
  /** The list in `_embedded`. */
  key: string;
  /** Where an item of it holds its object; one of these. */
  holds: readonly (readonly string[])[];
  /** A history has at least one version; a search may find nothing. */
  lvc?: boolean;
}

function search(key: string, ...holds: string[][]): Shape {
  return { key, holds };
}

const OBJECTS_AT_ADDRESS = search("adresseerbareObjecten", ["verblijfsobject", "verblijfsobject"], ["ligplaats", "ligplaats"], ["standplaats", "standplaats"]);
const OBJECTS_IN_PAND = search("verblijfsobjecten", ["verblijfsobject"]);
const PANDEN = search("panden", ["pand"]);
const ADDRESSES = search("nummeraanduidingen", ["nummeraanduiding"]);
const STREETS = search("openbareruimten", ["openbareRuimte"]);
/** The name of an object in a reply, where it differs from the kind. */
const IN_REPLY: Partial<Record<Kind, string>> = { openbareruimte: "openbareRuimte" };

/** An object as model.ts reads it: it has a status and a voorkomen with its first day. */
function isObject(value: unknown): boolean {
  return isRecord(value) && typeof value.status === "string" && isRecord(value.voorkomen) && typeof value.voorkomen.beginGeldigheid === "string";
}

function isItem(item: unknown, holds: Shape["holds"]): boolean {
  return holds.some((path) => isObject(path.reduce<unknown>((value, key) => (isRecord(value) ? value[key] : undefined), item)));
}

/** Whether a 200 has the shape that was asked for. A search that finds nothing has its links and no other key. */
function isData({ key, holds, lvc }: Shape): (body: string) => boolean {
  return (body) => {
    const raw = parsed(body);
    if (!isRecord(raw)) return false;
    if (!("_embedded" in raw)) return !lvc && "_links" in raw && Object.keys(raw).length === 1;
    const items = isRecord(raw._embedded) ? raw._embedded[key] : undefined;
    return Array.isArray(items) && (!lvc || items.length > 0) && items.every((item) => isItem(item, holds));
  };
}

function replyOf(body: string): { code?: unknown; detail?: unknown } {
  return (parsed(body) ?? {}) as { code?: unknown; detail?: unknown };
}

/** A used-up day is not retried or counted; anything else that is too much is a matter of the second. */
function tooMany(url: string, headers: Readonly<Record<string, string>>): UpstreamError {
  const spec = { source: SOURCE, status: 429, url };
  const left = headers["kadaster-ratelimit-daylimit-remaining"];
  if (left === undefined || Number(left) > DAY_MARGIN) return new UpstreamError({ ...spec, message: TOO_FAST, reason: "status" });
  const reset = Number(headers["kadaster-ratelimit-daylimit-reset"]);
  const again = reset > 0 ? `; it starts again in about ${Math.ceil(reset / 3600)} h` : "";
  const message = `the day limit of this API key is used up (${DAY_LIMIT} requests a day for everyone who uses the key; the count is approximate)${again}`;
  return new UpstreamError({ ...spec, message, reason: "overloaded" });
}

function refusal(config: Config, url: string) {
  return (status: number, body: string, headers: Readonly<Record<string, string>>): ToolInputError | UpstreamError | undefined => {
    const spec = { source: SOURCE, url };
    if (status === 401 || status === 403) return keyRefused(config, BAG_KEY, spec, status);
    if (status === 429) return tooMany(url, headers);
    if (status !== 400) return undefined;
    const { detail } = replyOf(body);
    return new UpstreamError({ ...spec, status, message: `our request was refused as bad: ${typeof detail === "string" ? detail : body.slice(0, 300) || "no reason given"}`, reason: "refused" });
  };
}

/**
 * A 404 is a failure of the exchange and not a success, so that it does not wipe the counted failures. One that does
 * not say `notFound` about the thing asked is an outage, and counted here: the cutoff counts no 4xx by itself.
 */
const missing = Effect.fn("kadaster.missing")(function* (spec: RequestSpec, what: string | undefined, e: UpstreamError): Effect.fn.Return<never, ToolInputError | UpstreamError, Upstream> {
  if (what !== undefined && e.message.endsWith(NOT_FOUND_MARK))
    return yield* inputError(`the BAG has no ${what}`, "Check the 16 digits, or give the address. An object that was withdrawn or demolished keeps its id.");
  const error = outage(spec.url, "the API answered 404 without saying that it does not have this");
  yield* Upstream.use((up) => up.count(spec, error));
  return yield* error;
});

function isTooFast(e: unknown): e is UpstreamError {
  return e instanceof UpstreamError && e.message === TOO_FAST;
}

/** The request itself; one more try after a limit of the second, outside its scope so that it holds no place meanwhile. */
const send = Effect.fn("kadaster.send")(function* (request: Request): Effect.fn.Return<unknown, KadasterError, Upstream | AppConfig> {
  const url = `${BASE}/${request.path}`;
  const headers = { accept: "application/hal+json", "accept-crs": RD, ...request.headers };
  const spec: RequestSpec = yield* withKey(
    {
      source: SOURCE,
      url,
      headers,
      throttle: THROTTLE,
      allowStatus: [400, 401, 403, 429],
      report: (body) => (replyOf(body).code === "notFound" ? NOT_FOUND_MARK : undefined),
      acceptBody: isData(request.shape),
      acceptBodyMessage: "the API answered with something else than the data that was asked",
    },
    BAG_KEY,
  );
  const config = yield* AppConfig;
  const up = yield* Upstream;
  const refuse = refusal(config, url);
  const once = up.reply(spec).pipe(
    Effect.catchIf(
      (e) => e instanceof UpstreamError && e.status === 404,
      (e) => missing(spec, request.what, e as UpstreamError),
    ),
    Effect.flatMap((reply) => {
      const error = refuse(reply.status, reply.body, reply.headers);
      return error ? Effect.fail(error) : Effect.succeed(parsed(reply.body));
    }),
  );
  const again = once.pipe(Effect.catchIf(isTooFast, (e) => up.count(spec, e).pipe(Effect.andThen(Effect.fail(e)))));
  return yield* once.pipe(Effect.catchIf(isTooFast, () => Effect.sleep("1100 millis").pipe(Effect.andThen(again))));
});

/** One request, reduced, from the cache when it is there. */
function read<A>(request: Request, reduce: (raw: unknown) => A): Effect.Effect<A, KadasterError, KadasterServices> {
  return Cache.use((cache) => cache.cached({ source: SOURCE, key: request.path, ttlSeconds: TTL_SECONDS }, Effect.map(send(request), reduce)));
}

function history<A>(kind: Kind, id: string, reduce: (raw: unknown) => A) {
  const shape = { key: "voorkomens", holds: [[IN_REPLY[kind] ?? kind]], lvc: true };
  return read({ path: `${PLURAL[kind]}/${encodeURIComponent(id)}/lvc`, what: `${kind} ${id}`, shape }, reduce);
}

export const getObject = Effect.fn("kadaster.object")(function* (type: model.ObjectType, id: string) {
  return yield* history(type, id, (raw) => model.objectHistory(type, id, raw));
});

export const getPand = Effect.fn("kadaster.pand")(function* (id: string) {
  return yield* history("pand", id, (raw) => model.pandHistory(id, raw));
});

export const getAddress = Effect.fn("kadaster.address")(function* (id: string) {
  return yield* history("nummeraanduiding", id, (raw) => model.addressHistory(id, raw));
});

export const getStreet = Effect.fn("kadaster.street")(function* (id: string) {
  return yield* history("openbareruimte", id, (raw) => model.streetHistory(id, raw));
});

/** The objects of a nummeraanduiding, on `dag` or now. */
export const objectsOfAddress = Effect.fn("kadaster.objectsOfAddress")(function* (nummeraanduidingId: string, dag?: string) {
  const query = queryOf({ nummeraanduidingIdentificatie: nummeraanduidingId, geldigOp: dag });
  return yield* read({ path: `adresseerbareobjecten?${query}`, shape: OBJECTS_AT_ADDRESS }, model.objectsAtAddress);
});

/** The verblijfsobjecten of a pand on a day, with their address. `compleet` false: there are more than three pages. */
export const objectsOfPand = Effect.fn("kadaster.objectsOfPand")(function* (pandId: string, dag: string) {
  const query = queryOf({ pandIdentificatie: pandId, geldigOp: dag, expand: "heeftAlsHoofdAdres", pageSize: PAGE_SIZE });
  const objecten: model.ObjectHit[] = [];
  let meer = true;
  for (let page = 1; meer && page <= MAX_PAGES; page++) {
    const got = yield* read({ path: `verblijfsobjecten?${query}${page > 1 ? `&page=${page}` : ""}`, shape: OBJECTS_IN_PAND }, model.objectsInPand);
    objecten.push(...got.objecten);
    meer = got.meer;
  }
  return { objecten, compleet: !meer };
});

/** [minX, minY, maxX, maxY] in RD metres. */
export type Box = readonly [number, number, number, number];

/** The panden in a box: those that stand now, or the demolished ones. */
export const pandenIn = Effect.fn("kadaster.pandenIn")(function* (box: Box, demolished: boolean) {
  const bbox = box.map((n) => Math.round(n * 100) / 100).join(",");
  const which = demolished ? { statusPand: "Pand gesloopt" } : { huidig: "true" };
  const query = queryOf({ bbox, ...which, pageSize: PAGE_SIZE });
  return yield* read({ path: `panden?${query}`, headers: { "content-crs": RD }, shape: PANDEN }, model.pandHits);
});

export type AddressSearch = { postcode: string } | { woonplaats: string; straat: string };

/** The nummeraanduidingen with this house number, withdrawn ones too; letter and toevoeging are for the caller. */
export const addressesBy = Effect.fn("kadaster.addressesBy")(function* (search: AddressSearch, huisnummer: number, dag?: string) {
  const where = "postcode" in search ? { postcode: search.postcode } : { woonplaatsNaam: search.woonplaats, openbareRuimteNaam: search.straat };
  const query = queryOf({ ...where, huisnummer: String(huisnummer), geldigOp: dag, pageSize: PAGE_SIZE });
  return yield* read({ path: `nummeraanduidingen?${query}`, shape: ADDRESSES }, model.addressHits);
});

/** The streets with this name in a woonplaats, on `dag` or now: the API finds an old name only on a day it was valid. */
export const streetsNamed = Effect.fn("kadaster.streetsNamed")(function* (woonplaats: string, naam: string, dag?: string) {
  const query = queryOf({ woonplaatsNaam: woonplaats, openbareRuimteNaam: naam, geldigOp: dag, pageSize: PAGE_SIZE });
  return yield* read({ path: `openbareruimten?${query}`, shape: STREETS }, model.streetHits);
});
