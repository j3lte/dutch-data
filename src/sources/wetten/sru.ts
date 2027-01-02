/**
 * BWB SRU search (zoekservice.overheid.nl) and record parsing.
 *
 * Quirks: free text is refused ("Unsupported index"), so every term is bound to an index; a refusal arrives as a
 * `<diagnostics>` body, not as an HTTP error. Records carry no `afkorting` or `citeertitel` (the `afkorting` index is
 * searchable but not returned): both stay undefined here. the local index fills them from the toestand when cheap;
 * otherwise aliases plus a live `overheidbwb.afkorting=` lookup cover abbreviations.
 */
import { Clock, Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { inputError, type SourceUnavailable, ToolInputError, UpstreamError } from "../../core/errors.ts";
import { lacking } from "../../core/http/count.ts";
import { Upstream } from "../../core/http/upstream.ts";
import { isDay } from "../../lib/dates.ts";
import { elements, firstText, text } from "../../lib/xml-scan.ts";
import { norm } from "../../lib/text.ts";
import type { BwbVersion } from "./types.ts";

export const SOURCE = "wetten";
export const SRU = "https://zoekservice.overheid.nl/sru/Search";
const DAY_S = 86_400;
const OPEN_END = "9999-12-31";
const PAGE_MAX = 1000;
/**
 * Records fetched for a title search. Live evidence (2026-12-18, "burgerlijk wetboek"): `any` is OR (459 hits), while
 * `all`, `=` and `adj` all mean "every word" (239 hits); there is no exact-phrase title operator. So the query uses
 * `all` and the window covers the whole typical result set (a 1000-record page is ~3 MB; 300 is ~750 KB), so the
 * exact-title promotion in `pick` sees every candidate.
 */
const TITLE_WINDOW = 300;
/** The service documents no limit; stay polite. */
export const THROTTLE = { key: SOURCE, perSecond: 5 } as const;

export function sruUrl(cql: string, start: number, max: number): string {
  const p = new URLSearchParams({
    "x-connection": "BWB",
    operation: "searchRetrieve",
    version: "1.2",
    startRecord: String(start),
    maximumRecords: String(max),
    query: cql,
  });
  return `${SRU}?${p.toString().replaceAll("+", "%20")}`;
}

/** A CQL phrase: always quoted, `\` and `"` escaped. */
export function cqlEscape(term: string): string {
  return `"${term.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function values(xml: string, tag: string): string[] {
  return elements(xml, tag).map((e) => text(e.inner)).filter(Boolean);
}

function parseRecord(xml: string): BwbVersion | undefined {
  const bwbId = firstText(xml, "dcterms:identifier");
  const xmlUrl = firstText(xml, "overheidbwb:locatie_toestand");
  if (!bwbId || !xmlUrl) return undefined;
  const tot = firstText(xml, "overheidbwb:geldigheidsperiode_einddatum");
  const v: BwbVersion = {
    bwbId,
    titel: firstText(xml, "dcterms:title") ?? bwbId,
    type: firstText(xml, "dcterms:type") ?? "",
    rechtsgebied: values(xml, "overheidbwb:rechtsgebied"),
    overheidsdomein: values(xml, "overheidbwb:overheidsdomein"),
    geldigVanaf: firstText(xml, "overheidbwb:geldigheidsperiode_startdatum") ?? "",
    geldigTot: !tot || tot === OPEN_END ? null : tot,
    zichtVanaf: firstText(xml, "overheidbwb:zichtperiode_startdatum") ?? "",
    toestandUri: firstText(xml, "overheidbwb:toestand") ?? "",
    xmlUrl,
    modified: firstText(xml, "dcterms:modified") ?? "",
  };
  const authority = firstText(xml, "overheid:authority");
  if (authority) v.authority = authority;
  return v;
}

/** How many records an answer counts: the service sends a 0 as well. NaN when it says nothing (see `refusal`). */
function numberOfRecords(xml: string): number {
  return Number(firstText(xml, "numberOfRecords") || Number.NaN);
}

export function parseRecords(xml: string): { total: number; next?: number; versions: BwbVersion[] } {
  const total = numberOfRecords(xml);
  const nextRaw = firstText(xml, "nextRecordPosition");
  const versions: BwbVersion[] = [];
  for (const r of elements(xml, "record")) {
    const v = parseRecord(r.inner);
    if (v) versions.push(v);
  }
  const out: { total: number; next?: number; versions: BwbVersion[] } = { total, versions };
  if (nextRaw) out.next = Number(nextRaw);
  return out;
}

/** Why a body is no answer: a diagnostic, something else than SRU (an HTML error page), or a result without its count. */
export function refusal(url: string, body: string): UpstreamError | undefined {
  const diag = sruDiagnostic(body);
  if (diag || !body.includes("<searchRetrieveResponse")) {
    const message = diag ? `SRU weigert de zoekopdracht: ${diag}` : "Geen SRU-antwoord van de zoekservice";
    return new UpstreamError({ source: SOURCE, status: 200, message, url, reason: "status" });
  }
  return Number.isFinite(numberOfRecords(body)) ? undefined : lacking("no count", url, SOURCE);
}

/** A body that may be stored. */
export function isSruBody(xml: string): boolean {
  return refusal(SRU, xml) === undefined;
}

/** The message of an SRU `<diagnostics>` body ("Unsupported index (cql.serverChoice)"), if the body is one. */
export function sruDiagnostic(xml: string): string | undefined {
  if (!xml.includes("<diagnostics")) return undefined;
  const msg = firstText(xml, "message") ?? "SRU diagnostic";
  const details = firstText(xml, "details");
  return details ? `${msg} (${details})` : msg;
}

export interface LiveQuery {
  query?: string;
  afkorting?: string;
  bwbId?: string;
  type?: string;
  rechtsgebied?: string;
  peildatum: string;
  /** Ask for the version as it was seen on this day: without it the newest correction answers. */
  zichtdatum?: string;
  max: number;
}

function clauses(q: LiveQuery): string[] {
  const c: string[] = [];
  if (q.query) c.push(`overheidbwb.titel all ${cqlEscape(q.query)}`);
  if (q.afkorting) c.push(`overheidbwb.afkorting=${cqlEscape(q.afkorting)}`);
  if (q.bwbId) c.push(`dcterms.identifier=${cqlEscape(q.bwbId)}`);
  if (q.type) c.push(`dcterms.type=${cqlEscape(q.type)}`);
  if (q.rechtsgebied) c.push(`overheidbwb.rechtsgebied=${cqlEscape(q.rechtsgebied)}`);
  c.push(`overheidbwb.geldigheidsdatum=${q.peildatum}`);
  if (q.zichtdatum) c.push(`overheidbwb.zichtdatum=${q.zichtdatum}`);
  return c;
}

/** One row per bwbId (the version with the latest zichtVanaf), exact title match first, stable otherwise. */
function pick(versions: BwbVersion[], query: string | undefined): BwbVersion[] {
  const byId = new Map<string, BwbVersion>();
  for (const v of versions) {
    const old = byId.get(v.bwbId);
    if (!old || v.zichtVanaf > old.zichtVanaf) byId.set(v.bwbId, v);
  }
  const rows = [...byId.values()];
  if (query) {
    const want = norm(query);
    const exact = rows.filter((v) => norm(v.titel) === want);
    const rest = rows.filter((v) => norm(v.titel) !== want);
    return [...exact, ...rest];
  }
  return rows;
}

export interface LiveFound {
  versions: BwbVersion[];
  /** Regelingen that match, when every record was fetched; with more records than the window it is unknown. */
  totaal?: number;
}

/** Both days are spliced into CQL unquoted: only a real YYYY-MM-DD may pass. */
function badDay(q: LiveQuery): ToolInputError | undefined {
  if (!isDay(q.peildatum)) return inputError(`Ongeldige peildatum: ${q.peildatum}`, "Gebruik YYYY-MM-DD, bijvoorbeeld 2026-12-18.");
  if (q.zichtdatum !== undefined && !isDay(q.zichtdatum)) return inputError(`Ongeldige zichtdatum: ${q.zichtdatum}`, "Gebruik YYYY-MM-DD, bijvoorbeeld 2026-12-18.");
  return undefined;
}

function queryUrl(q: LiveQuery, window: number): string {
  return sruUrl(clauses(q).join(" and "), 1, Math.min(PAGE_MAX, window));
}

function sruRequest(url: string) {
  return { source: SOURCE, url, throttle: THROTTLE, headers: { accept: "application/xml" } };
}

export const liveFind = Effect.fn("wetten.liveFind")(function* (q: LiveQuery): Effect.fn.Return<LiveFound, UpstreamError | SourceUnavailable | ToolInputError, Upstream | Cache> {
  const bad = badDay(q);
  if (bad) return yield* bad;
  const upstream = yield* Upstream;
  // versions of one id collapse to one row, so ask for more records than rows wanted
  const window = q.query ? TITLE_WINDOW : Math.max(q.max * 3, 20);
  const url = queryUrl(q, window);
  // a refused body is never served from the cache
  const body = yield* upstream.text({ ...sruRequest(url), cache: { key: `sru:${url}`, ttlSeconds: DAY_S, valid: isSruBody } });
  const refused = refusal(url, body);
  if (refused) return yield* refused;
  const parsed = parseRecords(body);
  const found = pick(parsed.versions, q.query);
  const versions = found.slice(0, q.max);
  return parsed.next === undefined && parsed.total <= window ? { versions, totaal: found.length } : { versions };
});

export const liveSearch = Effect.fn("wetten.liveSearch")(function* (q: LiveQuery) {
  return (yield* liveFind(q)).versions;
});

/** Which version is in force changes rarely within a day; 6 h keeps a same-day change from hiding for long. */
export const VERSION_TTL_S = 6 * 3600;

export interface CheckedVersion {
  /** Undefined: the SRU knows no version for the date. */
  version?: BwbVersion;
  /** When the SRU answered (epoch ms). */
  checkedAt: number;
}

const fetchVersion = Effect.fn("wetten.fetchVersion")(function* (url: string): Effect.fn.Return<CheckedVersion, UpstreamError | SourceUnavailable, Upstream> {
  const body = yield* (yield* Upstream).text(sruRequest(url));
  // read once the answer is in: before the request, throttle waits and retries would make the check look older
  const checkedAt = yield* Clock.currentTimeMillis;
  const refused = refusal(url, body);
  if (refused) return yield* refused;
  const version = pick(parseRecords(body).versions, undefined)[0];
  return version ? { version, checkedAt } : { checkedAt };
});

/**
 * The version of `bwbId` in force on `peildatum`, as seen on `zichtdatum` (default: now), from one live SRU request
 * cached 6 h. Every caller goes through here: the request has one cache key, so a longer TTL anywhere would serve an
 * older version to all. The moment of the answer is kept inside the cached value, so a cache hit, a shared request and
 * the stale fallback all give the true time.
 */
export const liveVersion = Effect.fn("wetten.liveVersion")(function* (bwbId: string, peildatum: string, zichtdatum?: string): Effect.fn.Return<CheckedVersion, UpstreamError | SourceUnavailable | ToolInputError, Upstream | Cache> {
  const q: LiveQuery = { bwbId, peildatum, max: 1, ...(zichtdatum === undefined ? {} : { zichtdatum }) };
  const bad = badDay(q);
  if (bad) return yield* bad;
  const url = queryUrl(q, 20);
  return yield* (yield* Cache).cached({ source: SOURCE, key: `version:${url}`, ttlSeconds: VERSION_TTL_S }, fetchVersion(url));
});

/**
 * One row per regeling, in the place of its first. The index can hold two versions valid on one day around a change:
 * the one that started last is in force, and the row's link is fixed to the version given here.
 */
export function uniqueRegelingen(vs: readonly BwbVersion[]): BwbVersion[] {
  const byId = new Map<string, BwbVersion>();
  for (const v of vs) {
    const first = byId.get(v.bwbId);
    if (!first || v.geldigVanaf > first.geldigVanaf) byId.set(v.bwbId, v);
  }
  return [...byId.values()];
}
