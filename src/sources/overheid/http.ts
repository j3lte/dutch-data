/**
 * HTTP for the overheid source: src/core/http/upstream.ts (UA, retries, timeouts) plus a hint on a 401/403 from an API
 * that needs a personal key (no key is ever sent). Every URL is fetched with `publicOnly` (no private/loopback/link-local
 * targets, redirects re-checked) unless the caller marks it `trusted`: only URLs this source builds itself on a fixed
 * public host (the CKAN API, RDW Socrata) may skip the check. Caller-supplied URLs, catalog resource URLs and links
 * taken from upstream responses (OGC `next`) are never trusted.
 */
import { Effect, Option, Ref } from "effect";
import type { Scope } from "effect";
import type { HttpClientResponse } from "effect/http";
import { Cache } from "../../core/cache/cache.ts";
import { StaleNotes, type StaleNote } from "../../core/cache/stale.ts";
import { AppConfig, type Config } from "../../core/config.ts";
import { type SourceUnavailable, UpstreamError } from "../../core/errors.ts";
import type { ThrottleSpec } from "../../core/http/throttle.ts";
import { Upstream, type RequestSpec } from "../../core/http/upstream.ts";
import { everyRequired, howToSetKey, keyInfos, keyState, keyUsable, shownTools, usableTools, type KeyInfo, type KeyState } from "../../core/keys.ts";
import { MAX_DEPTH, tooDeep } from "../../lib/depth.ts";
import { cacheKey } from "../../lib/cache-key.ts";
import { serviceException } from "../../lib/wms.ts";
import { LUCHT_THROTTLE } from "../lucht/client.ts";
import { RAAD_THROTTLE } from "../raad/client.ts";
import { KOOP_SRU_THROTTLE } from "../shared/koop-sru.ts";
import { BRONNEN, type Bron } from "./bronnen.ts";

export const SOURCE = "overheid";
/** TTLs in seconds. */
export const HOUR = 3600;
export const DAY = 24 * HOUR;
export const WEEK = 7 * DAY;

export type OverheidHttpError = UpstreamError | SourceUnavailable;

export interface GetOptions {
  /** URL built by this source on a fixed public host: skip the SSRF check. */
  trusted?: boolean;
  timeoutMs?: number;
  retries?: number;
  headers?: Record<string, string>;
  /** Statuses returned instead of failed (CKAN answers errors with a JSON body). */
  allowStatus?: readonly number[];
}

/**
 * Hosts whose API refuses requests without a personal key → registry id (bronnen.ts). A keyed API gets its own source
 * with its own key, not a key on this source's raw tools, so a 401/403 from these hosts is expected: say so, so the
 * model looks for the keyless route instead of retrying.
 */
const KEYED_HOSTS: ReadonlyMap<string, string> = new Map([
  ["api.dataplatform.knmi.nl", "knmi"],
  ["api.kvk.nl", "kvk"],
  ["api.dnb.nl", "dnb"],
  ["api.developer.overheid.nl", "api-register"],
]);

/** Registry id of the keyed API serving this https URL (exact host or a subdomain of it), if any. */
function keyedSource(url: string): string | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  if (u.protocol !== "https:") return undefined;
  // walk up whole labels, so `sub.api.kvk.nl` matches but `evilapi.kvk.nl` and `api.kvk.nl.evil.example` don't
  let host = u.hostname.toLowerCase();
  for (;;) {
    const id = KEYED_HOSTS.get(host);
    if (id !== undefined) return id;
    const dot = host.indexOf(".");
    if (dot < 0) return undefined;
    host = host.slice(dot + 1);
  }
}

const NEVER_SENT = " — this API needs a key, which overheid_get never sends";

const STATE_EN: Readonly<Record<KeyState, (key: KeyInfo) => string>> = {
  set: (k) => `${k.name} is set`,
  proxy: (k) => `${k.name} is set through a proxy`,
  "not set": (k) => `${k.name} is not set here (request it at ${k.request})`,
};

/** For a host that a registry source's own keys are for: its tools send them, when one is usable here. */
function sourceKeyHint(url: string, config: Config, bronnen: readonly Bron[]): string | undefined {
  const target = URL.canParse(url) ? new URL(url) : undefined;
  if (target?.protocol !== "https:") return undefined;
  for (const b of bronnen) {
    const { keyed } = b;
    if (!keyed) continue;
    const keys = keyInfos(keyed, everyRequired(keyed)).filter((k) => k.hosts.includes(target.host));
    if (!keys.length) continue;
    const states = keys.map((k) => STATE_EN[keyState(config, k.name)](k)).join(", ");
    const usable = usableTools(config, keyed);
    // without a key for this host or a tool to call, don't send the agent to the tools
    if (!usable.length || !keys.some((k) => keyUsable(config, k.name))) return `${NEVER_SENT}, and ${states}. ${howToSetKey(config)}`;
    const all = usable.length === shownTools(config, keyed).length;
    const tools = all ? (b.skill?.tools ?? b.id) : usable.map((t) => t.name).join(", ");
    return `${NEVER_SENT}: use the ${b.naam} tools (${tools}). ${states}.`;
  }
  return undefined;
}

/** Hint appended to a 401/403 from a keyed API's host; "" for other hosts and statuses. */
export function keyHint(url: string, status: number, config: Config, bronnen: readonly Bron[] = BRONNEN): string {
  if (status !== 401 && status !== 403) return "";
  const own = sourceKeyHint(url, config, bronnen);
  if (own !== undefined) return own;
  const id = keyedSource(url);
  if (id === undefined) return "";
  return (
    ` — this API needs a personal key, which dutch-data does not support (yet); look for a keyless alternative ` +
    `(downloads, dataset pages) with overheid_sources query "${id}" or overheid_route`
  );
}

/**
 * Cutoff key of an untrusted URL: one per host (`overheid:<host>`), so a caller's failing host never cuts off the
 * catalog or another host. An unparsable URL keeps the source key (Upstream refuses it before the breaker anyway).
 */
function hostBreakerKey(url: string): string {
  try {
    return `${SOURCE}:${new URL(url).host}`;
  } catch {
    return SOURCE;
  }
}

/**
 * Hosts with a documented request limit: a request by overheid_get shares the throttle of the source's own tools
 * (Luchtmeetnet: 100 requests per 5 minutes for the whole network), so both together stay inside it.
 *
 * A 302 from api.luchtmeetnet.nl to iq.luchtmeetnet.nl (a request spanning more than 7 days) is two HTTP hops that take
 * one slot of the window. That is accepted: the window is 90 of the documented 100, which leaves room for them.
 */
const HOST_THROTTLES: ReadonlyMap<string, ThrottleSpec> = new Map<string, ThrottleSpec>([
  ["api.luchtmeetnet.nl", LUCHT_THROTTLE],
  ["iq.luchtmeetnet.nl", LUCHT_THROTTLE],
  ["repository.overheid.nl", KOOP_SRU_THROTTLE],
  ["openbesluitvorming.nl", RAAD_THROTTLE],
]);

function hostThrottle(url: string): ThrottleSpec | undefined {
  try {
    return HOST_THROTTLES.get(new URL(url).hostname.toLowerCase());
  } catch {
    return undefined;
  }
}

/**
 * The request spec of a GET of `url`: public-only unless trusted, 30 s and 2 retries unless the route says otherwise.
 * Trusted URLs (fixed hosts this source builds) share the `overheid` cutoff; untrusted ones get a cutoff per host.
 */
export function requestSpec(url: string, o: GetOptions = {}): RequestSpec {
  return {
    source: SOURCE,
    url,
    headers: o.headers ?? {},
    publicOnly: !o.trusted,
    timeoutMs: o.timeoutMs ?? 30_000,
    retries: o.retries ?? 2,
    // WFS and WMS servers explain a refusal in XML; every other body keeps its message
    report: serviceException,
    ...(o.allowStatus ? { allowStatus: o.allowStatus } : {}),
    ...(hostThrottle(url) ? { throttle: hostThrottle(url) as ThrottleSpec } : {}),
    ...(o.trusted ? {} : { breakerKey: hostBreakerKey(url) }),
  };
}

/** A 401/403 from a keyed API's host, with the hint appended to its message. */
function appendHint(url: string, e: UpstreamError, config: Config): UpstreamError {
  const hint = keyHint(url, e.status, config);
  if (!hint) return e;
  return new UpstreamError({ source: e.source, status: e.status, message: e.message + hint, reason: e.reason, ...(e.url === undefined ? {} : { url: e.url }) });
}

/** Fail with `e`, hinted. Every tool call has AppConfig; naming it in the types would spread it through the source. */
const failHinted = Effect.fn("overheid.failHinted")(function* (url: string, e: OverheidHttpError): Effect.fn.Return<never, OverheidHttpError> {
  const config = yield* Effect.serviceOption(AppConfig);
  return yield* Effect.fail(e instanceof UpstreamError && Option.isSome(config) ? appendHint(url, e, config.value) : e);
});

const TOO_DEEP = `the reply is very deeply nested (over ${MAX_DEPTH} levels) and cannot be read`;

/** `getJson`'s refusal of a reply that is nested too deeply. Status 0: the HTTP status is not what is wrong. */
export function isDeepReply(e: unknown): boolean {
  return e instanceof UpstreamError && e.message.startsWith(TOO_DEEP);
}

/** GET JSON (uncached). The transform lists every parameter: with fewer, Effect.fn takes its arity from the transform. */
export const getJson = Effect.fn("overheid.getJson")(
  function* <T>(url: string, o: GetOptions = {}): Effect.fn.Return<T, OverheidHttpError, Upstream> {
    const upstream = yield* Upstream;
    const reply = yield* upstream.json<T>(requestSpec(url, o));
    // any publisher's JSON: the engines stringify cells and features before the result is formatted
    if (tooDeep(reply)) return yield* new UpstreamError({ source: SOURCE, status: 0, url, reason: "refused", message: TOO_DEEP });
    return reply;
  },
  (effect, url: string, _o?: GetOptions) => Effect.catch(effect, (e) => failHinted(url, e)),
);

/** GET text (uncached). */
export const getText = Effect.fn("overheid.getText")(
  function* (url: string, o: GetOptions = {}): Effect.fn.Return<string, OverheidHttpError, Upstream> {
    const upstream = yield* Upstream;
    return yield* upstream.text(requestSpec(url, o));
  },
  (effect, url: string, _o?: GetOptions) => Effect.catch(effect, (e) => failHinted(url, e)),
);

/** GET with the body left unread (streamed CSV, size-capped reads); it is released when the caller's scope closes. */
export const open = Effect.fn("overheid.open")(
  function* (spec: RequestSpec): Effect.fn.Return<HttpClientResponse.HttpClientResponse, OverheidHttpError, Upstream | Scope.Scope> {
    const upstream = yield* Upstream;
    return yield* upstream.request(spec);
  },
  (effect, spec) => Effect.catch(effect, (e) => failHinted(spec.url, e)),
);

/** `fetch` cached under (kind, url) for `ttl` seconds. Store trimmed values, not whole upstream documents. */
export const cachedFor = Effect.fn("overheid.cachedFor")(function* <A, E, R>(kind: string, url: string, ttl: number, fetch: Effect.Effect<A, E, R>, staleSeconds?: number, valid?: (value: A) => boolean): Effect.fn.Return<A, E | UpstreamError, R | Cache> {
  const cache = yield* Cache;
  return yield* cache.cached({ source: SOURCE, key: cacheKey(kind, url), ttlSeconds: ttl, ...(staleSeconds === undefined ? {} : { staleSeconds }), ...(valid ? { valid } : {}) }, fetch);
});

/** A value built from a stored copy that stood in for a failed fetch. Never stored, so never read back. */
type Answer<A> = A & { verouderd?: true };

/**
 * Run `fetch`, marking its value when anything inside it was answered stale; the stale notes go on to the caller.
 */
const markStale = Effect.fn("overheid.markStale")(function* <A extends object, E, R>(fetch: Effect.Effect<A, E, R>): Effect.fn.Return<Answer<A>, E, R> {
  const outer = yield* Effect.serviceOption(StaleNotes);
  const mine = yield* Ref.make<StaleNote[]>([]);
  const forward = Option.isNone(outer) ? Effect.void : Effect.flatMap(Ref.get(mine), (notes) => Ref.update(outer.value, (all) => [...all, ...notes]));
  const value = yield* fetch.pipe(Effect.provideService(StaleNotes, mine), Effect.ensuring(forward));
  return (yield* Ref.get(mine)).length ? { ...value, verouderd: true } : value;
});

/**
 * cachedFor for a value derived from other cached fetches: one built from stale data is answered but not stored, or
 * later calls would get it as fresh, without the note.
 */
export function cachedDerived<A extends object, E, R>(kind: string, url: string, ttl: number, fetch: Effect.Effect<A, E, R>, staleSeconds?: number): Effect.Effect<A, E | UpstreamError, R | Cache> {
  return cachedFor<Answer<A>, E, R>(kind, url, ttl, markStale(fetch), staleSeconds, (v) => !v.verouderd);
}

/** JSON with object keys sorted at every level: equal values give equal text (a cache key part). */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v,
  );
}

export interface Capped {
  text: string;
  bytes: number;
  truncated: boolean;
}

/**
 * Read at most `maxBytes` of a response body. Returns the decoded text and whether it was cut off; the rest of the
 * stream is cancelled, so an oversized answer is never buffered whole.
 */
export const readCapped = Effect.fn("overheid.readCapped")(function* (res: HttpClientResponse.HttpClientResponse, spec: RequestSpec, maxBytes: number): Effect.fn.Return<Capped, UpstreamError, Upstream> {
  const upstream = yield* Upstream;
  const chunks: Uint8Array[] = [];
  let size = 0;
  const scanned = yield* upstream.scan(res, { ...spec, maxBytes }, (chunk) => {
    chunks.push(chunk);
    size += chunk.byteLength;
    return false;
  });
  const all = Buffer.concat(chunks, size);
  const kept = scanned.over ? all.subarray(0, maxBytes) : all;
  // TextDecoder, not Buffer#toString: it drops a leading BOM; a multi-byte character cut at the limit becomes U+FFFD
  return { text: new TextDecoder("utf-8").decode(kept), bytes: kept.byteLength, truncated: scanned.over };
});
