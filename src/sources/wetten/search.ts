/**
 * wetten_search and wetten_raw. Search reads the local index when it is ready and covers the peildatum (ranked, by
 * name and subject; a one-word query that names no row adds a live afkorting lookup); otherwise the live SRU (unranked, title words only, an afkorting lookup when that
 * finds nothing), with a note that says why. Content hits come from the artikelen of laws read before (`in_tekst`):
 * there is no full-text search across all law text.
 */
import { Clock, Effect } from "effect";
import { AppConfig } from "../../core/config.ts";
import { inputError, UpstreamError } from "../../core/errors.ts";
import { Upstream } from "../../core/http/upstream.ts";
import type { ToolFailure, ToolServices } from "../../core/tool.ts";
import { dayAt } from "../../lib/dates.ts";
import { aliasFor } from "./aliases.ts";
import { type ArtikelHit, type IndexState, indexDb } from "./index-db.ts";
import { checkIndex, type IndexNote } from "./indexer.ts";
import { refOf, targetOf } from "./toestand.ts";
import { jciUrl, versionId } from "./refs.ts";
import { isSruBody, liveFind, type LiveFound, liveSearch, liveVersion, parseRecords, SOURCE, sruDiagnostic, sruUrl, THROTTLE, uniqueRegelingen } from "./sru.ts";
import type { BwbVersion } from "./types.ts";

const DAY_S = 86_400;
const CONTENT_HITS = 5;
/** Index rows asked beyond `max`: two versions of one regeling valid on the same day collapse to one row. */
const DEDUPE_SLACK = 5;
const AFKORTING_HITS = 3;
const ONE_WORD = /^[\p{L}\p{N}]+$/u;

export const SRU_INDEXES =
  "Searchable: dcterms.identifier|modified|type, overheid.authority, overheidbwb.afkorting|bekendmaking|dossiernummer|" +
  "geldigheidsdatum|onderwerpVerdrag|overheidsdomein|rechtsgebied|titel|wetsfamilie|zichtdatum; no free text. " +
  'Example: overheidbwb.titel all "kinderopvang" and overheidbwb.geldigheidsdatum=2026-12-18';

const NOTE_LIVE = "live gezocht in de SRU: alleen op titelwoorden (of afkorting), niet gerangschikt";
export const NOTE_LATER = "peildatum na vandaag: dit is wat vandaag geldt; later ingaande wijzigingen zijn hier niet zichtbaar";
const NOTE_VERSIE = "in_tekst met versie: niet bevestigd als de geldende versie. Lees het artikel met wetten_text voor je het citeert";
const NOTE_ZONDER_Z = "in_tekst: een url zonder &z= opent de nieuwste correctie van de versie die inging op de datum na &g=, niet per se de genoemde versie";
const NOTE_IN_TEKST = "in_tekst: alleen artikelen van eerder gelezen wetten (wetten_text); geen zoekfunctie over alle wetstekst";

export interface SearchInput {
  query: string;
  type?: string;
  rechtsgebied?: string;
  peildatum?: string;
  max: number;
}

function liveReason(note: IndexNote, cacheDisabled: boolean): string {
  if (note === "building") return "de lokale index wordt op de achtergrond opgebouwd";
  if (note === "disabled") return cacheDisabled ? "cache uitgeschakeld (CACHE_DISABLED): geen lokale index" : "lokale index uitgeschakeld (WETTEN_INDEX=off)";
  if (note === "unavailable") return "lokale index niet beschikbaar";
  return "peildatum valt buiten de lokale index";
}

/** The index answers for dates from its build day up to today; earlier dates may miss since-repealed regelingen. */
function covers(st: IndexState, peildatum: string, today: string): boolean {
  return st.coverage !== null && peildatum >= st.coverage.from && peildatum <= today;
}

function searchRow(v: BwbVersion): Record<string, unknown> {
  return {
    bwb_id: v.bwbId,
    titel: v.titel,
    ...(v.citeertitel && v.citeertitel !== v.titel ? { citeertitel: v.citeertitel } : {}),
    ...(v.afkorting ? { afkorting: v.afkorting } : {}),
    type: v.type,
    rechtsgebied: v.rechtsgebied.join("; "),
    geldig_vanaf: v.geldigVanaf,
    geldig_tot: v.geldigTot,
    url: jciUrl(v),
  };
}

function filtersOf(input: SearchInput): { type?: string; rechtsgebied?: string } {
  return { ...(input.type ? { type: input.type } : {}), ...(input.rechtsgebied ? { rechtsgebied: input.rechtsgebied } : {}) };
}

/** Live: title words first; a short name like "Awb" is no title word, so the afkorting index when that finds nothing. */
const liveRows = Effect.fn("wetten.liveRows")(function* (input: SearchInput, peildatum: string) {
  const filters = { ...filtersOf(input), peildatum, max: input.max };
  const byTitle = yield* liveFind({ query: input.query, ...filters });
  return byTitle.versions.length > 0 ? byTitle : yield* liveFind({ afkorting: input.query, ...filters });
});

/** What `max` cut off: the total when it is larger than what is shown, or that there is more when it is not known. */
function cutOff(totaal: number | undefined, found: number, shown: number): { totaal?: number; meer?: true } {
  if (totaal === undefined) return { meer: true };
  // rows added by short name count too
  const known = Math.max(totaal, found);
  return known > shown ? { totaal: known } : {};
}

const indexRows = Effect.fn("wetten.indexRows")(function* (input: SearchInput, peildatum: string) {
  const db = yield* indexDb();
  const query = { query: input.query, peildatum, max: input.max + DEDUPE_SLACK, ...filtersOf(input) };
  const found = uniqueRegelingen(yield* db.search(query));
  const totaal = yield* db.count(query);
  const versions = yield* afkortingFirst(found, input, peildatum);
  return { versions, totaal } satisfies LiveFound;
});

/**
 * A fixed alias ("Awb", "Sr", "BW boek 6") names one regeling: put it first. SRU records carry no afkorting, so neither
 * the index nor a live title search ranks it by its short name; one lookup by id when it is not among the rows.
 */
const aliasFirst = Effect.fn("wetten.aliasFirst")(function* (rows: BwbVersion[], input: SearchInput, peildatum: string, fromIndex: boolean) {
  // a type or rechtsgebied filter may exclude the aliased regeling: then the rows stand as found
  const id = input.type || input.rechtsgebied ? undefined : aliasFor(input.query);
  if (!id) return rows;
  const hit = rows.find((v) => v.bwbId === id);
  const named = hit ?? (fromIndex ? yield* (yield* indexDb()).byBwbId(id, peildatum) : (yield* liveVersion(id, peildatum)).version);
  return named ? [named, ...rows.filter((v) => v.bwbId !== id)] : rows;
});

function namedExactly(rows: readonly BwbVersion[], query: string): boolean {
  const want = query.toLowerCase();
  return rows.some((v) => v.titel.toLowerCase() === want || v.citeertitel?.toLowerCase() === want || v.afkorting?.toLowerCase() === want);
}

/**
 * The index has no afkorting (SRU records carry none), so "Wvw" or "Wabo" finds only titles that mention it. A one-word
 * query that names no row exactly gets one cached live `overheidbwb.afkorting` lookup, its hits first. A fixed alias is
 * aliasFirst's; a failing lookup leaves the index rows standing.
 */
const afkortingFirst = Effect.fn("wetten.afkortingFirst")(function* (rows: BwbVersion[], input: SearchInput, peildatum: string) {
  const query = input.query.trim();
  if (!ONE_WORD.test(query) || aliasFor(query) || namedExactly(rows, query)) return rows;
  const hits = yield* Effect.orElseSucceed(liveSearch({ afkorting: query, ...filtersOf(input), peildatum, max: AFKORTING_HITS }), (): BwbVersion[] => []);
  return hits.length > 0 ? uniqueRegelingen([...hits, ...rows]) : rows;
});

/** How many stored artikelen are read to fill the hits when superseded versions drop out: the second is the bound. */
const HIT_READS = [CONTENT_HITS + DEDUPE_SLACK, CONTENT_HITS * 20];

/** The `_N` of a version id: corrections of one start date count up. */
function revision(xmlUrl: string): number | undefined {
  const nr = versionId(xmlUrl)?.split("_")[1];
  return nr === undefined ? undefined : Number(nr);
}

/** The index knows a later version on the date, or a later correction of this one. */
function superseded(h: ArtikelHit, known: BwbVersion): boolean {
  if (known.geldigVanaf !== h.geldigVanaf) return known.geldigVanaf > h.geldigVanaf;
  const stored = revision(h.xmlUrl);
  return stored !== undefined && (revision(known.xmlUrl) ?? stored) > stored;
}

/**
 * The day a stored version is seen from. Releases up to 0.11.0 did not store it: a first version (`_0`) is never seen
 * later than its start date (checked live 2026-12-24), a later correction nearly always is, so for that it is unknown.
 */
function seenFrom(h: ArtikelHit): string | undefined {
  return h.zichtVanaf ?? (revision(h.xmlUrl) === 0 ? h.geldigVanaf : undefined);
}

/**
 * A hit the index confirms (the same file) links that version. Any other says which it is from (`versie`), and its link
 * is built from the stored law.
 */
function hitRow(h: ArtikelHit, known: BwbVersion | undefined) {
  if (known && superseded(h, known)) return undefined;
  const base = { bwb_id: h.bwbId, regeling: h.titel, artikel: refOf(h.artikel) };
  if (known?.xmlUrl === h.xmlUrl) return { ...base, url: jciUrl(known, targetOf(h.artikel)) };
  const zichtVanaf = seenFrom(h);
  const stored = { bwbId: h.bwbId, geldigVanaf: h.geldigVanaf, ...(zichtVanaf ? { zichtVanaf } : {}) };
  return { ...base, versie: versionId(h.xmlUrl) ?? h.geldigVanaf, url: jciUrl(stored, targetOf(h.artikel)) };
}

/** At most `limit` stored hits, less those the index knows to be superseded; `more` when the limit was reached. */
const storedHits = Effect.fn("wetten.storedHits")(function* (query: string, peildatum: string, limit: number) {
  const db = yield* indexDb();
  const hits = yield* db.searchAllArtikelen(query, limit, peildatum);
  const rows = yield* Effect.forEach(hits, (h) => Effect.map(db.byBwbId(h.bwbId, peildatum), (known) => hitRow(h, known)));
  // bijlagen without a number share the regeling's link: the number tells them apart
  const unique = [...new Map(rows.flatMap((r) => (r ? [[`${r.url} ${r.artikel}`, r] as const] : []))).values()];
  return { rows: unique.slice(0, CONTENT_HITS), more: hits.length === limit };
});

/**
 * Hits from laws read before. A stored version the index knows to be superseded on the date is left out; one the index
 * cannot confirm carries its own version id (`versie`), and a link to it.
 */
const contentHits = Effect.fn("wetten.contentHits")(function* (query: string, peildatum: string) {
  let found = yield* storedHits(query, peildatum, HIT_READS[0] as number);
  if (found.rows.length < CONTENT_HITS && found.more) found = yield* storedHits(query, peildatum, HIT_READS[1] as number);
  return found.rows;
});

export const searchLaws = Effect.fn("wetten.searchLaws")(function* (input: SearchInput): Effect.fn.Return<Record<string, unknown>, ToolFailure, ToolServices> {
  const today = dayAt(yield* Clock.currentTimeMillis);
  const peildatum = input.peildatum ?? today;
  const { note, state } = yield* checkIndex();
  // nothing later than today is known: a later peildatum is today's law, which the index holds
  const asOf = peildatum > today ? today : peildatum;
  const fromIndex = note === "ready" && state !== undefined && covers(state, asOf, today);
  const on = fromIndex ? asOf : peildatum;
  const found: LiveFound = fromIndex ? yield* indexRows(input, on) : yield* liveRows(input, on);
  const versions = yield* aliasFirst(uniqueRegelingen(found.versions), input, on, fromIndex);
  const rows = versions.slice(0, input.max).map((v) => searchRow(v));
  const inTekst = yield* contentHits(input.query, asOf);
  const notes: string[] = [];
  if (peildatum > today) notes.push(NOTE_LATER);
  if (!fromIndex) notes.push(`${liveReason(note, (yield* AppConfig).cacheDisabled)}; ${NOTE_LIVE}`);
  if (inTekst.length > 0 || rows.length === 0) notes.push(NOTE_IN_TEKST);
  if (inTekst.some((h) => "versie" in h)) notes.push(NOTE_VERSIE);
  if (inTekst.some((h) => "versie" in h && !h.url.includes("&z="))) notes.push(NOTE_ZONDER_Z);
  return {
    peildatum,
    regelingen: rows,
    ...cutOff(found.totaal, versions.length, rows.length),
    ...(inTekst.length > 0 ? { in_tekst: inTekst } : {}),
    ...(notes.length > 0 ? { let: notes } : {}),
  };
});

function rawRow(v: BwbVersion): Record<string, unknown> {
  return {
    bwb_id: v.bwbId,
    titel: v.titel,
    type: v.type,
    rechtsgebied: v.rechtsgebied.join("; "),
    geldig_vanaf: v.geldigVanaf,
    geldig_tot: v.geldigTot,
    xml_url: v.xmlUrl,
    gewijzigd: v.modified,
  };
}

export const rawSru = Effect.fn("wetten.rawSru")(function* (input: { query: string; start: number; max: number }): Effect.fn.Return<Record<string, unknown>, ToolFailure, ToolServices> {
  const url = sruUrl(input.query, input.start, input.max);
  const body = yield* (yield* Upstream).text({
    source: SOURCE,
    url,
    throttle: THROTTLE,
    headers: { accept: "application/xml" },
    cache: { key: `sru:${url}`, ttlSeconds: DAY_S, valid: isSruBody },
  });
  // a refused query is the caller's CQL: say which indexes exist
  const diag = sruDiagnostic(body);
  if (diag) return yield* inputError(`SRU weigert de zoekopdracht: ${diag}`, SRU_INDEXES);
  if (!isSruBody(body)) return yield* new UpstreamError({ source: SOURCE, status: 200, message: "Geen SRU-antwoord van de zoekservice", url, reason: "status" });
  const p = parseRecords(body);
  return { url, totaal: p.total, ...(p.next ? { volgende: p.next } : {}), records: p.versions.map(rawRow) };
});
