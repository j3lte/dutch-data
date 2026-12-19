/**
 * Open Rechtspraak (openrechtspraak.nl, Open State Foundation): judges and the rulings linked to them.
 * A third party, not the judiciary: it scrapes the judiciary's public register of judges (functions, side jobs) and
 * links published rulings to judges, which data.rechtspraak.nl cannot do. JSON, no key, no documented rate limit
 * (requests share the source throttle). Only two routes:
 *   /person?q=&former_judges=&limit(≤100)=&offset=     q = substring of the display name, `%` = wildcard
 *   /person/<id>/verdicts?limit(≤100)=&offset=          newest `issued` (registration) first
 * `/person/<id>` does not exist; unknown params are ignored (`?ecli=` returns everyone); no ECLI → judge lookup.
 */
import { Effect } from "effect";
import type { Cache } from "../../core/cache/cache.ts";
import { inputError, type ToolInputError } from "../../core/errors.ts";
import type { Upstream } from "../../core/http/upstream.ts";
import { day } from "../../lib/dates.ts";
import { cachedFor, CONCURRENCY, getOrsJson, ORS_PAGE_MAX, ORS_TTL, SCAN_MAX, type RechtspraakError } from "./client.ts";
import { splitTitle } from "./search.ts";
import { normQuotes } from "../../lib/text.ts";

export interface Functie {
  functie: string | null;
  organisatie: string | null;
  plaats: string | null;
  van: string | null;
  tot: string | null;
  opmerking: string | null;
}

export interface Rechter {
  id: string;
  naam: string;
  /** Within the judiciary, current first. Register entries as-is: overlaps and duplicates occur. */
  functies: Functie[];
  /** outside_of_judiciary = side jobs. */
  nevenfuncties: Functie[];
  /** Declared to have no side jobs. */
  geenNevenfuncties: boolean;
  /** Did not report side jobs. */
  nevenfunctiesNietGemeld: boolean;
  /** removed_from_rechtspraak_at: profile gone from the register (former judge). */
  vertrokken: string | null;
}

export interface RechterUitspraak {
  ecli: string;
  instantie: string | null;
  datum: string | null;
  zaaknummer: string | null;
  procedure: string | null;
  rechtsgebied: string | null;
  samenvatting: string | null;
  url: string;
}

interface OrsDetail {
  function?: string | null;
  organisation?: string | null;
  location?: string | null;
  start_date?: string | null;
  end_date?: string | null;
  remarks?: string | null;
  outside_of_judiciary?: boolean | null;
}

export interface OrsPerson {
  id: string;
  toon_naam?: string | null;
  titles?: string | null;
  initials?: string | null;
  last_name?: string | null;
  has_no_side_jobs?: boolean | null;
  did_not_self_report_side_jobs?: boolean | null;
  removed_from_rechtspraak_at?: string | null;
  professional_details?: OrsDetail[] | null;
}

export interface OrsVerdict {
  ecli: string;
  title?: string | null;
  procedure?: string | null;
  subject?: string | null;
  summary?: string | null;
  /** Register date (ECLI creation), not the uitspraakdatum: a 2011 ruling shows 2013-04-05. */
  issued?: string | null;
}

interface OrsList<T> {
  count: number;
  data?: T[] | null;
}

function functie(d: OrsDetail): Functie {
  return {
    functie: d.function || null,
    organisatie: d.organisation || null,
    plaats: d.location || null,
    van: day(d.start_date),
    tot: day(d.end_date),
    opmerking: d.remarks || null,
  };
}

/** Current (no end date) first, then newest start first. */
function byCurrentThenStart(a: Functie, b: Functie): number {
  const open = Number(a.tot !== null) - Number(b.tot !== null);
  if (open) return open;
  const av = a.van ?? "";
  const bv = b.van ?? "";
  return av === bv ? 0 : av < bv ? 1 : -1;
}

export function parseRechter(p: OrsPerson): Rechter {
  const functies: Functie[] = [];
  const nevenfuncties: Functie[] = [];
  for (const d of p.professional_details ?? []) (d.outside_of_judiciary ? nevenfuncties : functies).push(functie(d));
  functies.sort(byCurrentThenStart);
  nevenfuncties.sort(byCurrentThenStart);
  return {
    id: p.id,
    naam: p.toon_naam || [p.titles, p.initials, p.last_name].filter(Boolean).join(" "),
    functies,
    nevenfuncties,
    geenNevenfuncties: Boolean(p.has_no_side_jobs),
    nevenfunctiesNietGemeld: Boolean(p.did_not_self_report_side_jobs),
    vertrokken: day(p.removed_from_rechtspraak_at),
  };
}

export function parseRechterUitspraak(v: OrsVerdict): RechterUitspraak {
  // Open Rechtspraak's `issued` is the register date, not the uitspraakdatum: take the date from the title.
  return {
    ecli: v.ecli,
    ...splitTitle(v.ecli, v.title ?? ""),
    procedure: v.procedure || null,
    rechtsgebied: v.subject || null,
    samenvatting: v.summary && v.summary !== "-" ? v.summary : null,
    url: `https://uitspraken.rechtspraak.nl/details?id=${v.ecli}`,
  };
}

export interface RechterZoekResultaat {
  totaal: number;
  rechters: Rechter[];
}

type OrsEffect<A> = Effect.Effect<A, RechtspraakError, Upstream | Cache>;
type OrsEffectFn<A> = Effect.fn.Return<A, RechtspraakError, Upstream | Cache>;

/** Judges by name fragment (`%` = wildcard; initials work: "V. van den Brink"). `alle` includes former judges. */
export function zoekRechters(q: string, o: { alle?: boolean; max?: number; vanaf?: number } = {}): OrsEffect<RechterZoekResultaat> {
  const p = new URLSearchParams({ q, limit: String(Math.min(o.max ?? 20, ORS_PAGE_MAX)), offset: String(o.vanaf ?? 0) });
  if (o.alle) p.set("former_judges", "true");
  const path = `person?${p}`;
  const fetch = Effect.map(getOrsJson<OrsList<OrsPerson>>(path), (j) => ({ totaal: Number(j.count), rechters: (j.data ?? []).map(parseRechter) }));
  return cachedFor(`ors:${path}`, ORS_TTL, fetch);
}

function verdictPage(id: string, limit: number, offset: number): OrsEffect<{ count: number; rows: RechterUitspraak[] }> {
  const path = `person/${encodeURIComponent(id)}/verdicts?limit=${limit}&offset=${offset}`;
  const fetch = Effect.map(getOrsJson<OrsList<OrsVerdict>>(path), (j) => ({ count: Number(j.count), rows: (j.data ?? []).map(parseRechterUitspraak) }));
  return cachedFor(`ors:${path}`, ORS_TTL, fetch);
}

export interface RechterUitsprakenResultaat {
  totaal: number;
  uitspraken: RechterUitspraak[];
  volgende?: number;
}

/**
 * Rulings linked to a judge (Open Rechtspraak id), newest-registered first; ≤ SCAN_MAX pages of 100. The first page
 * gives the total; the remaining pages are independent and fetched in parallel (through the throttle).
 */
export const rechterUitspraken = Effect.fn("rechtspraak.rechterUitspraken")(function* (id: string, o: { max?: number; vanaf?: number } = {}): OrsEffectFn<RechterUitsprakenResultaat> {
  const want = Math.min(o.max ?? 20, ORS_PAGE_MAX * SCAN_MAX);
  const start = o.vanaf ?? 0;
  // aligned pages: always limit=ORS_PAGE_MAX from a multiple of it, sliced locally (one window, one cache key)
  const base = start - (start % ORS_PAGE_MAX);
  const first = yield* verdictPage(id, ORS_PAGE_MAX, base);
  const totaal = first.count;
  const end = Math.min(start + want, totaal);
  const uitspraken = first.rows.slice(start - base, end - base);
  if (first.rows.length === ORS_PAGE_MAX && base + ORS_PAGE_MAX < end) {
    const offsets: number[] = [];
    for (let off = base + ORS_PAGE_MAX; off < end; off += ORS_PAGE_MAX) offsets.push(off);
    const pages = yield* Effect.forEach(offsets, (off) => verdictPage(id, ORS_PAGE_MAX, off), { concurrency: CONCURRENCY });
    pages.forEach((page, i) => {
      const off = offsets[i] as number;
      for (const r of page.rows.slice(0, end - off)) uitspraken.push(r);
    });
  }
  const offset = start + uitspraken.length;
  const out: RechterUitsprakenResultaat = { totaal, uitspraken };
  if (offset < totaal) out.volgende = offset;
  return out;
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Leading titles and forms of address in toon_naam: "dhr. mr.dr. A. van den Brink" → "a. van den brink". */
const TITLES = /^(?:(?:mr|dr|prof|ir|drs|ing|lic|ll\.?m|msc|ba|dhr|mw|mevr|mevrouw)(?:\.|\s|$)\s*)+/;

export function isJudgeId(s: string): boolean {
  return UUID.test(s.trim());
}

export function bareName(n: string): string {
  return normQuotes(n).replace(TITLES, "").trim();
}

/** The one judge of a lookup: a single hit, else the single exact (title-less) name match. */
function pickJudge(r: RechterZoekResultaat, name: string): Rechter | undefined {
  if (r.rechters.length === 1) return r.rechters[0];
  const wanted = bareName(name);
  const exact = r.rechters.filter((x) => bareName(x.naam) === wanted);
  return exact.length === 1 ? exact[0] : undefined;
}

/** No judge, or several: the error lists the candidates with their ids. */
function judgeLookupError(r: RechterZoekResultaat, name: string): ToolInputError {
  if (!r.totaal)
    return inputError(`no judge found for "${name}"`, "Try the last name only, or % as a wildcard (van%brink). rechtspraak_judges lists candidates.");
  const lines = r.rechters.map((x) => {
    const f = x.functies[0];
    return `${x.id}  ${x.naam}${f ? ` — ${f.functie ?? "?"}, ${f.organisatie ?? "?"}` : ""}${x.vertrokken ? " (vertrokken)" : ""}`;
  });
  return inputError(
    `"${name}" matches ${r.totaal} judges${r.totaal > r.rechters.length ? ` (first ${r.rechters.length} shown)` : ""}`,
    `Pass the id or a more precise name (with initials):\n${lines.join("\n")}`,
  );
}

/** Name or id → exactly one judge (former judges included: their rulings stay linked). */
export const resolveJudge = Effect.fn("rechtspraak.resolveJudge")(function* (q: string): Effect.fn.Return<{ id: string; naam?: string }, RechtspraakError | ToolInputError, Upstream | Cache> {
  const name = q.trim();
  if (isJudgeId(name)) return { id: name.toLowerCase() };
  const r = yield* zoekRechters(name, { alle: true, max: 10 });
  const pick = pickJudge(r, name);
  if (pick) return { id: pick.id, naam: pick.naam };
  return yield* judgeLookupError(r, name);
});
