/**
 * Search: GET /uitspraken/zoeken → Atom feed. Each entry already carries court, date, case number and the
 * inhoudsindicatie (summary), so most questions need only this call (≤1000 hits per call; `max=0` = count only).
 *
 * Quirks (verified live): unknown params are ignored silently (there is no full-text search); an unknown creator URI
 * gives 0 hits, not an error; `from` is 0-based (the tech doc's example is off by one); `sort` orders by
 * modification date, not uitspraakdatum; deep offsets take 7–10 s.
 */
import { Clock, Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { BASE, cachedFor, CLOSED_COUNT_TTL, CONCURRENCY, getXml, PAGE_MAX, SCAN_MAX, SEARCH_TTL, type RechtspraakError } from "./client.ts";
import { dayAt } from "../../lib/dates.ts";
import { isoDate } from "./dates.ts";
import { attr, elements, firstElement, firstText } from "../../lib/xml-scan.ts";

export interface Zoek {
  /** Court URIs (OR). */
  instanties?: string[];
  /** Legal area URIs (OR; a main area includes its sub-areas). */
  rechtsgebieden?: string[];
  type?: "Uitspraak" | "Conclusie";
  /** Uitspraakdatum, inclusive. */
  datum?: [string, string];
  /** Modified since [from] or within [from, to]. */
  gewijzigd?: [string] | [string, string];
  /** return=DOC: only ECLIs with text on rechtspraak.nl. */
  alleenDoc?: boolean;
  /** replaces=<LJN>. */
  ljn?: string;
  sort?: "ASC" | "DESC";
}

export interface Hit {
  ecli: string;
  instantie: string | null;
  datum: string | null;
  zaaknummer: string | null;
  /** Inhoudsindicatie; null when the feed has "-" (older rulings). */
  samenvatting: string | null;
  gewijzigd: string;
  url: string | null;
  /** "doc" = text withdrawn, "ecli" = ECLI wrongly issued/replaced (treat as deleted). Only on deleted entries. */
  verwijderd?: string;
}

export interface Page {
  totaal: number;
  hits: Hit[];
}

export function searchUrl(z: Zoek, max: number, from = 0): string {
  const p: string[] = [];
  function add(k: string, v: string): void {
    p.push(`${k}=${encodeURIComponent(v)}`);
  }
  for (const u of z.instanties ?? []) add("creator", u);
  for (const u of z.rechtsgebieden ?? []) add("subject", u);
  if (z.type) add("type", z.type);
  if (z.datum) {
    add("date", z.datum[0]);
    add("date", z.datum[1]);
  }
  if (z.gewijzigd) for (const d of z.gewijzigd) add("modified", d);
  if (z.alleenDoc) add("return", "DOC");
  if (z.ljn) add("replaces", z.ljn);
  if (z.sort) add("sort", z.sort);
  add("max", String(Math.min(max, PAGE_MAX)));
  if (from) add("from", String(from));
  return `${BASE}/uitspraken/zoeken?${p.join("&")}`;
}

/** "ECLI:NL:RBAMS:2026:1, Rechtbank Amsterdam, 30-10-2026, 12353171 KK EXPL 26-523" → court, ISO date, case numbers. */
export function splitTitle(ecli: string, title: string): { instantie: string | null; datum: string | null; zaaknummer: string | null } {
  const parts = title.split(", ");
  if (parts[0] === ecli) parts.shift();
  const [inst, d, ...zaak] = parts;
  return { instantie: inst || null, datum: d ? isoDate(d) : null, zaaknummer: zaak.join(", ") || null };
}

const TOTAL = /(\d+)\s*$/;

export function parseFeed(xml: string): Page {
  const sub = firstText(xml, "subtitle") ?? "";
  const totaal = Number(TOTAL.exec(sub)?.[1] ?? Number.NaN);
  const hits: Hit[] = [];
  for (const { open, inner } of elements(xml, "entry")) {
    const ecli = firstText(inner, "id") ?? "";
    const sum = firstText(inner, "summary");
    const link = firstElement(inner, "link");
    const h: Hit = {
      ecli,
      ...splitTitle(ecli, firstText(inner, "title") ?? ""),
      samenvatting: sum && sum !== "-" ? sum : null,
      gewijzigd: firstText(inner, "updated") ?? "",
      url: (link && attr(link.open, "href")) ?? null,
    };
    const del = attr(open, "deleted");
    if (del) h.verwijderd = del;
    hits.push(h);
  }
  return { totaal, hits };
}

/** One search call (cached 1 hour unless `ttl` says otherwise). max 0 → count only. */
export function search(z: Zoek, max: number, from = 0, ttl = SEARCH_TTL): Effect.Effect<Page, RechtspraakError, Upstream | Cache> {
  const url = searchUrl(z, max, from);
  return cachedFor(`search:${url.slice(BASE.length)}`, ttl, Effect.map(getXml(url), parseFeed));
}

/**
 * True when `z` selects only rulings decided in a period that ended before the current year began (`today` is the
 * Europe/Amsterdam day, YYYY-MM-DD): its count no longer moves, bar late publications. No date range, a range that
 * reaches into this year, and a `gewijzigd` (modified) filter, which moves with every edit, are not closed.
 */
export function closedPeriod(z: Zoek, today: string): boolean {
  return z.datum !== undefined && !z.gewijzigd && z.datum[1] < `${today.slice(0, 4)}-01-01`;
}

/**
 * The aligned page that holds offset `at`: always `max=PAGE_MAX` from a multiple of PAGE_MAX, so one result window has
 * one cache key whatever limit or offset the caller used. Callers slice locally (`at - base`). A small first request
 * downloads 1 000 entries (~0.56 s, ~580 KB live) where 30 were asked (~0.17 s, ~60 KB); the follow-up reuses it.
 */
function alignedPage(z: Zoek, at: number): Effect.Effect<{ base: number; page: Page }, RechtspraakError, Upstream | Cache> {
  const base = at - (at % PAGE_MAX);
  return Effect.map(search(z, PAGE_MAX, base), (page) => ({ base, page }));
}

/** Number of ECLIs matching `z` (1 request, max=0): cached 24 hours for a closed period, else 1 hour. */
export const count = Effect.fn("rechtspraak.count")(function* (z: Zoek): Effect.fn.Return<number, RechtspraakError, Upstream | Cache> {
  const today = dayAt(yield* Clock.currentTimeMillis);
  return (yield* search(z, 0, 0, closedPeriod(z, today) ? CLOSED_COUNT_TTL : SEARCH_TTL)).totaal;
});

export interface ScanResult {
  totaal: number;
  gescand: number;
  /** Offset for the next call, when more results exist. */
  volgende?: number;
  hits: Hit[];
  /** With a text filter: the absolute offset of each hit (hits are scattered), to resume after a cut-off output. */
  posities?: number[];
}

/** Where a filtered scan stands. */
interface Scan {
  from: number;
  totaal: number;
  gescand: number;
  hits: Hit[];
  posities: number[];
}

/**
 * Take the matches of the entries `r.hits[skip..skip+room)` of one aligned page until `limit`; true when the scan is
 * done. `room` is what is left of the scan budget (pages × PAGE_MAX entries from the start offset).
 */
function scanPage(s: Scan, r: Page, skip: number, room: number, re: RegExp, limit: number): boolean {
  s.totaal = r.totaal;
  // examined entries only: when `limit` is reached mid-page, the next call resumes right after the last match
  const stop = Math.min(r.hits.length, skip + room);
  let k = skip;
  while (k < stop && s.hits.length < limit) {
    const h = r.hits[k++] as Hit;
    if (re.test(`${h.zaaknummer ?? ""} ${h.samenvatting ?? ""}`)) {
      s.hits.push(h);
      s.posities.push(s.from + (k - 1 - skip));
    }
  }
  s.gescand += k - skip;
  s.from += k - skip;
  return s.hits.length >= limit || r.hits.length < PAGE_MAX || s.from >= s.totaal;
}

/**
 * Up to `limit` hits (≤ SCAN_MAX pages), optionally only those whose case number + summary match `re` (a phrase
 * alternation from phraseRegex, client-side: the service has no full-text search). With `re` the scan is sequential on purpose: it stops as soon as `limit`
 * matches are found. Without, the first page gives the total and the remaining pages (≤ 5 from an unaligned offset) load in parallel.
 */
export const searchMany = Effect.fn("rechtspraak.searchMany")(function* (z: Zoek, limit: number, opt: { from?: number; re?: RegExp; pages?: number } = {}): Effect.fn.Return<ScanResult, RechtspraakError, Upstream | Cache> {
  const pages = Math.min(opt.pages ?? SCAN_MAX, SCAN_MAX);
  const start = opt.from ?? 0;
  const re = opt.re;
  if (!re) return yield* listPages(z, limit, start, pages);
  const s: Scan = { from: start, totaal: Number.NaN, gescand: 0, hits: [], posities: [] };
  const budget = pages * PAGE_MAX;
  while (s.gescand < budget) {
    const { base, page } = yield* alignedPage(z, s.from);
    if (scanPage(s, page, s.from - base, budget - s.gescand, re, limit)) break;
  }
  const out: ScanResult = { totaal: s.totaal, gescand: s.gescand, hits: s.hits, posities: s.posities };
  if (s.from < s.totaal) out.volgende = s.from;
  return out;
});

const listPages = Effect.fn("rechtspraak.listPages")(function* (z: Zoek, limit: number, start: number, pages: number): Effect.fn.Return<ScanResult, RechtspraakError, Upstream | Cache> {
  const first = yield* alignedPage(z, start);
  const totaal = first.page.totaal;
  const end = Math.min(start + limit, totaal, start + pages * PAGE_MAX);
  const hits = first.page.hits.slice(start - first.base, end - first.base);
  if (first.page.hits.length === PAGE_MAX && first.base + PAGE_MAX < end) {
    const bases: number[] = [];
    for (let b = first.base + PAGE_MAX; b < end; b += PAGE_MAX) bases.push(b);
    const rest = yield* Effect.forEach(bases, (b) => search(z, PAGE_MAX, b), { concurrency: CONCURRENCY });
    rest.forEach((page, i) => {
      const b = bases[i] as number;
      for (const h of page.hits.slice(0, end - b)) hits.push(h);
    });
  }
  const from = start + hits.length;
  const out: ScanResult = { totaal, gescand: hits.length, hits };
  if (from < totaal) out.volgende = from;
  return out;
});
