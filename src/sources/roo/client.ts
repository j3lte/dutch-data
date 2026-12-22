/**
 * The REST API of the Register van Overheidsorganisaties (api-organisaties.overheid.nl/v1, keyless). It is only ever
 * read: the one `up.text` call below passes no method, so every request is a GET. (The API also takes changes; this
 * source has no way to send them.)
 *
 * Every answer is cut down to the fields a tool shows before it is cached (see shape.ts): the register's answers can
 * name people, and none of that may reach a result or the disk. `domeinnaamregistraties` is never asked for.
 */
import { Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { withDeadline } from "../../core/deadline.ts";
import { UpstreamError, type SourceUnavailable } from "../../core/errors.ts";
import { Upstream } from "../../core/http/upstream.ts";
import { compactEvent, eventId, type ChangeEvent, type RawEvent } from "./events.ts";
import type { Org } from "./match.ts";
import { codeOf, ID_BASE, typeFromUri, uriOf } from "./model.ts";
import type { Version } from "./seed-format.ts";
import type { Owner } from "./personal.ts";
import * as shape from "./shape.ts";

export const SOURCE = "roo";
export const BASE = "https://api-organisaties.overheid.nl/v1";

export type RooError = UpstreamError | SourceUnavailable;
export type RooServices = Upstream | Cache;
export type RooFn<A> = Effect.fn.Return<A, RooError, RooServices>;

const DAY_S = 86_400;
const STALE_S = 7 * DAY_S;
const NOT_DATA = "Register van Overheidsorganisaties answered with a page (HTML) instead of data";

/** What `extra` gives when the request failed. */
export const FAILED = Symbol("roo: not fetched");
export type Failed = typeof FAILED;

/** The hard stop of an extra request; its attempts get this less the deadline margin, then a stored answer stands in. */
const EXTRA_S = 15;

/** A request the answer can do without: a failing or silent register gives `FAILED`, never an error. */
export function extra<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A | Failed, never, R> {
  return withDeadline("roo", EXTRA_S)(effect).pipe(Effect.catch(() => Effect.succeed(FAILED)));
}

function looksJson(body: string): boolean {
  const first = body.trimStart()[0];
  return first === "{" || first === "[";
}

/** A broken answer counts as an outage, so a stored one may stand in. */
function outage(url: string, message: string): UpstreamError {
  return new UpstreamError({ source: SOURCE, status: 503, message, url, reason: "status" });
}

const getJson = Effect.fn("roo.getJson")(function* (url: string): RooFn<unknown> {
  const up = yield* Upstream;
  // the change events have their own cutoff: their outage must not close the register's other parts
  const breakerKey = url.startsWith(`${BASE}/wijzigingsgebeurtenissen`) ? `${SOURCE}-events` : SOURCE;
  const body = yield* up.text({ source: SOURCE, url, throttle: { key: SOURCE, perSecond: 4 }, breakerKey, acceptBody: looksJson, acceptBodyMessage: NOT_DATA });
  return yield* Effect.try({ try: () => JSON.parse(body) as unknown, catch: () => outage(url, "Register van Overheidsorganisaties sent broken JSON") });
});

/** One cached request, its answer shaped. */
const read = Effect.fn("roo.read")(function* <R, A>(key: string, path: string, shaped: (raw: R) => A): RooFn<A> {
  const cache = yield* Cache;
  const fetch = Effect.map(getJson(`${BASE}${path}`), (raw) => shaped(raw as R));
  return yield* cache.cached({ source: SOURCE, key, ttlSeconds: DAY_S, staleSeconds: STALE_S }, fetch);
});

/** A list that is never empty in this register: an empty one is a fault, not an answer. */
const readList = Effect.fn("roo.readList")(function* <R, A>(key: string, path: string, shaped: (row: R) => A): RooFn<A[]> {
  const cache = yield* Cache;
  const url = `${BASE}${path}`;
  const fetch = getJson(url).pipe(
    Effect.flatMap((raw) => (Array.isArray(raw) && raw.length > 0 ? Effect.succeed((raw as R[]).map(shaped)) : Effect.fail(outage(url, `Register van Overheidsorganisaties returned an empty list for ${path}`)))),
  );
  return yield* cache.cached({ source: SOURCE, key, ttlSeconds: DAY_S, staleSeconds: STALE_S }, fetch);
});

function orNotFound<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A | undefined, E, R> {
  return effect.pipe(Effect.catchIf((e) => e instanceof UpstreamError && e.status === 404, () => Effect.succeed(undefined)));
}

interface Listed {
  uri: string;
  type: string;
  label: string;
}

export function listOrgs(): Effect.Effect<Org[], RooError, RooServices> {
  return readList("list", "/overheidsorganisaties", (o: Listed) => ({ code: codeOf(o.uri), type: typeFromUri(o.type), naam: o.label }));
}

/** Code → its classifications that are in force (Woo, WNT-instelling, …). One request for all, 0.8 MB. */
export const activeClasses = Effect.fn("roo.activeClasses")(function* (): RooFn<Map<string, string[]>> {
  const rows = yield* readList("active", "/overheidsorganisaties/classificaties?actief=true", (o: { uri: string; classificaties?: { type?: string }[] }) => [codeOf(o.uri), (o.classificaties ?? []).map((c) => c.type ?? "")] as const);
  return new Map(rows.map(([code, types]) => [code, [...types]]));
});

export function eventIds(): Effect.Effect<string[], RooError, RooServices> {
  return readList("events", "/wijzigingsgebeurtenissen", (e: { uri: string }) => eventId(e.uri));
}

export function event(id: string): Effect.Effect<ChangeEvent | undefined, RooError, RooServices> {
  return orNotFound(read(`event:${id}`, `/wijzigingsgebeurtenissen/${encodeURIComponent(ID_BASE + id)}`, (raw: RawEvent) => compactEvent(raw) ?? null)).pipe(Effect.map((e) => e ?? undefined));
}

const orgPath = (code: string) => `/overheidsorganisaties/${encodeURIComponent(uriOf(code))}`;

/** The state an organisation had before a change (`hv`: "hv_13185323"). */
export function version(code: string, hv: string): Effect.Effect<Version | undefined, RooError, RooServices> {
  const uri = uriOf(code);
  const path = `${orgPath(code)}/historische-versies/${encodeURIComponent(uri.slice(0, uri.lastIndexOf("/") + 1) + hv)}`;
  return orNotFound(read(`version:${hv}`, path, (v: { label: string; einddatumHV?: string }) => ({ code, naam: v.label, ...(v.einddatumHV === undefined ? {} : { tot: v.einddatumHV }) })));
}

export function detail(code: string): Effect.Effect<shape.Detail | undefined, RooError, RooServices> {
  const path = orgPath(code);
  const url = `${BASE}${path}`;
  const fetch = getJson(url).pipe(
    Effect.flatMap((raw) => {
      const record = raw as Parameters<typeof shape.detail>[0];
      return typeof record.uri === "string" ? Effect.succeed(shape.detail(record)) : Effect.fail(outage(url, `Register van Overheidsorganisaties returned an empty record for ${code}`));
    }),
  );
  return orNotFound(Cache.use((cache) => cache.cached({ source: SOURCE, key: `detail:${code}`, ttlSeconds: DAY_S, staleSeconds: STALE_S }, fetch)));
}

/** One sub-resource of an organisation; undefined when the register has none (404). */
function part<R, A>(code: string, name: string, shaped: (raw: R) => A): Effect.Effect<A | undefined, RooError, RooServices> {
  return orNotFound(read(`${name}:${code}`, `${orgPath(code)}/${name}`, shaped));
}

export const contact = (code: string, owner: Owner) => part(code, "contact", (raw: Parameters<typeof shape.contact>[0]) => shape.contact(raw, owner));
export const addresses = (code: string) => part(code, "adressen", shape.addresses);
export const description = (code: string) => part(code, "beschrijving", shape.description);
export const identifiers = (code: string) => part(code, "identificatie", shape.identifiers);
export const wooIndex = (code: string) => part(code, "woo", shape.woo);
export const arrangements = (code: string) => part(code, "gemeenschappelijke-regelingen", shape.arrangements);
export const classifications = (code: string) => part(code, "classificaties", shape.classifications);
export const domains = (code: string) => part(code, "domeinen", shape.domains);

export interface Identified {
  code: string;
  ids: shape.Identifiers;
}

/** The organisation with this KvK number, OIN or RSIN; the answer holds all its codes, so none is asked twice. */
export function identify(kind: string, value: string): Effect.Effect<Identified | undefined, RooError, RooServices> {
  type Raw = Parameters<typeof shape.identifiers>[0] & { uri?: string };
  const shaped = (raw: Raw) => (raw.uri === undefined ? null : { code: codeOf(raw.uri), ids: shape.identifiers(raw) });
  return orNotFound(read(`id:${kind}:${value}`, `/overheidsorganisaties/identificatie?${kind}=${value}`, shaped)).pipe(Effect.map((c) => c ?? undefined));
}

export interface DomainHit {
  domein: string;
  code: string;
  naam: string;
  /** The last day of the registration, when it has one. */
  tot?: string;
}

export function byDomain(host: string): Effect.Effect<DomainHit[], RooError, RooServices> {
  return read(`domain:${host}`, `/overheidsorganisaties/domein?domein=${encodeURIComponent(host)}`, (raw: { domein: string; eindDatum?: string; organisatie?: { uri?: string; label?: string } }[]) =>
    raw.flatMap((d) => (d.organisatie?.uri === undefined ? [] : [{ domein: d.domein.toLowerCase(), code: codeOf(d.organisatie.uri), naam: d.organisatie.label ?? "", ...(d.eindDatum === undefined ? {} : { tot: d.eindDatum }) }])),
  );
}
