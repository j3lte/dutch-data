/**
 * Search: GET /uitspraken/zoeken → Atom feed. Each entry already carries court, date, case number and the
 * inhoudsindicatie (summary), so most questions need only this call (≤1000 hits per call; `max=0` = count only).
 *
 * Quirks (verified live): unknown params are ignored silently (there is no full-text search); an unknown creator URI
 * gives 0 hits, not an error; `from` is 0-based (the tech doc's example is off by one); `sort` orders by
 * modification date, not uitspraakdatum; deep offsets take 7–10 s.
 */
import { cached } from "../../cache.ts";
import { BASE, getXml, PAGE_MAX, SCAN_MAX, SEARCH_TTL, SOURCE } from "./client.ts";
import { isoDate } from "./dates.ts";
import { attr, elements, firstElement, firstText } from "./xml.ts";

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

/** One search call (cached 1 hour). max 0 → count only. */
export function search(z: Zoek, max: number, from = 0): Promise<Page> {
  const url = searchUrl(z, max, from);
  return cached(SOURCE, `search:${url.slice(BASE.length)}`, SEARCH_TTL, async () => parseFeed(await getXml(url)));
}

/** Number of ECLIs matching `z` (1 request, max=0). */
export async function count(z: Zoek): Promise<number> {
  return (await search(z, 0)).totaal;
}

export interface ScanResult {
  totaal: number;
  gescand: number;
  /** Offset for the next call, when more results exist. */
  volgende?: number;
  hits: Hit[];
  /** With a text filter: the absolute offset of each hit (hits are scattered), to resume after a cut-off output. */
  posities?: number[];
}

/**
 * Up to `limit` hits (≤ SCAN_MAX pages), optionally only those whose case number + summary match `re` (a phrase
 * alternation from phraseRegex, client-side: the service has no full-text search). With `re` the scan is sequential on purpose: it stops as soon as `limit`
 * matches are found. Without, the first page gives the total and the remaining pages (≤ 4) load in parallel.
 */
export async function searchMany(z: Zoek, limit: number, opt: { from?: number; re?: RegExp; pages?: number } = {}): Promise<ScanResult> {
  const pages = Math.min(opt.pages ?? SCAN_MAX, SCAN_MAX);
  const start = opt.from ?? 0;
  if (!opt.re) return listPages(z, limit, start, pages);
  let from = start;
  let totaal = Number.NaN;
  let gescand = 0;
  const hits: Hit[] = [];
  const posities: number[] = [];
  const re = opt.re;
  for (let i = 0; i < pages; i++) {
    const r = await search(z, PAGE_MAX, from);
    totaal = r.totaal;
    // examined entries only: when `limit` is reached mid-page, the next call resumes right after the last match
    let k = 0;
    while (k < r.hits.length && hits.length < limit) {
      const h = r.hits[k++] as Hit;
      if (re.test(`${h.zaaknummer ?? ""} ${h.samenvatting ?? ""}`)) {
        hits.push(h);
        posities.push(from + k - 1);
      }
    }
    gescand += k;
    from += k;
    if (hits.length >= limit || r.hits.length < PAGE_MAX || from >= totaal) break;
  }
  const out: ScanResult = { totaal, gescand, hits, posities };
  if (from < totaal) out.volgende = from;
  return out;
}

async function listPages(z: Zoek, limit: number, start: number, pages: number): Promise<ScanResult> {
  const firstSize = Math.min(PAGE_MAX, limit);
  const first = await search(z, firstSize, start);
  const totaal = first.totaal;
  const hits = first.hits;
  const end = Math.min(start + limit, totaal, start + pages * PAGE_MAX);
  if (first.hits.length === firstSize && start + firstSize < end) {
    const rest: Promise<Page>[] = [];
    for (let off = start + firstSize; off < end; off += PAGE_MAX) rest.push(search(z, Math.min(PAGE_MAX, end - off), off));
    for (const page of await Promise.all(rest)) for (const h of page.hits) hits.push(h);
  }
  const from = start + hits.length;
  const out: ScanResult = { totaal, gescand: hits.length, hits };
  if (from < totaal) out.volgende = from;
  return out;
}
