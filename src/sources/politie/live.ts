/**
 * api.politie.nl (public, no key in practice; the docs say v5 needs `x-api-key` — a 403 would mean that changed):
 * opsporingsberichten (gezocht), vermiste personen, one case, news, wijkagenten, politiebureaus, urgent message.
 *
 * Pitfalls (verified 2026-12-15): `radius` must be 0.5, 2.0, 5.0, 10.0 or 25.0 — any other value is silently ignored
 * (→ the whole country); `query` on v5 gezocht/vermist is ignored (filter client-side); `maxnumberofitems` > 25 or an
 * offset that isn't a multiple of it → HTTP 400; v4 gezocht/vermist and v4/nieuws/lokaal are dead (500/204).
 */
import { Effect } from "effect";
import { fromPure, inputError } from "../../core/errors.ts";
import { LIVE_TTL, PAPI, PERSON_STALE_S, SLOW_TTL, papi, type Params, type Pol, type PolFn } from "./client.ts";
import { locate } from "./pdok.ts";
import type { Loc } from "../shared/pdok.ts";
import { inPoly, km, type Geometry } from "../../lib/geo.ts";
import { norm } from "../../lib/text.ts";
import { cut, strip } from "./text.ts";

/** Only these radii are honoured; any other value is silently ignored (→ whole country). */
export const RADII = [0.5, 2, 5, 10, 25] as const;
/** api.politie.nl page size maximum. */
const PAGE = 25;
/** Pages fetched in parallel while scanning (offsets are known up front). */
const BATCH = 4;
/** Items scanned for a client-side text/open filter. */
const SCAN = 200;

/** Snap a radius up to an allowed value (default 5 km). */
export function radius(kmIn?: number): string {
  const v = kmIn ?? 5;
  return (RADII.find((r) => r >= v) ?? 25).toFixed(1);
}

export const WANTED_TYPES = ["opsporingsbericht", "getuigenoproep", "nationale-opsporingslijst", "eigenaar-gezocht"] as const;
export const MISSING_TYPES = ["vermiste-kinderen", "vermiste-volwassenen", "ongeidentificeerde-personen"] as const;

interface Near {
  loc?: Loc;
  p: Params;
}

function near(bij?: string, straalKm?: number): Pol<Near> {
  if (!bij?.trim()) return Effect.succeed({ p: {} });
  return Effect.map(locate(bij), (loc) => ({ loc, p: { lat: loc.lat, lon: loc.lon, radius: radius(straalKm) } }));
}

interface CaseDoc {
  uuid: string;
  gezochtType?: string;
  titel?: string;
  delictSoort?: string;
  plaats?: string;
  datum?: string;
  laatsteUpdate?: string;
  opgelost?: string;
  introductie?: string;
  url?: string;
}

interface CasePage {
  iterator: { total?: number; last?: boolean };
  documenten: CaseDoc[];
}

export interface CasesInput {
  type?: string | undefined;
  near?: string | undefined;
  radiusKm?: number | undefined;
  search?: string | undefined;
  openOnly?: boolean | undefined;
  top: number;
}

/** Where a search was centred, onto an output object. */
function addNear(out: Record<string, unknown>, loc: Loc | undefined, p: Params): void {
  if (!loc) return;
  out.bij = loc.naam;
  if (loc.benadering) out.benadering = true;
  out.straalKm = Number(p.radius);
}

/** Client-side filter: `zoek` (normalised) in the text fields, and unsolved cases only. */
interface CaseFilter {
  zoek: string | undefined;
  openOnly: boolean;
}

export function matchesCase(d: CaseDoc, f: CaseFilter): boolean {
  if (f.openOnly && d.opgelost === "true") return false;
  return !f.zoek || norm([d.titel, d.introductie, d.delictSoort, d.plaats].join(" ")).includes(f.zoek);
}

function caseItem(d: CaseDoc): Record<string, unknown> {
  return {
    uuid: d.uuid,
    type: d.gezochtType ?? null,
    titel: d.titel ?? null,
    delict: d.delictSoort ?? null,
    plaats: d.plaats ?? null,
    datum: d.datum ?? null,
    bijgewerkt: d.laatsteUpdate ?? null,
    opgelost: d.opgelost === "true",
    intro: cut(d.introductie),
    url: d.url ?? null,
  };
}

interface Scan {
  items: Record<string, unknown>[];
  total: number | undefined;
  scanned: number;
  /** A 204 or the last page: nothing more to fetch. */
  done: boolean;
}

/** The next batch of page offsets: at most BATCH pages, below maxScan and below the total once it is known. */
export function pageOffsets(offset: number, maxScan: number, total: number | undefined): number[] {
  const offsets: number[] = [];
  for (let k = offset; k < offset + PAGE * BATCH && k < maxScan && (total === undefined || k < total); k += PAGE) offsets.push(k);
  return offsets;
}

function addPage(s: Scan, j: CasePage, f: CaseFilter): void {
  s.total = j.iterator.total ?? s.total;
  for (const d of j.documenten) {
    s.scanned++;
    if (matchesCase(d, f)) s.items.push(caseItem(d));
  }
}

/** Take a batch's pages in order, up to a 204 or the last page. */
function addPages(s: Scan, pages: readonly (CasePage | null)[], f: CaseFilter): void {
  for (const j of pages) {
    if (!j) {
      s.done = true;
      return;
    }
    addPage(s, j, f);
    if (j.iterator.last) {
      s.done = true;
      return;
    }
  }
}

/** What to page through: the endpoint, its server-side params, the type filter and how far to go. */
interface ScanSpec {
  kind: "gezocht" | "vermist";
  p: Params;
  type: string | undefined;
  top: number;
  maxScan: number;
}

/** Page through gezocht/vermist in parallel batches until `top` items match or `maxScan` items are scanned. */
const scanCases = Effect.fn("politie.scanCases")(function* (x: ScanSpec, f: CaseFilter): PolFn<Scan> {
  const s: Scan = { items: [], total: undefined, scanned: 0, done: false };
  for (let offset = 0; !s.done && s.items.length < x.top && offset < x.maxScan; offset += PAGE * BATCH) {
    const offsets = pageOffsets(offset, x.maxScan, s.total);
    if (!offsets.length) break;
    const pages = yield* Effect.forEach(
      offsets,
      (off) => papi<CasePage>(`v5/${x.kind}`, { ...x.p, types: x.type, maxnumberofitems: PAGE, offset: off }, { rows: "documenten", ttl: LIVE_TTL, staleSeconds: PERSON_STALE_S }),
      { concurrency: BATCH },
    );
    addPages(s, pages, f);
  }
  return s;
});

/** gezocht / vermist (v5): 25 per page; `search` and `openOnly` filter client-side over the first 200 items. */
export const cases = Effect.fn("politie.cases")(function* (kind: "gezocht" | "vermist", o: CasesInput): PolFn<Record<string, unknown>> {
  const { loc, p } = yield* near(o.near, o.radiusKm);
  const f: CaseFilter = { zoek: o.search?.trim() ? norm(o.search) : undefined, openOnly: !!o.openOnly };
  const filtering = !!f.zoek || f.openOnly;
  const s = yield* scanCases({ kind, p, type: o.type, top: o.top, maxScan: filtering ? Math.max(o.top, SCAN) : o.top }, f);
  return casesResult({ kind, loc, p, filtering, top: o.top }, s);
});

function casesResult(x: { kind: string; loc: Loc | undefined; p: Params; filtering: boolean; top: number }, s: Scan): Record<string, unknown> {
  const { kind, loc, p, filtering } = x;
  const shown = s.items.slice(0, x.top);
  const out: Record<string, unknown> = { bron: `${PAPI}/v5/${kind}` };
  addNear(out, loc, p);
  // nothing found is a 204 without a total: 0. Cases without their total: not known
  out.totaal = s.total ?? (s.scanned ? null : 0);
  out.getoond = shown.length;
  if (filtering) out.gescand = s.scanned;
  out.items = shown;
  return out;
}

type Doc = Record<string, unknown>;

/** Fields left out of the copied fields: rebuilt below (signalementen without images, content blokken as tekst). */
const REBUILT = new Set(["content blokken", "signalementen"]);

/** Unpublished field values: empty, null, "false" or an empty list. */
export function isBlank(v: unknown): boolean {
  return v === "" || v === null || v === undefined || v === "false" || (Array.isArray(v) && !v.length);
}

/** The case document: the first of `documenten`, or the answer itself. */
function caseDocument(d: Doc): Doc {
  const docs = d.documenten;
  return (Array.isArray(docs) && docs[0] && typeof docs[0] === "object" ? docs[0] : d) as Doc;
}

function publishedFields(doc: Doc): Doc {
  const out: Doc = {};
  for (const k in doc) {
    if (REBUILT.has(k)) continue;
    const v = doc[k];
    if (!isBlank(v)) out[k] = v;
  }
  return out;
}

function withoutImage(x: unknown): Doc {
  const s: Doc = {};
  if (x && typeof x === "object") for (const [k, v] of Object.entries(x as Doc)) if (k !== "afbeelding") s[k] = v;
  return s;
}

/** The content blocks' text without HTML, blocks separated by a blank line; null when there is none. */
function contentText(field: unknown): string | null {
  const cb = (field as { "content blokken"?: { tekst?: string }[] } | undefined)?.["content blokken"];
  const parts: string[] = [];
  for (const b of cb ?? []) {
    const t = strip(b.tekst);
    if (t) parts.push(t);
  }
  return parts.length ? parts.join("\n\n") : null;
}

/** One case (gezocht or vermist) by uuid: all published fields, signalementen without images, the full text. */
export const zaak = Effect.fn("politie.zaak")(function* (uuid: string): PolFn<Record<string, unknown>> {
  // a uuid is either kind; try gezocht first (most cases), then vermist
  const o = { ttl: SLOW_TTL, missingOk: true, staleSeconds: PERSON_STALE_S };
  const d = (yield* papi<Doc>("v5/gezocht-zaak", { uid: uuid }, o)) ?? (yield* papi<Doc>("v5/vermist-zaak", { uid: uuid }, o));
  if (!d) return yield* inputError(`no case ${uuid}`, "Take the uuid from politie_wanted or politie_missing.");
  return caseOut(d);
});

function caseOut(d: Doc): Record<string, unknown> {
  const doc = caseDocument(d);
  const out = publishedFields(doc);
  const sig = doc.signalementen;
  out.signalementen = Array.isArray(sig) ? sig.map(withoutImage) : [];
  out.tekst = contentText(doc["content blokken"]);
  return out;
}

interface NewsItem {
  publicatiedatum?: string;
  titel?: string;
  gebied?: string;
  introductie?: string;
  url?: string;
  locaties?: { latitude: number; longitude: number }[];
}

export interface NewsInput {
  query?: string | undefined;
  near?: string | undefined;
  radiusKm?: number | undefined;
  from?: string | undefined;
  to?: string | undefined;
  top: number;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function ymd(s: string | undefined, field: string): string | undefined {
  if (!s?.trim()) return undefined;
  if (!DATE.test(s.trim())) throw inputError(`${field}: expected YYYY-MM-DD, got "${s}"`);
  return s.trim().replace(/-/g, "");
}

/** Police news (v4): server-side `query`, date range and lat/lon radius; 25 per page. */
export const nieuws = Effect.fn("politie.nieuws")(function* (o: NewsInput): PolFn<Record<string, unknown>> {
  const fromdate = yield* fromPure(() => ymd(o.from, "from"));
  const todate = yield* fromPure(() => ymd(o.to, "to"));
  const { loc, p } = yield* near(o.near, o.radiusKm);
  const items: Record<string, unknown>[] = [];
  // pages stop at iterator.last, which only the previous page tells: sequential (top ≤ 100 → ≤ 4 pages)
  for (let offset = 0; items.length < o.top; offset += PAGE) {
    const j = yield* papi<NewsPage>("v4/nieuws", { ...p, query: o.query?.trim() || undefined, fromdate, todate, maxnumberofitems: PAGE, offset }, { rows: "nieuwsberichten", ttl: LIVE_TTL });
    if (!j) break;
    for (const n of j.nieuwsberichten) items.push(newsItem(n, loc));
    if (j.iterator.last || !j.nieuwsberichten.length) break;
  }
  const out: Record<string, unknown> = { bron: `${PAPI}/v4/nieuws` };
  addNear(out, loc, p);
  out.items = items.slice(0, o.top);
  return out;
});

interface NewsPage {
  iterator: { last?: boolean };
  nieuwsberichten: NewsItem[];
}

function newsItem(n: NewsItem, loc: Loc | undefined): Record<string, unknown> {
  const l = n.locaties?.[0];
  return {
    datum: n.publicatiedatum ?? null,
    titel: n.titel ?? null,
    gebied: n.gebied ?? null,
    intro: cut(n.introductie),
    url: n.url ?? null,
    ...(loc ? { afstandKm: l ? km(loc, { lat: l.latitude, lon: l.longitude }) : null } : {}),
  };
}

interface Agent {
  naam?: string;
  werkgebied?: string;
  werkgebiedpolygoon?: string;
  telefoon?: string;
  url?: string;
  locaties?: { latitude: number; longitude: number }[];
}

/** Whether a point lies inside a wijkagent's werkgebied (a GeoJSON FeatureCollection serialised as a string). */
export function responsible(a: Agent, loc: { lat: number; lon: number }): boolean {
  if (!a.werkgebiedpolygoon) return false;
  try {
    const fc = JSON.parse(a.werkgebiedpolygoon) as { features?: { geometry?: Geometry }[] };
    for (const f of fc.features ?? []) if (inPoly(loc.lon, loc.lat, f.geometry)) return true;
  } catch {
    // malformed polygon string: not responsible
  }
  return false;
}

/** Wijkagenten near a point (smallest radius: the API widens it itself, up to 25 km, when nothing is found). */
export function agentsNear(loc: Loc): Pol<Agent[]> {
  return Effect.map(
    papi<{ wijkagenten?: Agent[] }>("v4/wijkagenten", { lat: loc.lat, lon: loc.lon, radius: "0.5", maxnumberofitems: PAGE }, { ttl: SLOW_TTL, rows: "wijkagenten" }),
    (j) => j?.wijkagenten ?? [],
  );
}

export const wijkagent = Effect.fn("politie.wijkagent")(function* (location: string, top: number): PolFn<Record<string, unknown>> {
  const loc = yield* locate(location);
  return agentsOut(loc, yield* agentsNear(loc), top);
});

function agentsOut(loc: Loc, agents: readonly Agent[], top: number): Record<string, unknown> {
  const ags = agents.map((w) => {
    const l = w.locaties?.[0];
    return {
      naam: w.naam ?? null,
      werkgebied: w.werkgebied ?? null,
      verantwoordelijk: responsible(w, loc),
      afstandKm: l ? km(loc, { lat: l.latitude, lon: l.longitude }) : null,
      telefoon: w.telefoon ?? null,
      url: w.url ?? null,
    };
  });
  ags.sort((a, b) => Number(b.verantwoordelijk) - Number(a.verantwoordelijk) || (a.afstandKm ?? 99) - (b.afstandKm ?? 99));
  return {
    bron: `${PAPI}/v4/wijkagenten`,
    locatie: loc,
    wijkagenten: ags.slice(0, top),
    let: "verantwoordelijk = het adres ligt binnen het werkgebied van deze wijkagent",
  };
}

interface Bureau {
  naam?: string;
  bezoekadres?: { postadres?: string; postcode?: string; plaats?: string };
  locaties?: { latitude: number; longitude: number }[];
  openingstijden?: string;
  extrainformatie?: string;
  url?: string;
}

export const bureaus = Effect.fn("politie.bureaus")(function* (location: string, radiusKm: number | undefined, top: number): PolFn<Record<string, unknown>> {
  const loc = yield* locate(location);
  const j = yield* papi<{ politiebureaus?: Bureau[] }>("v4/politiebureaus", { lat: loc.lat, lon: loc.lon, radius: radius(radiusKm), maxnumberofitems: 10 }, { rows: "politiebureaus", ttl: SLOW_TTL });
  return bureausOut(loc, j?.politiebureaus ?? [], top);
});

function bureausOut(loc: Loc, list: readonly Bureau[], top: number): Record<string, unknown> {
  return {
    bron: `${PAPI}/v4/politiebureaus`,
    locatie: loc,
    bureaus: list.slice(0, top).map((b) => {
      const l = b.locaties?.[0];
      const adres = [b.bezoekadres?.postadres, b.bezoekadres?.postcode, b.bezoekadres?.plaats].filter(Boolean).join(", ");
      return {
        naam: b.naam ?? null,
        adres: adres || null,
        afstandKm: l ? km(loc, { lat: l.latitude, lon: l.longitude }) : null,
        openingstijden: cut(strip(b.openingstijden), 300),
        info: cut(strip(b.extrainformatie), 200),
        url: b.url ?? null,
      };
    }),
  };
}

/** The current urgent police message; 204 (none) is the usual answer. Uncached: it is the point of the call. */
export function urgent(): Pol<Record<string, unknown>> {
  return Effect.map(papi<Doc>("v5/urgentpolitiebericht"), (j) => {
    let items: unknown[] = [];
    if (j) {
      const docs = j.documenten ?? j.urgentpolitieberichten;
      items = Array.isArray(docs) ? docs : [j];
    }
    return { bron: `${PAPI}/v5/urgentpolitiebericht`, items };
  });
}
