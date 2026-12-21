/**
 * Rijksfinanciën open-data API (`https://www.rijksfinancien.nl/open-data/api/json`), keyless, CC0 (the API
 * documentation page: "Alle informatie op rijksfinancien.nl is hier te gebruiken onder de CC-0 licentie"). Probed
 * 2026-12-21: 50 requests per second, `Cache-Control: no-cache` and no validators, so every TTL here is ours.
 *
 * - `budgettaire_tabellen` (v1): `year` + `phase` required. A missing year answers 404 with body `[]`; an unknown
 *   phase is silently "no filter" (OWB and JV rows), so rows are filtered on `fase` again. Amounts are x € 1 000
 *   (the Gemeentefonds 2024 OWB sums to 42.9 bn against ~38.8 bn € in the instruments data).
 * - `v2/financiele_instrumenten` lists and drill-downs: whole euros. The year parameter is `jaar` (`year` is ignored),
 *   and a `limit` under 25 is ignored (25 rows come back). The answer echoes the year (`jaar` in lists, `year` in
 *   drill-downs); an answer for another year than asked is refused. An unknown year or name answers 200 with zero
 *   results.
 * - v1 `financiele_instrumenten?year[]=&receiver[]=` gives one receiver's split per instrument kind.
 *
 * Only reduced values are cached: budget rows without the columns we never show, and instrument rows with the names
 * of person-like ontvangers already removed (see privacy.ts).
 */
import { Effect } from "effect";
import type { Scope } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { UpstreamError, type SourceUnavailable } from "../../core/errors.ts";
import { parse } from "../../core/http/odata.ts";
import { Upstream, type RequestSpec } from "../../core/http/upstream.ts";
import { norm } from "../../lib/text.ts";
import { reduceBody, type BudgetRow, type Depth, type Fase } from "./budget-data.ts";
import { looksLikePerson } from "./privacy.ts";

export const SOURCE = "rijksfin";
export const BASE = "https://www.rijksfinancien.nl/open-data/api/json";
export const DAY_S = 86_400;
export const WEEK_S = 7 * DAY_S;
/** The API allows 50 requests per second; 10 is polite. */
const THROTTLE = { key: SOURCE, perSecond: 10 } as const;
/** A whole year of budget rows is ~2 MB in 0.4 s; the v1 receiver split can take longer. */
const SLOW_MS = 30_000;

export type RfError = UpstreamError | SourceUnavailable;

/** GET `url`: the parsed body, or null for a 404 (the API's "no such year, hoofdstuk or referrer"). */
export const fetchJson = Effect.fn("rijksfin.fetchJson")(
  function* (url: string, timeoutMs?: number): Effect.fn.Return<unknown, RfError, Upstream | Scope.Scope> {
    const up = yield* Upstream;
    const spec: RequestSpec = { source: SOURCE, url, throttle: THROTTLE, headers: { accept: "application/json" }, allowStatus: [404], ...(timeoutMs === undefined ? {} : { timeoutMs }) };
    const res = yield* up.request(spec);
    const body = yield* up.read(res, spec);
    if (res.status === 404) return null;
    return yield* parse<unknown>(body, url, SOURCE, res.status);
  },
  Effect.scoped,
);

// ── budget ──────────────────────────────────────────────────────────────────────────────────────────────────────

export function budgetUrl(jaar: number, fase: Fase, chapter: string | null): string {
  return `${BASE}/budgettaire_tabellen?year=${jaar}&phase=${fase}${chapter === null ? "" : `&chapter=${encodeURIComponent(chapter)}`}`;
}

const fetchBudget = Effect.fn("rijksfin.fetchBudget")(function* (jaar: number, fase: Fase, chapter: string | null): Effect.fn.Return<BudgetRow[] | null, RfError, Upstream> {
  const depth: Depth = chapter === null ? "artikel" : "regeling";
  const body = yield* fetchJson(budgetUrl(jaar, fase, chapter), SLOW_MS);
  return reduceBody(body, jaar, fase, depth);
});

/**
 * The reduced budget rows of one year and phase: with `chapter` (a code, upper case) the whole structure of that
 * hoofdstuk, without it a per-artikel summary of every hoofdstuk. Cached 7 days. null: no such table (an unpublished
 * phase, year or hoofdstuk); that is remembered for a day so a phase-less call for the current year (JV is published
 * the May after) does not refetch.
 */
export const budgetRows = Effect.fn("rijksfin.budgetRows")(function* (jaar: number, fase: Fase, chapter: string | null): Effect.fn.Return<BudgetRow[] | null, RfError, Upstream | Cache> {
  const cache = yield* Cache;
  const tag = `${jaar}:${fase}:${chapter ?? "*"}`;
  const gone = { source: SOURCE, key: `gone:${tag}`, ttlSeconds: DAY_S } as const;
  if ((yield* cache.peek<boolean>(gone)) !== undefined) return null;
  // null is never stored (valid), so it cannot replace the row that serves as the stale fallback
  const rows = yield* cache.cached({ source: SOURCE, key: `bt:${tag}`, ttlSeconds: WEEK_S, valid: (v: BudgetRow[] | null) => v !== null }, fetchBudget(jaar, fase, chapter));
  if (rows === null) yield* cache.cached(gone, Effect.succeed(true));
  return rows;
});

// ── instruments ─────────────────────────────────────────────────────────────────────────────────────────────────

export type Lijst = "ontvangers" | "regelingen" | "hoofdstukken" | "artikelen";
export type Soort = "ontvanger" | "regeling" | "hoofdstuk" | "artikel";

export type WindowRequest =
  | { kind: "list"; lijst: Lijst; jaar: number; search?: string | undefined; sort: string; limit: number }
  | { kind: "drill"; referrer: Soort; referrerId: string; type: Soort; jaar: number; sort: string; limit: number };

/** One answer row. `naam` and `bedrag` are null for an ontvanger whose name looks like a person's: nothing of it stays. */
export type WindowRow = { naam: string; bedrag: number } | { naam: null; bedrag: null };

export interface Window {
  /** null for a name search that hit a hidden ontvanger: the sum would show an amount for a name. */
  total: number | null;
  totalResults: number;
  rows: WindowRow[];
}

/** Part of every cache key of masked data. Raise it with each change of looksLikePerson, so rows masked by older rules are not served. */
const MASK_VERSION = 2;
const V2 = `${BASE}/v2/financiele_instrumenten`;

export function windowUrl(r: WindowRequest): string {
  const q = new URLSearchParams();
  if (r.kind === "drill") {
    q.set("referrer", r.referrer);
    q.set("referrer_id", r.referrerId);
    q.set("type", r.type);
  } else if (r.search !== undefined) q.set("search", r.search);
  q.set("jaar", String(r.jaar));
  q.set("sort", r.sort);
  q.set("limit", String(r.limit));
  // URLSearchParams writes a space as "+"; the API is safest with %20
  return `${r.kind === "list" ? `${V2}/${r.lijst}` : V2}?${q.toString().replace(/\+/g, "%20")}`;
}

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(o: Obj, ...keys: string[]): string {
  for (const k of keys) if (typeof o[k] === "string") return o[k] as string;
  return "";
}

function num(o: Obj, ...keys: string[]): number {
  for (const k of keys) if (typeof o[k] === "number") return o[k] as number;
  return 0;
}

function refused(url: string, message: string): UpstreamError {
  return new UpstreamError({ source: SOURCE, status: 200, message, url, reason: "refused" });
}

/** A drill-down on one ontvanger must be about the name that was checked: not another one, not a person-like one. */
function checkTitle(body: Obj, req: WindowRequest, url: string): void {
  if (req.kind !== "drill" || req.referrer !== "ontvanger" || body.title === null) return;
  const title = str(body, "title");
  if (norm(title) !== norm(req.referrerId) || looksLikePerson(title)) throw refused(url, "Rijksfinanciën answered for another ontvanger than asked");
}

/** The answer as a Window: rows of a person-like ontvanger lose their name and amount. null: unknown referrer (404). */
export function toWindow(body: unknown, req: WindowRequest, url: string): Window | null {
  if (body === null) return null;
  if (!isObj(body) || !Array.isArray(body.result)) throw refused(url, "unexpected answer from Rijksfinanciën");
  const echoed = req.kind === "list" ? body.jaar : body.year;
  // the API ignores unknown parameters; an answer for another year (or none) must not pass as this one
  if (echoed !== req.jaar) throw refused(url, `Rijksfinanciën answered for year ${String(echoed)} instead of ${req.jaar}`);
  checkTitle(body, req, url);
  const mask = req.kind === "list" ? req.lijst === "ontvangers" : req.type === "ontvanger";
  const rows: WindowRow[] = [];
  for (const item of body.result) {
    if (!isObj(item)) continue;
    const naam = str(item, "titel", "title", "id");
    rows.push(mask && looksLikePerson(naam) ? { naam: null, bedrag: null } : { naam, bedrag: num(item, "bedrag", "amount") });
  }
  const totalHidden = req.kind === "list" && req.search !== undefined && rows.some((r) => r.naam === null);
  return { total: totalHidden ? null : num(body, "total"), totalResults: num(body, "total_results"), rows };
}

const fetchWindow = Effect.fn("rijksfin.fetchWindow")(function* (req: WindowRequest): Effect.fn.Return<Window | null, RfError, Upstream> {
  const url = windowUrl(req);
  const body = yield* fetchJson(url);
  return yield* Effect.try({ try: () => toWindow(body, req, url), catch: (e) => e as UpstreamError });
});

/**
 * One v2 list or drill-down answer, cached 7 days (realisatie changes once a year). Masking happens inside the cached
 * fetch: no person-like ontvanger name is ever stored or returned. null (404) is not stored.
 */
export const instrumentsWindow = Effect.fn("rijksfin.window")(function* (req: WindowRequest): Effect.fn.Return<Window | null, RfError, Upstream | Cache> {
  const cache = yield* Cache;
  return yield* cache.cached({ source: SOURCE, key: `v2:m${MASK_VERSION}:${windowUrl(req).slice(V2.length)}`, ttlSeconds: WEEK_S, valid: (v: Window | null) => v !== null }, fetchWindow(req));
});

const fetchYears = Effect.fn("rijksfin.fetchYears")(function* (): Effect.fn.Return<number[], RfError, Upstream> {
  const url = `${V2}/available_years`;
  const body = yield* fetchJson(url);
  const years = isObj(body) ? Object.keys(body).map(Number).filter(Number.isInteger) : [];
  if (years.length === 0) return yield* Effect.fail(refused(url, "no available years from Rijksfinanciën"));
  return years.sort((a, b) => a - b);
});

/** The years with instrument data, ascending (cached a day). */
export const availableYears = Effect.fn("rijksfin.availableYears")(function* (): Effect.fn.Return<number[], RfError, Upstream | Cache> {
  const cache = yield* Cache;
  return yield* cache.cached({ source: SOURCE, key: "years", ttlSeconds: DAY_S }, fetchYears());
});

export interface InstrumentKind {
  instrument: string;
  bedrag: number;
}

const NO_INSTRUMENT = "(zonder instrument)";

export function receiverUrl(jaar: number, receiverId: string): string {
  return `${BASE}/financiele_instrumenten?year[]=${jaar}&receiver[]=${encodeURIComponent(receiverId)}`;
}

/** The `instrumenten` of a v1 answer for one year, biggest first: only the kind and the amount are kept. */
export function toKinds(body: unknown, jaar: number): InstrumentKind[] {
  const list = isObj(body) && Array.isArray(body.instrumenten) ? body.instrumenten : [];
  const kinds: InstrumentKind[] = [];
  for (const item of list) {
    if (!isObj(item) || !isObj(item.realisatie)) continue;
    const bedrag = item.realisatie[String(jaar)];
    if (typeof bedrag === "number") kinds.push({ instrument: str(item, "naam") || NO_INSTRUMENT, bedrag });
  }
  return kinds.sort((a, b) => b.bedrag - a.bedrag);
}

const fetchKinds = Effect.fn("rijksfin.fetchKinds")(function* (jaar: number, id: string): Effect.fn.Return<InstrumentKind[], RfError, Upstream> {
  const body = yield* fetchJson(receiverUrl(jaar, id), SLOW_MS);
  return toKinds(body, jaar);
});

/** One non-person ontvanger's split per instrument kind (v1 `receiver[]` is an exact, case-insensitive name), cached 7 days. */
export const receiverKinds = Effect.fn("rijksfin.receiverKinds")(function* (jaar: number, id: string): Effect.fn.Return<InstrumentKind[], RfError, Upstream | Cache> {
  const cache = yield* Cache;
  return yield* cache.cached({ source: SOURCE, key: `kinds:${jaar}:${id}`, ttlSeconds: WEEK_S }, fetchKinds(jaar, id));
});
