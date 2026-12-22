/**
 * The Databank Verkiezingsuitslagen (verkiezingsuitslagen.nl, run by the Kiesraad; CC0). EXPERIMENTAL: the CSV
 * export is offered on every result page, but the JSON routes are what the site's own page calls, undocumented and
 * free to change (test/live/kiesraad.live.ts watches them). No HTML is ever parsed. Responses are stored as
 * shaped rows.
 *
 * Quirks: numbers are Dutch strings ("1.790.634", "16,94%"); an unknown election or region answers HTTP 500 with an
 * empty body; the national result lists gemeenten by name only (two are called Bergen); the chart route has no rows
 * for WS, EK, ER and KC; the CSV has none for NR, EK, ER and KC.
 */
import { Clock, Effect } from "effect";
import { Cache } from "../../core/cache/cache.ts";
import { inputError, UpstreamError, type SourceUnavailable, type ToolInputError } from "../../core/errors.ts";
import { Upstream, type RequestSpec } from "../../core/http/upstream.ts";
import { splitCsvLine } from "../../lib/csv.ts";
import { htmlToText } from "../../lib/html-text.ts";
import { INTERMEDIATES } from "./ca.ts";
import { hasExport, isUnlisted, type Election } from "./elections.ts";
import type { Region } from "./regions.ts";

export const SOURCE = "kiesraad";
export const BASE = "https://www.verkiezingsuitslagen.nl";

export type KiesraadError = UpstreamError | SourceUnavailable | ToolInputError;
export type KiesraadServices = Upstream | Cache;
export type KiesraadFn<A> = Effect.fn.Return<A, KiesraadError, KiesraadServices>;

const DAY_S = 86_400;
/** Settled figures may stand in long after their TTL; the default limit would end where the 30-day TTL does. */
export const STALE_S = 90 * DAY_S;

/** Results settle: corrections come in the first weeks, hardly after a year. */
export function ttlSeconds(datum: string, nowMs: number): number {
  const age = (nowMs - Date.parse(`${datum}T00:00:00Z`)) / (DAY_S * 1000);
  if (age < 60) return 3_600;
  return age < 365 ? DAY_S : 30 * DAY_S;
}

export function request(url: string): RequestSpec {
  const chain = new URL(url).host === new URL(BASE).host ? { intermediates: INTERMEDIATES } : {};
  return { source: SOURCE, url, throttle: { key: SOURCE, perSecond: 4 }, breakerKey: SOURCE, ...chain };
}

/** `fetch` cached under `key` for as long as the election's age allows. */
const cached = Effect.fn("kiesraad.cached")(function* <A, E, R>(election: Election, key: string, fetch: Effect.Effect<A, E, R>): Effect.fn.Return<A, E | UpstreamError, R | Cache> {
  const cache = yield* Cache;
  const ttl = ttlSeconds(election.datum, yield* Clock.currentTimeMillis);
  return yield* cache.cached({ source: SOURCE, key, ttlSeconds: ttl, staleSeconds: STALE_S }, fetch);
});

/** "1.790.634" → 1790634, "78,3%" → 78.3; null for anything else. */
export function dutchNumber(v: unknown): number | null {
  if (typeof v === "number") return v;
  if (typeof v !== "string") return null;
  const s = v.replace(/\./g, "").replace(",", ".").replace("%", "").trim();
  return s !== "" && Number.isFinite(Number(s)) ? Number(s) : null;
}

export interface ListRow {
  id: number;
  naam: string;
  stemmen: number | null;
  /** Eerste Kamer: the votes weighted by stemwaarde. */
  gewogen: number | null;
  zetels: number | null;
  kandidaten: boolean;
}

export type RegionKind = "Provincie" | "Gemeente" | "Waterschap" | "Openbaarlichaam";

export interface RegionData {
  stemmingId: number;
  stemregioId: number;
  naam: string;
  referendum: boolean;
  vraag: string | null;
  opmerking: string | null;
  kiesgerechtigden: number | null;
  opkomst: number | null;
  opkomstPct: number | null;
  geldig: number | null;
  blanco: number | null;
  ongeldig: number | null;
  lijsten: ListRow[];
  regios: Record<RegionKind, Region[]>;
}

interface RawDetail {
  Info?: { StemmingId?: number; IsReferendum?: boolean; Opmerking?: string | null };
  Stemregio?: Record<string, unknown> & { StemregioId?: number; Naam?: string; Partij?: Record<string, unknown>[] | null };
  Regios?: { Regios?: { Name?: string; Options?: { Id: number; Value: string }[] }[] };
}

function listRow(p: Record<string, unknown>): ListRow {
  return {
    id: Number(p.KandidatenlijstId),
    naam: String(p.Naam ?? "").trim(),
    stemmen: dutchNumber(p.AantalStemmen),
    gewogen: dutchNumber(p.AantalGewogenstemmen),
    zetels: dutchNumber(p.AantalZetels),
    kandidaten: p.HasKandidaten === true,
  };
}

function regions(raw: RawDetail): Record<RegionKind, Region[]> {
  const out: Record<RegionKind, Region[]> = { Provincie: [], Gemeente: [], Waterschap: [], Openbaarlichaam: [] };
  for (const group of raw.Regios?.Regios ?? []) {
    const kind = group.Name as RegionKind;
    // "-" is the parent region itself; polling stations are not offered here
    if (kind in out) out[kind] = (group.Options ?? []).filter((o) => o.Value !== "-").map((o) => ({ id: o.Id, naam: o.Value }));
  }
  return out;
}

function plain(html: string | null | undefined): string | null {
  const text = html ? htmlToText(html).replace(/\s+/g, " ").trim() : "";
  return text === "" ? null : text;
}

/** The shaped region, or undefined when the body is no region (a changed route). */
export function shapeRegion(raw: RawDetail): RegionData | undefined {
  const s = raw.Stemregio;
  if (!s || typeof s.StemregioId !== "number") return undefined;
  return {
    stemmingId: Number(raw.Info?.StemmingId),
    stemregioId: s.StemregioId,
    naam: String(s.Naam ?? ""),
    referendum: raw.Info?.IsReferendum === true,
    vraag: plain(typeof s.Referendumvraag === "string" ? s.Referendumvraag : null),
    opmerking: plain(raw.Info?.Opmerking),
    kiesgerechtigden: dutchNumber(s.Kiesgerechtigden),
    opkomst: dutchNumber(s.Opkomst),
    opkomstPct: dutchNumber(s.OpkomstPercentage),
    geldig: dutchNumber(s.AantalGeldigeStemmen),
    blanco: dutchNumber(s.AantalBlancoStemmen),
    ongeldig: dutchNumber(s.AantalOngeldigeStemmen),
    lijsten: (s.Partij ?? []).map(listRow),
    regios: regions(raw),
  };
}

function changed(url: string, message = "unexpected answer: the site's route may have changed"): UpstreamError {
  return new UpstreamError({ source: SOURCE, status: 0, message, url, reason: "refused" });
}

/** An election outside the seed is tried once: the site's empty 500 means it does not have it. */
function once(url: string, live: boolean): RequestSpec {
  return { ...request(url), ...(live ? { allowStatus: [500], retries: 0 } : {}) };
}

function notThere(election: Election): ToolInputError {
  return inputError(`no results for ${election.code}`, "Not (yet) in the Databank Verkiezingsuitslagen. See kiesraad_elections for the known codes.");
}

/**
 * The body of a result route. For an election that is not in the seed, the site's empty 500 means "no such election";
 * for a known one it is an outage like any other.
 */
const detailBody = Effect.fn("kiesraad.detailBody")(function* (url: string, election: Election, live: boolean): Effect.fn.Return<RawDetail, KiesraadError, Upstream> {
  const up = yield* Upstream;
  const body = yield* up.text(once(url, live));
  if (live && body === "") return yield* notThere(election);
  return yield* Effect.try({ try: () => JSON.parse(body) as RawDetail, catch: () => changed(url) });
});

/** The result of one region (default the national one), with the regions below it. */
export const fetchRegion = Effect.fn("kiesraad.region")(function* (election: Election, id?: number, live = false): KiesraadFn<RegionData> {
  const url = `${BASE}/verkiezingen/detailJson/${election.code}${id === undefined ? "" : `/${id}`}`;
  const fetch = Effect.gen(function* () {
    const shaped = shapeRegion(yield* detailBody(url, election, live));
    return shaped ?? (yield* changed(url));
  });
  return yield* cached(election, url, fetch);
});

export interface ChartRow {
  id: number;
  /** GM code; null in older elections, which give the Amsterdamse code only. */
  code: string | null;
  ams: number | null;
  naam: string;
  grootste: string | null;
  opkomstPct: number | null;
}

function chartRow(r: Record<string, unknown>): ChartRow {
  const code = typeof r.RegioCode === "string" ? r.RegioCode : "";
  return {
    id: Number(r.StemregioId),
    code: code.length === 5 ? `GM${code.slice(1)}` : null,
    ams: typeof r.AmsterdamseCode === "number" ? r.AmsterdamseCode : null,
    naam: String(r.RegioNaam ?? ""),
    grootste: typeof r.Grootste === "string" ? r.Grootste : null,
    opkomstPct: dutchNumber(r.OpkomstPercentage),
  };
}

/** Per gemeente: region id, biggest list, turnout in whole %. */
export const fetchChart = Effect.fn("kiesraad.chart")(function* (election: Election, stemmingId: number): KiesraadFn<ChartRow[]> {
  const up = yield* Upstream;
  const url = `${BASE}/verkiezingen/StemmingChartUitslagDataJson?stemmingId=${stemmingId}`;
  const fetch = Effect.gen(function* () {
    const raw = yield* up.json<{ UitslagPerRegio?: Record<string, unknown>[] }>(request(url));
    if (!Array.isArray(raw.UitslagPerRegio)) return yield* changed(url);
    return raw.UitslagPerRegio.map(chartRow).filter((r) => r.code === null || isGemeente(r.code));
  });
  return yield* cached(election, url, fetch);
});

export interface CsvList {
  naam: string;
  stemmen: number;
  /** Gemeenteraad only. */
  zetels: number | null;
}

export interface CsvGemeente {
  code: string;
  ams: number | null;
  naam: string;
  lijsten: CsvList[];
  /** Votes of two waterschappen were added. */
  opgeteld?: boolean;
  /** Rows written twice. */
  twice?: Twice[];
}

export interface Twice {
  naam: string;
  stemmen: number;
}

const CSV_HEADER = "Gemeente;Code;AmsterdamseCode;Partij;AantalStemmen;AantalZetels";

/**
 * A gemeente in two waterschappen has a list twice, with its votes split over them: `water` adds them. Elsewhere a
 * second row with the same votes is the same row again.
 */
function addList(out: CsvGemeente, lists: Map<string, CsvList>, list: CsvList, water: boolean): void {
  const key = water ? list.naam : `${list.naam}\n${list.stemmen}`;
  const hit = lists.get(key);
  if (!hit) lists.set(key, list);
  else if (water) {
    out.opgeteld = true;
    hit.stemmen += list.stemmen;
    if (list.zetels !== null) hit.zetels = (hit.zetels ?? 0) + list.zetels;
  } else if (list.stemmen > 0) (out.twice ??= []).push({ naam: list.naam, stemmen: list.stemmen });
}

/** Codes from 9000 are postal votes (Briefstemmen, NBSB), not a gemeente. */
export function isGemeente(code: string): boolean {
  return code < "GM9000";
}

/** The per-gemeente CSV as one entry per code, its lists by votes. */
export function parseCsv(csv: string, water = false): CsvGemeente[] {
  const gemeenten = new Map<string, { out: CsvGemeente; lists: Map<string, CsvList> }>();
  const lines = csv.split("\n");
  for (let i = 1; i < lines.length; i++) {
    const [naam, code, ams, lijst, stemmen, zetels] = splitCsvLine((lines[i] as string).replace(/\r$/, ""), ";");
    // no figure: the list was not on the ballot there (FNP outside Fryslân, a water board's list in the other part)
    if (!naam || !code || !lijst || !stemmen) continue;
    let hit = gemeenten.get(code);
    if (!hit) {
      hit = { out: { code: `GM${code.slice(1)}`, ams: dutchNumber(ams), naam, lijsten: [] }, lists: new Map() };
      gemeenten.set(code, hit);
    }
    addList(hit.out, hit.lists, { naam: lijst.trim(), stemmen: dutchNumber(stemmen) ?? 0, zetels: dutchNumber(zetels) }, water);
  }
  return [...gemeenten.values()].map(({ out, lists }) => ({ ...out, lijsten: [...lists.values()].sort((a, b) => b.stemmen - a.stemmen) }));
}

function withoutSeats(gemeenten: CsvGemeente[]): CsvGemeente[] {
  return gemeenten.map((g) => ({ ...g, lijsten: g.lijsten.map((l) => ({ ...l, zetels: null })) }));
}

/** Every row of the export; [] for the elections it has none for. */
const fetchExport = Effect.fn("kiesraad.csv")(function* (election: Election): KiesraadFn<CsvGemeente[]> {
  const up = yield* Upstream;
  const url = `${BASE}/uitslag/verkiezing/${election.code}/gemeenten`;
  const live = isUnlisted(election.code);
  const isExport = (body: string) => body.replace(/^\ufeff/, "").startsWith(CSV_HEADER);
  const spec = { ...once(url, live), acceptBody: isExport, acceptBodyMessage: "the CSV export answered something else" };
  const fetch = Effect.gen(function* () {
    const body = yield* up.text(spec);
    if (live && body === "") return yield* notThere(election);
    const all = parseCsv(body, election.soort === "WS");
    // an empty export of an election with votes is a fault on their side, not an answer to keep
    if (all.length === 0 && hasExport(election.soort)) return yield* changed(url, "the CSV export has no rows");
    // PS 1999/2003 and TK 2010 repeat the national or provincial seats on every gemeente row
    return election.soort === "GR" ? all : withoutSeats(all);
  });
  return yield* cached(election, url, fetch);
});

/** Votes per list for every gemeente of an election. */
export const fetchCsv = Effect.fn("kiesraad.gemeenteCsv")(function* (election: Election): KiesraadFn<CsvGemeente[]> {
  return (yield* fetchExport(election)).filter((g) => isGemeente(g.code));
});

/** The export's rows that are no gemeente. */
export const fetchPostal = Effect.fn("kiesraad.postalCsv")(function* (election: Election): KiesraadFn<CsvGemeente[]> {
  return (yield* fetchExport(election)).filter((g) => !isGemeente(g.code));
});

export interface Kandidaat {
  naam: string;
  stemmen: number | null;
  procent: number | null;
  gekozen: boolean;
}

/** Name, votes and elected only: residence and gender are never passed on. */
export const fetchCandidates = Effect.fn("kiesraad.candidates")(function* (election: Election, stemregioId: number, lijstId: number): KiesraadFn<Kandidaat[]> {
  const up = yield* Upstream;
  const url = `${BASE}/verkiezingen/KandidaatJson/${election.code}?stemregioId=${stemregioId}&kandidatenLijst=${lijstId}`;
  const fetch = Effect.gen(function* () {
    const raw = yield* up.json<{ KandidaatUitslag?: Record<string, unknown>[] }>(request(url));
    if (!Array.isArray(raw.KandidaatUitslag)) return yield* changed(url);
    return raw.KandidaatUitslag.map((k) => ({ naam: String(k.Naam ?? ""), stemmen: dutchNumber(k.AantalStemmen), procent: dutchNumber(k.Percentage), gekozen: k.Gekozen === true }));
  });
  return yield* cached(election, url, fetch);
});
