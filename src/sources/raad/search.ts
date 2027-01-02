/** raad_search: one request to /api/search, organisation resolved first, rows shaped and cached (not the raw hits). */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { fromPure, inputError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { dayOfIso } from "./day.ts";
import { raadGet, SEARCH_ALLOWED, STALE, TTL, type RaadError } from "./client.ts";
import { statusNote } from "./freshness.ts";
import { orgTypeOf, pdfLink } from "./ids.ts";
import { API, BRON, NOTE_BESLUITEN, NOTE_ESTIMATE, NOTE_OPNAME, NOTE_PAGING_ENDS, NOTE_ZERO_ANY, NOTE_ZERO_MOTIE, NOTE_ZERO_OPNAME, noteBeyond, notePartial, noteZero } from "./notes.ts";
import { resolveOrganisation, type Organisation } from "./orgs.ts";

type Obj = Record<string, unknown>;
type SearchFn<A> = Effect.fn.Return<A, RaadError, Upstream | Cache>;

export const SOORTEN = ["vergadering", "document", "motie", "opname"] as const;
export const SORTEER = ["nieuw", "oud", "relevantie"] as const;

export interface SearchInput {
  zoek?: string;
  organisatie?: string;
  soort?: (typeof SOORTEN)[number];
  van?: string;
  tot?: string;
  sorteer: (typeof SORTEER)[number];
  limit: number;
  offset?: number;
}

const ENTITY_TYPE: Readonly<Record<string, string>> = { vergadering: "Meeting", document: "Document", motie: "Motion", opname: "Recording" };
const SORT: Readonly<Record<string, string>> = { nieuw: "date_desc", oud: "date_asc", relevantie: "relevance" };
const SOORT_OF: Readonly<Record<string, string>> = { Meeting: "vergadering", Document: "document", Motion: "motie", Recording: "opname" };

const SLOP = /"[^"]*"\s*~\s*\d+/;
const PHRASE = /"([^"]*)"/g;
const MAX_PHRASE_WORDS = 5;
const FRAGMENT_CHARS = 240;

function words(s: string): number {
  return s.split(/\s+/).filter((w) => w !== "").length;
}

/** The query checks that save a request: proximity is refused upstream anyway, and a long phrase costs one unit per word. */
export function checkQuery(zoek: string): void {
  if (SLOP.test(zoek)) throw inputError('zoek: proximity ("a b"~N) is not supported', "Use plain words (all must occur) or a quoted phrase without ~N.");
  for (const m of zoek.matchAll(PHRASE)) {
    const n = words(m[1] ?? "");
    if (n > MAX_PHRASE_WORDS) throw inputError(`zoek: the phrase "${(m[1] ?? "").slice(0, 40)}…" has ${n} words, at most ${MAX_PHRASE_WORDS} are allowed in quotes`, "A quoted phrase is slow and costs one rate-limit unit per word. Use fewer words, or the words without quotes.");
  }
}

function validate(i: SearchInput): void {
  if (!i.zoek && !i.organisatie) throw inputError("give zoek or organisatie", "A search needs words or one council, e.g. zoek 'warmtenet' with organisatie 'Utrecht'.");
  if (i.zoek) checkQuery(i.zoek);
  if (i.van && i.tot && i.van > i.tot) throw inputError(`van ${i.van} is after tot ${i.tot}`, "Swap the dates.");
}

export interface Row {
  id: string;
  soort: string;
  organisatie: string | null;
  orgType: string | null;
  datum: string | null;
  titel: string | null;
  fragment: string | null;
  pagina: number | null;
  paginas: number | null;
  pdf: string | null;
}

export interface Page {
  totaal: number;
  schatting: boolean;
  meer: boolean;
  rows: Row[];
  /** Pages indexed of the source's pages, for the first long document in the page. */
  gedeeltelijk: { paginas: number; van: number } | null;
}

interface Hit {
  entityId?: string;
  entityType?: string;
  organization?: string;
  sortDate?: string;
  title?: string;
  summary?: string;
  downloadUrl?: string;
  matchedPage?: number;
  pageCount?: number;
  sourcePageCount?: number;
}

function fragment(h: Hit, soort: string): string | null {
  // a motion's summary is concatenated field text, not a fragment of anything
  if (soort === "motie" || !h.summary) return null;
  const s = h.summary.replace(/\s+/g, " ").trim();
  return s.length > FRAGMENT_CHARS ? `${s.slice(0, FRAGMENT_CHARS - 1)}…` : s || null;
}

export function toRow(h: Hit): Row {
  const id = h.entityId ?? "";
  const soort = SOORT_OF[h.entityType ?? ""] ?? (h.entityType ?? "onbekend").toLowerCase();
  return {
    id,
    soort,
    organisatie: h.organization ?? null,
    orgType: orgTypeOf(id),
    datum: dayOfIso(h.sortDate),
    titel: h.title ?? null,
    fragment: fragment(h, soort),
    pagina: h.matchedPage ?? null,
    paginas: h.pageCount ?? null,
    pdf: soort === "document" && h.downloadUrl ? pdfLink(id) : null,
  };
}

function partial(hits: readonly Hit[]): Page["gedeeltelijk"] {
  const h = hits.find((x) => x.pageCount !== undefined && x.sourcePageCount !== undefined && x.sourcePageCount > x.pageCount);
  return h ? { paginas: h.pageCount as number, van: h.sourcePageCount as number } : null;
}

/** The API sends both for an empty search too (`"results":[]`, `"totalCount":0`). */
const PAGE_NEEDS = { rows: "results", count: "totalCount" } as const;

/**
 * The raw answer reduced to what the tool shows (this is what is cached). `reachableCount` is left out on purpose: the
 * API documents it as the end of paging, but it is only how far this request read (18 at limit 3, 130 at limit 100,
 * 908 at offset 900, for one query; checked 2026-12-21). `hasMore` false is the real end.
 */
export function shapePage(raw: unknown): Page {
  const r = raw as { results: Hit[]; totalCount: number; totalIsApproximate?: boolean; hasMore?: boolean };
  const hits = r.results;
  return {
    totaal: r.totalCount,
    schatting: r.totalIsApproximate === true,
    meer: r.hasMore === true,
    rows: hits.map(toRow),
    gedeeltelijk: partial(hits),
  };
}

/** The request URL, parameters in a fixed order (it is the cache key). */
export function searchUrl(i: SearchInput, key: string | undefined): string {
  const q = new URLSearchParams();
  if (i.zoek) q.set("query", i.zoek);
  if (key) q.set("organization", key);
  if (i.soort) q.set("entityType", ENTITY_TYPE[i.soort] as string);
  q.set("sort", SORT[i.sorteer] as string);
  if (i.van) q.set("dateFrom", i.van);
  if (i.tot) q.set("dateTo", i.tot);
  if (i.offset) q.set("offset", String(i.offset));
  q.set("limit", String(i.limit));
  return `${API}/search?${q.toString()}`;
}

/** Why the page is empty. An offset past the end says nothing about the council. */
function emptyNotes(i: SearchInput, org: Organisation | undefined): string[] {
  if (i.offset) return [noteBeyond(i.offset)];
  return [...(org ? [noteZero(org.org.label), NOTE_BESLUITEN] : [NOTE_ZERO_ANY]), ...(i.soort === "motie" ? [NOTE_ZERO_MOTIE] : []), ...(i.soort === "opname" && org ? [NOTE_ZERO_OPNAME] : [])];
}

/** A transcript search over every council ends in a 502 for all but rare words or short periods (seen 2026-12-21): no retry. */
function allowed(i: SearchInput, org: Organisation | undefined): readonly number[] {
  return i.soort === "opname" && !org ? [...SEARCH_ALLOWED, 502] : SEARCH_ALLOWED;
}

function notesOf(i: SearchInput, page: Page, org: Organisation | undefined): string[] {
  const notes: string[] = [...(org?.notes ?? [])];
  const fresh = org ? statusNote(org.org, org.status) : undefined;
  if (fresh) notes.push(fresh);
  if (page.schatting && page.rows.length > 0) notes.push(page.meer ? NOTE_ESTIMATE : NOTE_PAGING_ENDS);
  if (page.gedeeltelijk) notes.push(notePartial(page.gedeeltelijk.paginas, page.gedeeltelijk.van));
  if (page.rows.length === 0) notes.push(...emptyNotes(i, org));
  if (i.soort === "opname" && page.rows.length > 0) notes.push(NOTE_OPNAME);
  return notes;
}

function organisatieOut(org: Organisation): Obj {
  return { key: org.org.key, naam: org.org.label, type: org.org.type, status: org.status?.state ?? null, laatsteImport: org.status?.laatsteImport ?? null };
}

function output(i: SearchInput, page: Page, org: Organisation | undefined): Obj {
  const notes = notesOf(i, page, org);
  return {
    ...(org ? { organisatie: organisatieOut(org) } : {}),
    totaal: page.totaal,
    totaalIsSchatting: page.schatting,
    meer: page.meer,
    ...(page.meer ? { volgende: (i.offset ?? 0) + i.limit } : {}),
    resultaten: page.rows,
    ...(notes.length ? { notes } : {}),
    bron: BRON,
  };
}

export const searchRun = Effect.fn("raad.search")(function* (i: SearchInput): SearchFn<Obj> {
  yield* fromPure(() => validate(i));
  const org = i.organisatie ? yield* resolveOrganisation(i.organisatie) : undefined;
  const url = searchUrl(i, org?.org.key);
  const page = yield* raadGet(url, { key: `s:${url}`, ttlSeconds: TTL.search, staleSeconds: STALE.search, allowStatus: allowed(i, org), need: PAGE_NEEDS }, shapePage);
  return output(i, page, org);
});
